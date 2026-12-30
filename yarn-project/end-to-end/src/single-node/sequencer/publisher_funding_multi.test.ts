import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import type { Logger } from '@aztec-labs/aztec.js/log';
import type { EthCheatCodes } from '@aztec-labs/aztec/testing';
import { randomStakeableBn254SecretKey } from '@aztec-labs/ethereum/bn254';
import { PublisherManager } from '@aztec-labs/ethereum/publisher-manager';
import { describeAcrossL1Forks } from '@aztec-labs/ethereum/test';
import { SecretValue } from '@aztec-labs/foundation/config';
import { retryUntil } from '@aztec-labs/foundation/retry';
import type { RunningPromise } from '@aztec-labs/foundation/running-promise';
import { bufferToHex } from '@aztec-labs/foundation/string';
import type { SequencerClient } from '@aztec-labs/sequencer-client';
import type { TestSequencerClient } from '@aztec-labs/sequencer-client/test';
import { jest } from '@jest/globals';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import 'jest-extended';
import { tmpdir } from 'os';
import { join } from 'path';
import { type Hex, parseEther } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { PIPELINING_SETUP_OPTS } from '../../fixtures/fixtures.js';
import { getPrivateKeyFromIndex, setup } from '../../fixtures/utils.js';

// Key indices from the test MNEMONIC (all pre-funded by Anvil):
// 0 = L1 contract deployer (not in keystore)
// 1 = validator attester + publisher 1 EOA
// 2 = funding account
// 3 = publisher 2 EOA
const DEPLOYER_KEY_INDEX = 0;
const PUBLISHER1_KEY_INDEX = 1;
const FUNDER_KEY_INDEX = 2;
const PUBLISHER2_KEY_INDEX = 3;

const toPrivateKeyHex = (index: number): Hex => {
  const buf = getPrivateKeyFromIndex(index);
  if (!buf) {
    throw new Error(`Failed to derive private key for index ${index}`);
  }
  return bufferToHex(buf);
};

const FUNDING_THRESHOLD = parseEther('2');
const FUNDING_AMOUNT = parseEther('2.1');

class TestPublisherManager extends PublisherManager {
  declare public readonly balanceCheckPromise: RunningPromise;
}

