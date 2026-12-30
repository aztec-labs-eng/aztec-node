import { Blob } from '@aztec-labs/blob-lib';
import { Multicall3 } from '@aztec-labs/ethereum/contracts';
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
import type { TransactionReceipt } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';

import { type CreateNodeSenderOpts, createNodePublishers } from './l1_tx_utils.js';

class TestPublisherManager extends PublisherManager {
  public trigger() {
    return this.balanceCheckPromise.trigger();
  }
}

describe('publisher funding and shared senders from keystores', () => {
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
    return keystore.createPublisherAccounts({ validators: true, prover: true });
  }

  async function assemble(
    files: unknown[],
    opts: {
      emptyFunder?: string;
      forwarderAddress?: EthAddress;
      createCalls?: { address: string; opts: CreateNodeSenderOpts }[];
    } = {},
  ) {
    const accounts = resolve(files);
    const makeSender = ({ address }: EthSigner, senderOpts: CreateNodeSenderOpts) => {
      opts.createCalls?.push({ address: address.toString().toLowerCase(), opts: senderOpts });
      return mock<L1TxUtils>({
        getSenderAddress: () => address,
        getSenderBalance: () => Promise.resolve(address.toString() === opts.emptyFunder ? 0n : 10n),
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
      },
    );
    return { accounts, nodePublishers };
  }

  async function managers(
    files: unknown[],
    opts: {
      emptyFunder?: string;
      fundingConfig?: { publisherFundingThreshold?: bigint; publisherFundingAmount?: bigint };
    } = {},
  ) {
    const transfers: { from: string; to: string; value: bigint }[] = [];
    jest.spyOn(Multicall3, 'forwardValue').mockImplementation((calls, payer) => {
      transfers.push(...calls.map(call => ({ from: payer.getSenderAddress().toString(), ...call })));
      return Promise.resolve({ receipt: mock<TransactionReceipt>() });
    });

    const { nodePublishers } = await assemble(files, { emptyFunder: opts.emptyFunder });
    const config = opts.fundingConfig ?? { publisherFundingThreshold: 20n, publisherFundingAmount: 5n };
    const sequencer = new TestPublisherManager(nodePublishers.validators, config);
    const prover = new TestPublisherManager(nodePublishers.prover?.publishers ?? [], config);
    return { sequencer, prover, transfers, nodePublishers };
  }

  async function topUps(
    files: unknown[],
    opts: {
      emptyFunder?: string;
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

  it('never borrows a funder from another file when a payer is absent, empty, or funding config is incomplete', async () => {
    const unfunded = { ...fileB, fundingAccount: undefined };
    expect(await topUps([fileA, unfunded])).toEqual([paymentA]);
    expect(await topUps([unfunded, fileA])).toEqual([paymentA]);
    expect(await topUps([fileA, fileB], { emptyFunder: funderA })).toEqual([paymentB]);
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

  it('disables an overlapping funder without preventing other accounts from paying or creating a second client', async () => {
    const createCalls: { address: string; opts: CreateNodeSenderOpts }[] = [];
    const { nodePublishers } = await assemble(
      [{ ...fileA, remoteSigner: fileB.remoteSigner, fundingAccount: publisherB }, fileB],
      { createCalls },
    );
    expect(nodePublishers.validators[0].funder).toBeUndefined();
    expect(nodePublishers.validators[1].funder).toBeDefined();
    // Exactly one sender per distinct address (publisherA, publisherB, funderB) — no duplicate client for publisherB.
    expect(createCalls.filter(c => c.address === publisherB.toLowerCase())).toHaveLength(1);
    expect(await topUps([{ ...fileA, remoteSigner: fileB.remoteSigner, fundingAccount: publisherB }, fileB])).toEqual([
      paymentB,
    ]);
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
    expect(nodePublishers.validators[0].funder!.sender).toBe(nodePublishers.validators[1].funder!.sender);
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

  it('shares one sender and funder object across roles without topping up a common publisher twice', async () => {
    const files = [{ ...fileA, prover: { id: publisherB, publisher: [publisherA, publisherB] } }];
    const createCalls: { address: string; opts: CreateNodeSenderOpts }[] = [];
    const { nodePublishers } = await assemble(files, { createCalls });

    expect(nodePublishers.validators).toHaveLength(1);
    expect(nodePublishers.prover!.publishers).toHaveLength(2);
    // Shared publisher shares both SharedL1Sender and underlying L1TxUtils across sequencer and prover.
    expect(nodePublishers.validators[0].sharedSender).toBe(nodePublishers.prover!.publishers[0].sharedSender);
    expect(nodePublishers.validators[0].sender).toBe(nodePublishers.prover!.publishers[0].sender);
    // Shared funder shares the exact same SharedL1Sender object across roles.
    expect(nodePublishers.validators[0].funder).toBe(nodePublishers.prover!.publishers[0].funder);
    expect(nodePublishers.validators[0].funder).toBe(nodePublishers.prover!.publishers[1].funder);
    // Shared publisher gets sequencer scope, prover-only publisher gets prover scope, funder created once.
    expect(createCalls).toEqual(
      expect.arrayContaining([
        { address: publisherA.toLowerCase(), opts: expect.objectContaining({ role: 'sequencer', scope: 'sequencer' }) },
        { address: publisherB.toLowerCase(), opts: expect.objectContaining({ role: 'prover', scope: 'prover' }) },
        { address: funderA.toLowerCase(), opts: expect.objectContaining({ role: 'funder', scope: 'sequencer' }) },
      ]),
    );
    expect(await topUps(files)).toEqual([paymentA, { ...paymentB, from: funderA }]);
  });

  it('does not spend the dormant prover’s funds for an unfunded validator sharing the same sender', async () => {
    const { sequencer, prover, transfers, nodePublishers } = await managers([
      { ...fileA, fundingAccount: undefined },
      { schemaVersion: 2, remoteSigner: fileA.remoteSigner, prover: publisherA, fundingAccount: funderA },
    ]);
    expect(nodePublishers.validators[0].sender).toBe(nodePublishers.prover!.publishers[0].sender);
    expect(nodePublishers.validators[0].funder).toBeUndefined();
    expect(nodePublishers.prover!.publishers[0].funder).toBeDefined();

    await sequencer.start();
    await sequencer.stop();
    expect(transfers).toEqual([]);

    await prover.start();
    await prover.stop();
    expect(transfers).toEqual([paymentA]);
  });

  it('funds a shared publisher from whichever funded manager is running and hands off cleanly', async () => {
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
      /Conflicting funding accounts/,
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

  it('uses the injected prover sender for the same sequencer address without constructing a duplicate', async () => {
    const accounts = resolve([{ ...fileA, prover: publisherA }]);
    const injected = mock<L1TxUtils>({ getSenderAddress: () => EthAddress.fromString(publisherA) });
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
    expect(validators[0].sender).toBe(injected);
    expect(prover!.publishers[0]).toBe(validators[0]);
  });

  it('builds real interned L1TxUtils with shared delayer, sequencer kzg, direct funding, and rejects forwarder+prover sharing', async () => {
    const sharedPubKey = generatePrivateKey();
    const proverOnlyKey = generatePrivateKey();
    const funderKey = generatePrivateKey();
    const accounts = resolve([
      {
        schemaVersion: 2,
        publisher: sharedPubKey,
        fundingAccount: funderKey,
        validators: [{ attester: generatePrivateKey(), feeRecipient }],
        prover: { id: EthAddress.random().toString(), publisher: [sharedPubKey, proverOnlyKey] },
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
    const proverSharedSender = nodePublishers.prover!.publishers[0].sender;
    const proverOnlySender = nodePublishers.prover!.publishers[1].sender;
    const funderSender = nodePublishers.validators[0].funder!.sender;

    expect(seqSender).toBeInstanceOf(L1TxUtils);
    expect(seqSender).toBe(proverSharedSender);
    expect(proverOnlySender).not.toBe(seqSender);
    expect(nodePublishers.validators[0].funder).toBe(nodePublishers.prover!.publishers[0].funder);
    // Shared delayer is attached across sequencer, prover, and funder senders.
    expect(seqSender.delayer).toBeDefined();
    expect(proverOnlySender.delayer).toBe(seqSender.delayer);
    expect(funderSender.delayer).toBe(seqSender.delayer);

    // Reject incompatible forwarded sequencer + direct prover sharing the same address.
    await expect(
      createNodePublishers(
        mockViemClient(),
        accounts,
        { ...baseConfig, sequencerPublisherForwarderAddress: EthAddress.random() },
        {
          telemetry: getTelemetryClient(),
          dateProvider: new DateProvider(),
          kzg: Blob.getViemKzgInstance(),
        },
      ),
    ).rejects.toThrow(/cannot be shared between a forwarded sequencer publisher and a direct prover publisher/);

    // Non-overlapping forwarded sequencer + direct prover + direct funder works cleanly.
    const separateAccounts = resolve([
      {
        schemaVersion: 2,
        publisher: sharedPubKey,
        fundingAccount: funderKey,
        validators: [{ attester: generatePrivateKey(), feeRecipient }],
        prover: { id: EthAddress.random().toString(), publisher: proverOnlyKey },
      },
    ]);
    const forwarded = await createNodePublishers(
      mockViemClient(),
      separateAccounts,
      { ...baseConfig, sequencerPublisherForwarderAddress: EthAddress.random() },
      {
        telemetry: getTelemetryClient(),
        dateProvider: new DateProvider(),
        kzg: Blob.getViemKzgInstance(),
      },
    );
    expect(forwarded.validators[0].sender).toBeInstanceOf(ForwarderL1TxUtils);
    expect(forwarded.prover!.publishers[0].sender).not.toBeInstanceOf(ForwarderL1TxUtils);
    expect(forwarded.validators[0].funder!.sender).not.toBeInstanceOf(ForwarderL1TxUtils);
  });
});
