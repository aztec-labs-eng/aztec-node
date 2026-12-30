import { Blob } from '@aztec-labs/blob-lib';
import type { EthSigner } from '@aztec-labs/ethereum/eth-signer';
import { L1TxUtils } from '@aztec-labs/ethereum/l1-tx-utils';
import { ForwarderL1TxUtils } from '@aztec-labs/ethereum/l1-tx-utils-with-blobs';
import { PublisherManager } from '@aztec-labs/ethereum/publisher-manager';
import type { ViemClient } from '@aztec-labs/ethereum/types';
import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { KeystoreManager, keystoreSchema, mergeKeystores } from '@aztec-labs/node-keystore';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { getTelemetryClient } from '@aztec-labs/telemetry-client';
import { jest } from '@jest/globals';
import { mock } from 'jest-mock-extended';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';

import { type CreateNodeSenderOpts, createNodePublishers } from './l1_tx_utils.js';

class TestPublisherManager extends PublisherManager {
  public trigger() {
    return this.balanceCheckPromise.trigger();
  }
}

describe('publisher funding and address ownership from keystores', () => {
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

  const mockViemClient = () =>
    mock<ViemClient>({
      chain: { id: 1 },
      getBalance: () => Promise.resolve(10n),
      getTransactionCount: () => Promise.resolve(0),
    });

  const baseConfig = {
    dataDirectory: undefined,
    dataStoreMapSizeKb: 1024 * 1024,
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function resolve(files: unknown[]) {
    const keystore = new KeystoreManager(mergeKeystores(files.map(file => keystoreSchema.parse(file))));
    return keystore.createPublisherAccounts({ validators: true, prover: true, relayer: true });
  }

  async function assemble(
    files: unknown[],
    opts: {
      forwarderAddress?: EthAddress;
      createCalls?: { address: string; opts: CreateNodeSenderOpts }[];
      funding?: { threshold: bigint; amount: bigint };
    } = {},
  ) {
    const accounts = resolve(files);
    const makeSender = ({ address }: EthSigner, senderOpts: CreateNodeSenderOpts) => {
      opts.createCalls?.push({ address: address.toString().toLowerCase(), opts: senderOpts });
      return mock<L1TxUtils>({
        getSenderAddress: () => address,
        getSenderBalance: () => Promise.resolve(10n),
        loadStateAndResumeMonitoring: () => Promise.resolve(),
        waitMonitoringStopped: () => Promise.resolve(),
      });
    };

    const nodePublishers = await createNodePublishers(
      mockViemClient(),
      accounts,
      { ...baseConfig, sequencerPublisherForwarderAddress: opts.forwarderAddress },
      {
        telemetry: getTelemetryClient(),
        dateProvider: new DateProvider(),
        createSender: makeSender,
        funding: opts.funding,
      },
    );
    return { accounts, nodePublishers };
  }

  async function managers(
    files: unknown[],
    opts: {
      fundingConfig?: { publisherFundingThreshold?: bigint; publisherFundingAmount?: bigint };
    } = {},
  ) {
    const transfers: { from: string; to: string; value: bigint }[] = [];
    const { publisherFundingThreshold: threshold, publisherFundingAmount: amount } = opts.fundingConfig ?? {
      publisherFundingThreshold: 20n,
      publisherFundingAmount: 5n,
    };
    const { nodePublishers } = await assemble(files, {
      funding: threshold && amount ? { threshold, amount } : undefined,
    });
    for (const funder of nodePublishers.funders) {
      const from = funder.getSenderAddress().toString();
      jest.spyOn(funder, 'request').mockImplementation(accounts => {
        if (amount) {
          transfers.push(...accounts.map(account => ({ from, to: account.toString(), value: amount })));
        }
      });
    }
    const sequencer = new TestPublisherManager(nodePublishers.validators, {});
    const prover = new TestPublisherManager(nodePublishers.prover?.publishers ?? [], {});
    return { sequencer, prover, transfers, nodePublishers };
  }

  async function topUps(
    files: unknown[],
    opts: {
      fundingConfig?: { publisherFundingThreshold?: bigint; publisherFundingAmount?: bigint };
    } = {},
  ) {
    const { sequencer, prover, transfers } = await managers(files, opts);
    await sequencer.start();
    await prover.start();
    await prover.stop();
    await sequencer.stop();
    return transfers;
  }

  const paymentA = { from: funderA, to: publisherA, value: 5n };
  const paymentB = { from: funderB, to: publisherB, value: 5n };

  it('charges only the funding account in each publisher’s own file regardless of file order', async () => {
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

  it('never borrows a funder from another file when a payer is absent or funding config is incomplete', async () => {
    const unfunded = { ...fileB, fundingAccount: undefined };
    expect(await topUps([fileA, unfunded])).toEqual([paymentA]);
    expect(await topUps([unfunded, fileA])).toEqual([paymentA]);
    expect(await topUps([fileA, fileB], { fundingConfig: { publisherFundingThreshold: 20n } })).toEqual([]);
    expect(await topUps([fileA, fileB], { fundingConfig: { publisherFundingAmount: 5n } })).toEqual([]);
  });

  it('uses the attester when only the other file supplies a default publisher', async () => {
    const a = { ...fileA, publisher: undefined, validators: [{ attester: publisherA, feeRecipient }] };
    expect(await topUps([a, fileB])).toEqual([paymentA, paymentB]);
    expect(await topUps([fileB, a])).toEqual([paymentB, paymentA]);
  });

  it('leaves a fully overridden default unused', async () => {
    const file = {
      ...fileA,
      fundingAccount: { path: '/unused/keystore.json' },
      validators: [{ ...fileA.validators[0], fundingAccount: funderA }],
    };
    expect(await topUps([file])).toEqual([paymentA]);
  });

  it('ignores a repeated publisher in a disabled role', () => {
    const manager = new KeystoreManager(keystoreSchema.parse({ ...fileA, prover: publisherA }));
    const proverOnly = manager.createPublisherAccounts({ validators: false, prover: true });
    expect(proverOnly.validators).toEqual([]);
    expect(proverOnly.prover!.publishers[0].signer.address.toString()).toBe(publisherA);
    const sequencerOnly = manager.createPublisherAccounts({ validators: true, prover: false });
    expect(sequencerOnly.prover).toBeUndefined();
    expect(sequencerOnly.validators[0].signer.address.toString()).toBe(publisherA);
  });

  it('rejects a publisher used by both sequencer and prover, including implicit publishers', () => {
    expect(() => resolve([{ ...fileA, prover: publisherA }])).toThrow(/sequencer.*prover/i);
    const validator = { ...fileA, publisher: undefined, validators: [{ attester: publisherA, feeRecipient }] };
    const prover = { schemaVersion: 2, remoteSigner: fileA.remoteSigner, prover: publisherA };
    expect(() => resolve([prover, validator])).toThrow(/sequencer.*prover/i);
  });

  it('rejects a publisher used as a funder by either role in any file order', () => {
    const a = { ...fileA, remoteSigner: fileB.remoteSigner, fundingAccount: publisherB };
    expect(() => resolve([a, fileB])).toThrow(/funding account.*publisher/i);
    expect(() => resolve([fileB, a])).toThrow(/funding account.*publisher/i);
    expect(() => resolve([{ ...a, prover: publisherB }])).toThrow(/funding account.*publisher/i);
    expect(() => resolve([{ ...fileA, fundingAccount: publisherA }])).toThrow(/funding account.*publisher/i);
  });

  it('shares the same sender and funder objects across files and collapses repeated publishers within a role', async () => {
    const sharedFileB = {
      ...fileB,
      remoteSigner: fileA.remoteSigner,
      fundingAccount: funderA,
      publisher: [publisherA, publisherB],
    };
    const createCalls: { address: string; opts: CreateNodeSenderOpts }[] = [];
    const { nodePublishers } = await assemble([fileA, sharedFileB], { createCalls });

    expect(nodePublishers.validators).toHaveLength(2);
    expect(nodePublishers.validators[0].funder).toBe(nodePublishers.validators[1].funder);
    expect(nodePublishers.funders).toHaveLength(1);
    expect(createCalls).toHaveLength(3);
    expect(await topUps([fileA, sharedFileB])).toEqual([paymentA, { ...paymentB, from: funderA }]);
  });

  it('collapses funded and unfunded references to the same publisher within a role in any file order', async () => {
    const unfundedSamePub = {
      ...fileB,
      remoteSigner: fileA.remoteSigner,
      publisher: publisherA,
      fundingAccount: undefined,
    };
    expect(await topUps([fileA, unfundedSamePub])).toEqual([paymentA]);
    expect(await topUps([unfundedSamePub, fileA])).toEqual([paymentA]);
  });

  it('shares a single funder between roles and keeps funding the prover after the sequencer stops', async () => {
    const { sequencer, prover, transfers, nodePublishers } = await managers([{ ...fileA, prover: publisherB }]);
    expect(nodePublishers.funders).toHaveLength(1);
    expect(nodePublishers.validators[0].funder).toBe(nodePublishers.funders[0]);
    expect(nodePublishers.prover!.publishers[0].funder).toBe(nodePublishers.funders[0]);
    await sequencer.start();
    await prover.start();
    await sequencer.stop();
    await prover.trigger();
    await prover.stop();
    const proofPayment = { ...paymentB, from: funderA };
    expect(transfers).toEqual([paymentA, proofPayment, proofPayment]);
  });

  it('rejects different payers for one resolved publisher before sending any transfers', () => {
    const key = generatePrivateKey();
    const files = [
      { ...fileA, publisher: key },
      { ...fileB, publisher: key },
    ];
    expect(() => resolve(files)).toThrow(/Conflicting funding accounts for publisher/);
    expect(() => resolve([...files].reverse())).toThrow(/Conflicting funding accounts for publisher/);
  });

  it('rejects incompatible signing sources for the same address across files and roles', () => {
    const key = generatePrivateKey();
    const localAndRemote = [
      { ...fileA, publisher: key },
      { ...fileB, publisher: privateKeyToAddress(key), fundingAccount: funderA },
    ];
    expect(() => resolve(localAndRemote)).toThrow(/Incompatible signer configurations/);

    const differentUrls = [fileA, { ...fileB, publisher: publisherA, fundingAccount: funderA }];
    expect(() => resolve(differentUrls)).toThrow(/Incompatible signer configurations/);
  });

  it('shares only an explicitly repeated funding account with the relayer, in either file order', async () => {
    const relay = { schemaVersion: 1, remoteSigner: fileA.remoteSigner, relayer: { publisher: publisherB } };
    for (const fundingAccount of [undefined, funderA, funderB]) {
      const file = { ...relay, fundingAccount };
      for (const files of [
        [fileA, file],
        [file, fileA],
      ]) {
        const { nodePublishers } = await assemble(files);
        expect(nodePublishers.relayerFunder?.getSenderAddress().toString()).toBe(fundingAccount);
        expect(nodePublishers.validators[0].funder === nodePublishers.relayerFunder).toBe(fundingAccount === funderA);
      }
    }
  });

  it('keeps the prover on its own file default even when validators override it', async () => {
    const prover = { schemaVersion: 2, remoteSigner: fileB.remoteSigner, prover: publisherB, fundingAccount: funderB };
    expect(await topUps([prover, fileA])).toEqual([paymentA, paymentB]);
    expect(await topUps([fileA, { ...prover, fundingAccount: undefined }])).toEqual([paymentA]);
    expect(
      await topUps([
        {
          ...prover,
          validators: [
            {
              ...fileA.validators[0],
              remoteSigner: fileA.remoteSigner,
              publisher: publisherA,
              fundingAccount: funderA,
            },
          ],
        },
      ]),
    ).toEqual([paymentA, paymentB]);
    expect(() => resolve([fileA, { ...prover, remoteSigner: fileA.remoteSigner, prover: publisherA }])).toThrow(
      /sequencer.*prover/i,
    );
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
    await expect(accounts.validators[0].funder!.signer.signMessage(message)).rejects.toThrow(fileA.remoteSigner);
    await expect(accounts.validators[1].funder!.signer.signMessage(message)).rejects.toThrow('http://override.test');
    const missing = {
      ...fileA,
      remoteSigner: undefined,
      validators: [{ ...fileA.validators[0], remoteSigner: 'http://validator.test' }],
    };
    expect(() => resolve([missing, fileB])).toThrow(/No remote signer configuration/);
  });

  it('uses the injected prover sender only for its own publisher', async () => {
    const accounts = resolve([{ ...fileA, prover: publisherB }]);
    const injected = mock<L1TxUtils>({ getSenderAddress: () => EthAddress.fromString(publisherB) });
    const { validators, prover } = await createNodePublishers(mockViemClient(), accounts, baseConfig, {
      telemetry: getTelemetryClient(),
      dateProvider: new DateProvider(),
      proverL1TxUtils: injected,
      createSender: signer => {
        if (signer.address.equals(injected.getSenderAddress())) {
          throw new Error('Duplicate sender');
        }
        return mock<L1TxUtils>({ getSenderAddress: () => signer.address });
      },
    });
    expect(validators[0].sender).not.toBe(injected);
    expect(prover!.publishers[0].sender).toBe(injected);
  });

  it('shares the delayer and direct funder while forwarding only sequencer transactions', async () => {
    const sequencerKey = generatePrivateKey();
    const proverOnlyKey = generatePrivateKey();
    const funderKey = generatePrivateKey();
    const accounts = resolve([
      {
        schemaVersion: 2,
        publisher: sequencerKey,
        fundingAccount: funderKey,
        validators: [{ attester: generatePrivateKey(), feeRecipient }],
        prover: { id: EthAddress.random().toString(), publisher: proverOnlyKey },
      },
    ]);

    const nodePublishers = await createNodePublishers(
      mockViemClient(),
      accounts,
      { ...baseConfig, enableDelayer: true, ethereumSlotDuration: 12 },
      {
        telemetry: getTelemetryClient(),
        dateProvider: new DateProvider(),
        kzg: Blob.getViemKzgInstance(),
      },
    );

    const seqSender = nodePublishers.validators[0].sender;
    const proverOnlySender = nodePublishers.prover!.publishers[0].sender;
    const funderSender = nodePublishers.validators[0].funder!;

    expect(seqSender).toBeInstanceOf(L1TxUtils);
    expect(proverOnlySender).not.toBe(seqSender);
    expect(nodePublishers.validators[0].funder).toBe(nodePublishers.prover!.publishers[0].funder);
    // Shared delayer is attached across sequencer, prover, and funder senders.
    expect(seqSender.delayer).toBeDefined();
    expect(proverOnlySender.delayer).toBe(seqSender.delayer);
    expect(funderSender.l1TxUtils.delayer).toBe(seqSender.delayer);

    const forwarded = await createNodePublishers(
      mockViemClient(),
      accounts,
      { ...baseConfig, sequencerPublisherForwarderAddress: EthAddress.random() },
      {
        telemetry: getTelemetryClient(),
        dateProvider: new DateProvider(),
        kzg: Blob.getViemKzgInstance(),
      },
    );
    expect(forwarded.validators[0].sender).toBeInstanceOf(ForwarderL1TxUtils);
    expect(forwarded.prover!.publishers[0].sender).not.toBeInstanceOf(ForwarderL1TxUtils);
    expect(forwarded.validators[0].funder!.l1TxUtils).not.toBeInstanceOf(ForwarderL1TxUtils);
  });
});