// Tests the PublisherManager's automatic L1 ETH top-up logic when a keystore carries two publishers and a
// dedicated funding account. Uses PIPELINING_SETUP_OPTS (prod sequencer, ethSlot=4s, aztecSlot=12s) with
// a pre-written keystore JSON and ethCheatCodes to drain and monitor publisher balances.
describeAcrossL1Forks('single-node/sequencer/publisher_funding_multi', () => {
  jest.setTimeout(5 * 60 * 1000);

  let logger: Logger;
  let publisherManager: PublisherManager;
  let ethCheatCodes: EthCheatCodes;
  let teardown: () => Promise<void>;
  let keyStoreDirectory: string;

  beforeAll(async () => {
    const attesterKey = toPrivateKeyHex(PUBLISHER1_KEY_INDEX);
    const publisherKey1 = attesterKey;
    const publisherKey2 = toPrivateKeyHex(PUBLISHER2_KEY_INDEX);
    const funderKey = toPrivateKeyHex(FUNDER_KEY_INDEX);
    const attesterAddress = privateKeyToAccount(attesterKey).address;

    // Write keystore JSON with two publishers and a fundingAccount
    keyStoreDirectory = await mkdtemp(join(tmpdir(), 'publisher-funding-multi-'));
    const keystore = {
      schemaVersion: 1,
      validators: [
        {
          attester: attesterKey,
          publisher: [publisherKey1, publisherKey2],
          coinbase: EthAddress.fromNumber(42).toChecksumString(),
          feeRecipient: AztecAddress.fromNumberUnsafe(42).toString(),
        },
      ],
      fundingAccount: funderKey,
    };
    await writeFile(join(keyStoreDirectory, 'keystore.json'), JSON.stringify(keystore, null, 2));

    // Stake the validator on L1 so the sequencer can propose blocks
    const initialValidators = [
      {
        attester: EthAddress.fromString(attesterAddress),
        withdrawer: EthAddress.fromString(attesterAddress),
        privateKey: attesterKey as Hex,
        bn254SecretKey: new SecretValue(randomStakeableBn254SecretKey()),
      },
    ];

    let sequencerClient: SequencerClient | undefined;
    ({
      teardown,
      logger,
      sequencer: sequencerClient,
      ethCheatCodes,
    } = await setup(0, {
      ...PIPELINING_SETUP_OPTS,
      initialValidators,
      keyStoreDirectory,
      publisherFundingThreshold: FUNDING_THRESHOLD,
      publisherFundingAmount: FUNDING_AMOUNT,
      minTxsPerBlock: 0,
      l1PublisherKey: new SecretValue(toPrivateKeyHex(DEPLOYER_KEY_INDEX)),
    }));

    publisherManager = (sequencerClient! as TestSequencerClient).publisherManager;
  });

  afterAll(async () => {
    await teardown();
    await rm(keyStoreDirectory, { recursive: true, force: true });
  });

  // Polls until every address in `accounts` has an L1 balance strictly above `threshold`.
  const waitForBalancesAbove = (accounts: EthAddress[], threshold: bigint) =>
    retryUntil(
      async () => {
        const balances = await Promise.all(accounts.map(account => ethCheatCodes.getBalance(account)));
        return balances.every(balance => balance > threshold) || undefined;
      },
      `all balances above ${threshold}`,
      180,
      1,
    );

  // Polls until `funder`'s L1 spend since `before` reaches at least `amount`.
  const waitForFunderSpend = (funder: EthAddress, before: bigint, amount: bigint) =>
    retryUntil(
      async () => before - (await ethCheatCodes.getBalance(funder)) >= amount || undefined,
      `funder to spend at least ${amount}`,
      180,
      1,
    );

  // Sets both publisher L1 balances below the funding threshold via ethCheatCodes, drives the
  // PublisherManager's funding loop to top them both up (round 1), then drains one publisher again
  // and drives a second funding round to confirm the loop is still healthy.
  it('funds both publishers when balances drop below threshold', async () => {
    const { publishers } = publisherManager;
    // The PublisherManager checks balances and tops up publishers on a 1-minute RunningPromise. Driving
    // that RunningPromise directly via trigger() forces an immediate check, so the test does not pay the
    // (up to) 1-minute polling interval per round.
    const balanceCheckPromise: RunningPromise = (publisherManager as TestPublisherManager).balanceCheckPromise;

    expect(publishers).toHaveLength(2);
    expect(publishers[0].funder).toBeDefined();
    expect(publishers[0].funder).toBe(publishers[1].funder);

    const publisher1Address = publishers[0].sender.getSenderAddress();
    const publisher2Address = publishers[1].sender.getSenderAddress();
    const funderAddress = EthAddress.fromString(privateKeyToAccount(toPrivateKeyHex(FUNDER_KEY_INDEX)).address);
    logger.info(`Publisher1: ${publisher1Address}, Publisher2: ${publisher2Address}, Funder: ${funderAddress}`);

    // Set both publisher balances below threshold
    const LOW_BALANCE = parseEther('0.1');
    await ethCheatCodes.setBalance(publisher1Address, LOW_BALANCE);
    await ethCheatCodes.setBalance(publisher2Address, LOW_BALANCE);
    // Give funder plenty of ETH
    await ethCheatCodes.setBalance(funderAddress, parseEther('100'));

    const funderBalanceBefore = await ethCheatCodes.getBalance(funderAddress);

    // Force the funding cycle now rather than waiting for the next 1-minute poll, then confirm both
    // publishers were topped up.
    await balanceCheckPromise.trigger();

    await waitForBalancesAbove([publisher1Address, publisher2Address], LOW_BALANCE);

    const publisher1BalanceAfter = await ethCheatCodes.getBalance(publisher1Address);
    const publisher2BalanceAfter = await ethCheatCodes.getBalance(publisher2Address);
    const funderBalanceAfter = await ethCheatCodes.getBalance(funderAddress);
    const funderSpent = funderBalanceBefore - funderBalanceAfter;

    logger.info(`Publisher1 balance after: ${publisher1BalanceAfter} (was ${LOW_BALANCE})`);
    logger.info(`Publisher2 balance after: ${publisher2BalanceAfter} (was ${LOW_BALANCE})`);
    logger.info(`Funder spent: ${funderSpent} (expected ~${2n * FUNDING_AMOUNT})`);

    expect(publisher1BalanceAfter).toBeGreaterThan(LOW_BALANCE);
    expect(publisher2BalanceAfter).toBeGreaterThan(LOW_BALANCE);
    // Both publishers should now be above the funding threshold
    expect(publisher1BalanceAfter).toBeGreaterThanOrEqual(FUNDING_THRESHOLD);
    expect(publisher2BalanceAfter).toBeGreaterThanOrEqual(FUNDING_THRESHOLD);
    // Funder should have sent 2 * FUNDING_AMOUNT plus gas costs (single multicall)
    expect(funderSpent).toBeGreaterThanOrEqual(2n * FUNDING_AMOUNT);

    // Second round: deterministically drop one publisher below threshold after the first refill.
    // Waiting for organic gas depletion is brittle under pipelined publisher rotation: the exact
    // publisher cadence and L1 gas burn vary enough that the balance may not cross the threshold
    // before the test timeout, even though the periodic funding loop is healthy.
    await ethCheatCodes.setBalance(publisher1Address, LOW_BALANCE);
    const funderBalanceBefore2 = await ethCheatCodes.getBalance(funderAddress);
    logger.info(`Waiting for second funding round`);

    // Force a second funding cycle rather than waiting for the next 1-minute poll.
    await balanceCheckPromise.trigger();

    await waitForFunderSpend(funderAddress, funderBalanceBefore2, FUNDING_AMOUNT);

    const funderSpent2 = funderBalanceBefore2 - (await ethCheatCodes.getBalance(funderAddress));
    logger.info(`Second funding round: funder spent ${funderSpent2} (expected ~${FUNDING_AMOUNT})`);
    expect(funderSpent2).toBeGreaterThanOrEqual(FUNDING_AMOUNT);
  });
});

