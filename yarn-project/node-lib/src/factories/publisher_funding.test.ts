import { Multicall3 } from '@aztec-labs/ethereum/contracts';
import type { EthSigner } from '@aztec-labs/ethereum/eth-signer';
import type { L1TxUtils } from '@aztec-labs/ethereum/l1-tx-utils';
import { PublisherManager } from '@aztec-labs/ethereum/publisher-manager';
import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { KeystoreManager, keystoreSchema, mergeKeystores } from '@aztec-labs/node-keystore';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { jest } from '@jest/globals';
import { mock } from 'jest-mock-extended';
import type { TransactionReceipt } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';

import { createPublisherFunding } from './l1_tx_utils.js';

class TestPublisherManager extends PublisherManager {
  public trigger() {
    return this.balanceCheckPromise.trigger();
  }
}

describe('publisher funding from keystores', () => {
  const publisherA = EthAddress.random().toString();
  const publisherB = EthAddress.random().toString();
  const funderA = EthAddress.random().toString();
  const funderB = EthAddress.random().toString();
  const feeRecipient = AztecAddress.ZERO.toString();
  const fileA = {
    schemaVersion: 2,
    remoteSigner: 'http://signer-a.test',
    publisher: publisherA,
    fundingAccount: funderA,
    validators: [{ attester: generatePrivateKey(), feeRecipient }],
  };
  const fileB = {
    schemaVersion: 2,
    remoteSigner: 'http://signer-b.test',
    publisher: publisherB,
    fundingAccount: funderB,
    validators: [{ attester: generatePrivateKey(), feeRecipient }],
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function resolve(files: unknown[]) {
    const keystore = new KeystoreManager(mergeKeystores(files.map(file => keystoreSchema.parse(file))));
    return keystore.createPublisherAccounts({ validators: true, prover: true });
  }

  async function managers(files: unknown[], emptyFunder?: string) {
    const sender = ({ address }: EthSigner) =>
      mock<L1TxUtils>({
        getSenderAddress: () => address,
        getSenderBalance: () => Promise.resolve(address.toString() === emptyFunder ? 0n : 10n),
      });
    const transfers: { from: string; to: string; value: bigint }[] = [];
    jest.spyOn(Multicall3, 'forwardValue').mockImplementation((calls, payer) => {
      transfers.push(...calls.map(call => ({ from: payer.getSenderAddress().toString(), ...call })));
      return Promise.resolve({ receipt: mock<TransactionReceipt>() });
    });

    const accounts = resolve(files);
    const funding = await createPublisherFunding(accounts, signers => Promise.resolve(signers.map(sender)));
    const config = { publisherFundingThreshold: 20n, publisherFundingAmount: 5n };
    const sequencer = new TestPublisherManager(accounts.validators.map(sender), config, {
      funding: funding.validators,
    });
    const prover = new TestPublisherManager(accounts.prover?.signers.map(sender) ?? [], config, {
      funding: funding.prover,
    });
    return { sequencer, prover, transfers };
  }

  async function topUps(files: unknown[], emptyFunder?: string) {
    const { sequencer, prover, transfers } = await managers(files, emptyFunder);
    await sequencer.start();
    await prover.start();
    await prover.stop();
    await sequencer.stop();
    return transfers;
  }

  const paymentA = { from: funderA, to: publisherA, value: 5n };
  const paymentB = { from: funderB, to: publisherB, value: 5n };

  it('charges only the funding account in each publisher’s own file', async () => {
    expect(await topUps([fileA, fileB])).toEqual([paymentA, paymentB]);
    expect(await topUps([fileB, fileA])).toEqual([paymentB, paymentA]);
  });

  it.each([1, 2])('honours validator overrides with or without a v%i file default', async schemaVersion => {
    const a = { ...fileA.validators[0], publisher: publisherA };
    const b = { ...fileB.validators[0], publisher: publisherB, fundingAccount: funderB };
    const file = { schemaVersion, remoteSigner: fileA.remoteSigner, validators: [a, b] };
    expect(await topUps([{ ...file, fundingAccount: funderA }])).toEqual([paymentA, paymentB]);
    expect(await topUps([{ ...file, validators: [{ ...a, fundingAccount: funderA }, b] }])).toEqual([
      paymentA,
      paymentB,
    ]);
    expect(await topUps([file])).toEqual([paymentB]);
  });

  it('never borrows a funder from another file when a payer is absent or out of funds', async () => {
    const unfunded = { ...fileB, fundingAccount: undefined };
    expect(await topUps([fileA, unfunded])).toEqual([paymentA]);
    expect(await topUps([unfunded, fileA])).toEqual([paymentA]);
    expect(await topUps([fileA, fileB], funderA)).toEqual([paymentB]);
  });

  it('uses the attester when only the other file supplies a default publisher', async () => {
    const a = { ...fileA, publisher: undefined, validators: [{ attester: publisherA, feeRecipient }] };
    expect(await topUps([a, fileB])).toEqual([paymentA, paymentB]);
  });

  it('leaves a fully overridden default unused', async () => {
    const file = {
      ...fileA,
      fundingAccount: { path: '/unused/keystore.json' },
      validators: [{ ...fileA.validators[0], fundingAccount: funderA }],
    };
    expect(await topUps([file])).toEqual([paymentA]);
  });

  it('disables an overlapping funder without preventing other accounts from paying', async () => {
    expect(await topUps([{ ...fileA, fundingAccount: publisherB }, fileB])).toEqual([paymentB]);
  });

  it('pays each shared publisher once and uses one sender for a repeated funding account', async () => {
    const files = [fileA, { ...fileB, fundingAccount: funderA, publisher: [publisherA, publisherB] }];
    expect(await topUps(files)).toEqual([paymentA, { ...paymentB, from: funderA }]);
    const funding = await createPublisherFunding(resolve(files), signers =>
      Promise.resolve(signers.map(({ address }) => mock<L1TxUtils>({ getSenderAddress: () => address }))),
    );
    expect(funding.validators.get(publisherA)).toBe(funding.validators.get(publisherB));
  });

  it('shares a sender across roles without topping up a common publisher twice', async () => {
    const files = [{ ...fileA, prover: { id: publisherB, publisher: [publisherA, publisherB] } }];
    expect(await topUps(files)).toEqual([paymentA, { ...paymentB, from: funderA }]);
    const funding = await createPublisherFunding(resolve(files), signers =>
      Promise.resolve(signers.map(({ address }) => mock<L1TxUtils>({ getSenderAddress: () => address }))),
    );
    expect(funding.validators.get(publisherA)).toBe(funding.prover.get(publisherB));
  });

  it('does not spend the dormant prover’s funds for an unfunded validator using the same publisher', async () => {
    const { sequencer, prover, transfers } = await managers([
      { ...fileA, fundingAccount: undefined },
      { schemaVersion: 2, remoteSigner: fileA.remoteSigner, prover: publisherA, fundingAccount: funderA },
    ]);
    await sequencer.start();
    await sequencer.stop();
    expect(transfers).toEqual([]);
    await prover.start();
    await prover.stop();
    expect(transfers).toEqual([paymentA]);
  });

  it('funds a shared publisher from whichever manager is running', async () => {
    const { sequencer, prover, transfers } = await managers([{ ...fileA, prover: publisherA }]);
    await prover.start();
    await prover.stop();
    expect(transfers).toEqual([paymentA]);

    transfers.length = 0;
    await sequencer.start();
    await prover.start();
    await prover.trigger();
    await sequencer.stop();
    const whileBothRunning = [...transfers];
    await prover.trigger();
    await prover.stop();
    expect(whileBothRunning).toEqual([paymentA]);
    expect(transfers).toEqual([paymentA, paymentA]);
  });

  it('rejects different payers for one resolved publisher before sending any transfers', () => {
    const key = generatePrivateKey();
    const files = [
      { ...fileA, publisher: key },
      { ...fileB, publisher: privateKeyToAddress(key) },
    ];
    expect(() => resolve(files)).toThrow(/Conflicting funding accounts for publisher/);
    expect(() => resolve(files.reverse())).toThrow(/Conflicting funding accounts for publisher/);
  });

  it('keeps the prover on its own file default even when validators override it', async () => {
    const prover = { schemaVersion: 2, remoteSigner: fileB.remoteSigner, prover: publisherB, fundingAccount: funderB };
    expect(await topUps([prover, fileA])).toEqual([paymentA, paymentB]);
    expect(await topUps([fileA, { ...prover, fundingAccount: undefined }])).toEqual([paymentA]);
    expect(
      await topUps([
        { ...prover, validators: [{ ...fileA.validators[0], publisher: publisherA, fundingAccount: funderA }] },
      ]),
    ).toEqual([paymentA, paymentB]);
    expect(() => resolve([fileA, { ...prover, prover: publisherA }])).toThrow(/Conflicting funding accounts/);
  });

  it('resolves bare addresses with the signer from the scope declaring the funding account', async () => {
    jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(url => Promise.reject(new Error(typeof url === 'string' ? url : 'Unexpected signer URL')));
    const accounts = resolve([
      { ...fileA, validators: [{ ...fileA.validators[0], remoteSigner: 'http://validator.test' }] },
      {
        ...fileB,
        validators: [{ ...fileB.validators[0], remoteSigner: 'http://override.test', fundingAccount: funderB }],
      },
    ]);
    const message = Buffer32.random();
    await expect(accounts.funders.validators.get(publisherA)!.signMessage(message)).rejects.toThrow(fileA.remoteSigner);
    await expect(accounts.funders.validators.get(publisherB)!.signMessage(message)).rejects.toThrow(
      'http://override.test',
    );
    const missing = {
      ...fileA,
      remoteSigner: undefined,
      validators: [{ ...fileA.validators[0], remoteSigner: 'http://validator.test' }],
    };
    expect(() => resolve([missing, fileB])).toThrow(/No remote signer configuration/);
  });
});