describeAcrossL1Forks('single-node/sequencer/publisher_funding_multi_files', () => {
  jest.setTimeout(5 * 60 * 1000);

  it('keeps independent keystore files isolated and charges only the responsible funder', async () => {
    const addr = (index: number) => EthAddress.fromString(privateKeyToAccount(toPrivateKeyHex(index)).address);
    const keyStoreDir = await mkdtemp(join(tmpdir(), 'publisher-funding-scoped-'));
    const initialValidators = [1, 3].map(i => ({
      attester: addr(i),
      withdrawer: addr(i),
      privateKey: toPrivateKeyHex(i),
      bn254SecretKey: new SecretValue(randomStakeableBn254SecretKey()),
    }));

    for (const i of [1, 3]) {
      const config = {
        schemaVersion: 2,
        validators: [{ attester: toPrivateKeyHex(i), feeRecipient: AztecAddress.fromNumberUnsafe(42).toString() }],
        publisher: toPrivateKeyHex(i + 4),
        fundingAccount: toPrivateKeyHex(i + 1),
      };
      await writeFile(join(keyStoreDir, `${i}.json`), JSON.stringify(config, null, 2));
    }

    const result = await setup(0, {
      ...PIPELINING_SETUP_OPTS,
      initialValidators,
      keyStoreDirectory: keyStoreDir,
      publisherFundingThreshold: FUNDING_THRESHOLD,
      publisherFundingAmount: FUNDING_AMOUNT,
      minTxsPerBlock: 0,
      l1PublisherKey: new SecretValue(toPrivateKeyHex(DEPLOYER_KEY_INDEX)),
    });

    try {
      const { ethCheatCodes: eth, sequencer } = result;
      const manager = (sequencer! as TestSequencerClient).publisherManager as TestPublisherManager;
      expect(manager.publishers).toHaveLength(2);

      for (const pubIndex of [5, 7]) {
        const ownFunder = addr(pubIndex - 3);
        const otherFunder = addr(pubIndex === 5 ? 4 : 2);
        const beforeOwn = await eth.getBalance(ownFunder);
        const beforeOther = await eth.getBalance(otherFunder);

        await eth.setBalance(addr(pubIndex), parseEther('0.1'));
        await manager.balanceCheckPromise.trigger();

        await retryUntil(
          async () => ((await eth.getBalance(addr(pubIndex))) >= FUNDING_THRESHOLD ? true : undefined),
          `publisher ${pubIndex} funded`,
          60,
          1,
        );

        expect(beforeOwn - (await eth.getBalance(ownFunder))).toBeGreaterThanOrEqual(FUNDING_AMOUNT);
        expect(await eth.getBalance(otherFunder)).toEqual(beforeOther);
      }
    } finally {
      await result.teardown();
      await rm(keyStoreDir, { recursive: true, force: true });
    }
  });
});
