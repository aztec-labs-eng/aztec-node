import { getPublicClient } from '@aztec-labs/ethereum/client';
import type { L1Attempt } from '@aztec-labs/ethereum/l1-attempts';
import {
  L1BundleJournal,
  type OfferDelivery,
  type PrivateTransport,
  type RecordedOffer,
  createPrivateBundleTransport,
} from '@aztec-labs/ethereum/private-bundles';
import {
  type Anvil,
  EthCheatCodes,
  FakeBundleBuilder,
  type RecordingRpcServer,
  TEST_EXIT_DATA,
  TEST_PROOF_DATA,
  describeWithAnvil,
  signBundleTransaction,
  startAnvil,
  startRecordingRpcServer,
} from '@aztec-labs/ethereum/test';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { type EthPrivateKey, KeystoreManager } from '@aztec-labs/node-keystore';
import { createL1AttemptStore, createL1BundleStore, createRelayerL1TxStore } from '@aztec-labs/node-lib/factories';
import type { RelayDeployment } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { type Hex, bytesToHex, concat, keccak256, numberToHex, slice } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { RelayPublisherPool } from './publisher-pool.js';
import { getExecutionWorkKey } from './work-keys.js';

const MNEMONIC = 'test test test test test test test test test test test junk';
const CONTRACT = EthAddress.fromNumber(0xc0de).toString();
const SLOTS = { proofs: 0, exits: 1, isBlocked: 2 };

/**
 * Counts the proofs and the exits that it gets, in the first two slots, and never rejects one for being repeated. An exit
 * reverts before the first proof, or if the third slot is set.
 */
const CONTRACT_CODE = concat([
  '0x5f3560e01c63',
  slice(TEST_PROOF_DATA, 0, 4),
  '0x14602657',
  '0x5f541560025417602257',
  '0x60015460010160015500',
  '0x5b5f5ffd',
  '0x5b5f546001015f5500',
]);

type Signed = { hash: Hex; serializedTransaction: Hex };

describeWithAnvil('private bundles of a proof and an exit', () => {
  const log = createLogger('relayer:test:private-bundles');
  const deployment: RelayDeployment = {
    l1ChainId: foundry.id,
    rollupVersion: 7,
    ledger: AztecAddress.fromNumberUnsafe(3),
    vault: EthAddress.random(),
  };
  const journalDeployment = { ...deployment, ledger: deployment.ledger.toString() };
  const prover = mnemonicToAccount(MNEMONIC, { addressIndex: 5 });
  const relayerKey = bytesToHex(mnemonicToAccount(MNEMONIC, { addressIndex: 0 }).getHdKey().privateKey!);
  const relayer = EthAddress.fromString(mnemonicToAccount(MNEMONIC, { addressIndex: 0 }).address);
  const workKey = getExecutionWorkKey(new Fr(1));

  let anvil: Anvil;
  /** The RPC of the node, which is public. */
  let rpc: RecordingRpcServer;
  /** Reaches L1 without going through the public RPC. */
  let chain: { client: ViemPublicClient; cheatCodes: EthCheatCodes };
  let builder: FakeBundleBuilder;
  let dataDirectory: string;
  let pool: RelayPublisherPool;
  let bundles: L1BundleJournal;
  let closeStores: () => Promise<void>;
  let transport: PrivateTransport;
  /** What the prover node would have in its own journal, on disk. */
  let proofJournal: Set<string>;
  let exits: Signed[];

  beforeEach(async () => {
    const started = await startAnvil({ port: 0 });
    anvil = started.anvil;
    rpc = await startRecordingRpcServer({ forwardTo: started.rpcUrl });
    chain = {
      client: getPublicClient({ l1RpcUrls: [started.rpcUrl], l1ChainId: foundry.id }),
      cheatCodes: new EthCheatCodes([started.rpcUrl], new DateProvider()),
    };
    await chain.cheatCodes.setAutomine(false);
    await chain.cheatCodes.rpcCall('anvil_setCode', [CONTRACT, CONTRACT_CODE]);
    await chain.cheatCodes.mine(3);
    builder = await FakeBundleBuilder.start(chain);
    dataDirectory = await mkdtemp(join(tmpdir(), 'private-bundles-test-'));
    proofJournal = new Set();
    exits = [];
    await start();
  });

  afterEach(async () => {
    await stop();
    await builder.stop();
    await rpc.close();
    await anvil.stop();
    await rm(dataDirectory, { recursive: true, force: true, maxRetries: 3 });

    // Whatever happened in the test, the public RPC never saw an exit.
    for (const { hash, serializedTransaction } of exits) {
      const seen = JSON.stringify(rpc.requests.filter(({ method }) => method !== 'eth_getTransactionReceipt'));
      expect(seen).not.toContain(serializedTransaction.slice(2));
      expect(seen).not.toContain(hash.slice(2));
    }
  });

  const getClient = () => getPublicClient({ l1RpcUrls: [rpc.url], l1ChainId: foundry.id, viemPollingIntervalMS: 50 });

  const start = async () => {
    const storeConfig = { dataDirectory, dataStoreMapSizeKb: 1024 };
    const keyStore = new KeystoreManager({
      schemaVersion: 1,
      relayer: { payee: EthAddress.random(), publisher: [relayerKey as EthPrivateKey] },
    });
    const attemptStore = await createL1AttemptStore(storeConfig);
    pool = new RelayPublisherPool({
      client: getClient(),
      signers: keyStore.createRelayerSigners()!.signers,
      payee: EthAddress.random(),
      config: { ethereumSlotDuration: 12 },
      attemptStore,
      openTxStore: () => createRelayerL1TxStore(storeConfig, log),
      dateProvider: new DateProvider(),
      log,
    });
    await pool.start(deployment);
    const store = await createL1BundleStore(storeConfig);
    bundles = await L1BundleJournal.open({ client: getClient(), store, l1ChainId: foundry.id });
    closeStores = async () => {
      await attemptStore.close();
      await bundles.stop();
      await store.close();
    };
    await reconcile();
    transport = createPrivateBundleTransport({
      builders: [builder.getSettings()],
      accounts: [relayer, EthAddress.fromString(prover.address)],
      l1ChainId: foundry.id,
      l1RpcUrls: [rpc.url],
    });
  };

  const stop = async () => {
    await pool.stop();
    await closeStores();
  };

  const restart = async () => {
    await stop();
    await start();
  };

  const reconcile = async () => {
    const { number, hash } = await chain.client.getBlock({ blockTag: 'latest', includeTransactions: false });
    await bundles.reconcile({ number, hash });
    return number;
  };

  const signProof = async (overrides: { nonce?: number; maxFeePerGas?: bigint } = {}): Promise<Signed> => {
    const nonce = await chain.client.getTransactionCount({ address: prover.address });
    // The builder needs priority fees that decrease in order.
    const fees = { maxFeePerGas: 10n ** 11n, maxPriorityFeePerGas: 2n * 10n ** 9n };
    return await signBundleTransaction(prover, { to: CONTRACT, data: TEST_PROOF_DATA, nonce, ...fees, ...overrides });
  };

  const waitForLease = () =>
    retryFastUntil(
      () => pool.tryAcquireLease({ requirement: { gasLimit: 200_000n, blobCount: 0 }, expiresInMs: 60_000 }),
      'the account of the relayer',
    );

  const signExit = async (bundleId: string | undefined, targetBlockNumber: bigint, maxFeePerGas = 10n ** 11n) => {
    const lease = await waitForLease();
    const { attempt, serializedTransaction } = await lease.signPrivate({
      to: CONTRACT,
      data: TEST_EXIT_DATA,
      gasLimit: 200_000n,
      maxFeePerGas,
      maxPriorityFeePerGas: 10n ** 9n,
      role: 'execution',
      work: [{ key: workKey }],
      target: { blockNumber: targetBlockNumber },
      endpointIds: ['TEST'],
      bundleId,
    });
    const signed = { hash: attempt.hash, serializedTransaction };
    exits.push(signed);
    return { ...signed, nonce: attempt.nonce };
  };

  /** Signs a proof and an exit for the next block, and records them everywhere. */
  const recordBundle = async (id: string, proofOverrides?: Parameters<typeof signProof>[0]) => {
    const targetBlockNumber = (await reconcile()) + 1n;
    const exit = await signExit(id, targetBlockNumber);
    const proof = await signProof(proofOverrides);
    proofJournal.add(proof.hash);
    const recorded = await bundles.record({
      id,
      endpointIds: ['TEST'],
      targetBlockNumber,
      parent: { number: targetBlockNumber - 1n, hash: numberToHex(1, { size: 32 }) },
      proof: { ...proof, isRecorded: ({ hash }) => proofJournal.has(hash) },
      exits: [{ ...exit, isRecorded: expected => pool.attempts.hasBundledAttempt(expected) }],
    });
    return { proof, exit, recorded };
  };

  const submit = (recorded: RecordedOffer): Promise<OfferDelivery> =>
    transport.submit(recorded, { targetTimeMs: Date.now() + 12_000 });

  /** Records and sends a bundle, and lets its target block pass without it. */
  const miss = async () => {
    const { proof, exit, recorded } = await recordBundle('first');
    await submit(recorded);
    await builder.mine();
    await reconcile();
    return { proof, exit };
  };

  /** Sends a proof through the public RPC, as the prover node does without a bundle. */
  const sendProofPublicly = async (proof: Signed) => {
    await getClient().sendRawTransaction(proof);
    await chain.cheatCodes.mine();
  };

  const getStored = async (slot: number) =>
    Number(await chain.client.getStorageAt({ address: CONTRACT, slot: numberToHex(slot) }));

  const getCounts = async () => ({ proofs: await getStored(SLOTS.proofs), exits: await getStored(SLOTS.exits) });

  const getStates = async (id = 'first') => {
    await reconcile();
    const bundle = bundles.getBundles().find(bundle => bundle.id === id);
    return bundle?.transactions.map(({ state }) => (state.type === 'mined' ? state.status : state.type));
  };

  const waitForAttempt = (hash: Hex, type: L1Attempt['state']['type']) =>
    retryFastUntil(
      () => pool.attempts.getAttempts().find(attempt => attempt.hash === hash && attempt.state.type === type),
      `attempt ${type}`,
    );

  const getPublicSends = () =>
    rpc.requests.filter(({ method }) => method.startsWith('eth_send')).map(({ params }) => keccak256(params[0] as Hex));

  const getBalance = () => chain.client.getBalance({ address: relayer.toString() });

  it('has the proof and the exit in the same block, in order, without the public RPC', async () => {
    const { proof, exit, recorded } = await recordBundle('first');
    await expect(submit(recorded)).resolves.toMatchObject({ status: 'accepted' });
    await expect(builder.mineHonestly(builder.bundles[0])).resolves.toEqual([proof.hash, exit.hash]);
    await expect(getCounts()).resolves.toEqual({ proofs: 1, exits: 1 });
    await expect(getStates()).resolves.toEqual(['success', 'success']);
    await expect(waitForAttempt(exit.hash, 'mined')).resolves.toMatchObject({ bundleIds: ['first'] });
    expect(getPublicSends()).toEqual([]);
  });

  it('pays nothing for an exit that fails, whose account tries again with the same nonce', async () => {
    const { proof, exit, recorded } = await recordBundle('first');
    await chain.cheatCodes.rpcCall('anvil_setStorageAt', [
      CONTRACT,
      numberToHex(SLOTS.isBlocked, { size: 32 }),
      numberToHex(1, { size: 32 }),
    ]);
    const balance = await getBalance();
    await submit(recorded);
    await expect(builder.mineHonestly(builder.bundles[0])).resolves.toEqual([proof.hash]);
    await expect(getBalance()).resolves.toEqual(balance);
    await expect(getStates()).resolves.toEqual(['success', 'pending']);

    await waitForAttempt(exit.hash, 'missed');
    await chain.cheatCodes.rpcCall('anvil_setStorageAt', [
      CONTRACT,
      numberToHex(SLOTS.isBlocked, { size: 32 }),
      numberToHex(0, { size: 32 }),
    ]);
    const retry = await signExit(undefined, (await reconcile()) + 1n, 2n * 10n ** 11n);
    expect(retry.nonce).toBe(exit.nonce);
    // The builder still has the first one, and only one of the two can be mined.
    const outcomes = await builder.mine(exit.serializedTransaction, retry.serializedTransaction);
    expect(outcomes.filter(outcome => outcome === 'success')).toHaveLength(1);
    await expect(getCounts()).resolves.toEqual({ proofs: 1, exits: 1 });
  });

  it('leaves out an exit with a nonce gap, and mines nothing if the proof has one', async () => {
    const { proof, recorded } = await recordBundle('first', { nonce: 1 });
    await submit(recorded);
    await expect(builder.mineHonestly(builder.bundles[0])).resolves.toEqual([]);
    await expect(getCounts()).resolves.toEqual({ proofs: 0, exits: 0 });
    await expect(getStates()).resolves.toEqual(['pending', 'pending']);

    // Once something fills the gap, the proof can still be mined.
    await sendProofPublicly(await signProof());
    await expect(builder.mine(proof.serializedTransaction)).resolves.toEqual(['success']);
    await expect(getStates()).resolves.toEqual(['success', 'pending']);

    const targetBlockNumber = (await reconcile()) + 1n;
    const [next, other] = [await signProof(), mnemonicToAccount(MNEMONIC, { addressIndex: 6 })];
    const early = await signBundleTransaction(other, { to: CONTRACT, data: TEST_EXIT_DATA, nonce: 1 });
    const isRecorded = () => true;
    const second = await bundles.record({
      id: 'second',
      endpointIds: ['TEST'],
      targetBlockNumber,
      parent: { number: targetBlockNumber - 1n, hash: numberToHex(1, { size: 32 }) },
      proof: { ...next, isRecorded },
      exits: [{ ...early, isRecorded }],
    });
    await submit(second);
    await expect(builder.mineHonestly(builder.bundles[1])).resolves.toEqual([next.hash]);
  });

  it('does nothing twice if the bundle is mined after both were sent again', async () => {
    const { proof, exit } = await miss();
    await expect(builder.mineHonestly(builder.bundles[0])).resolves.toEqual([]);

    const ordinary = await signProof({ maxFeePerGas: 2n * 10n ** 11n });
    await sendProofPublicly(ordinary);
    await waitForAttempt(exit.hash, 'missed');
    const retry = await signExit(undefined, (await reconcile()) + 1n, 2n * 10n ** 11n);
    expect(retry.nonce).toBe(exit.nonce);
    await expect(builder.mine(retry.serializedTransaction)).resolves.toEqual(['success']);

    await expect(builder.mine(proof.serializedTransaction, exit.serializedTransaction)).resolves.toEqual([
      undefined,
      undefined,
    ]);
    await expect(getCounts()).resolves.toEqual({ proofs: 1, exits: 1 });
    await expect(getStates()).resolves.toEqual(['replaced', 'replaced']);
    await waitForAttempt(exit.hash, 'displaced');
    expect(getPublicSends()).toEqual([ordinary.hash]);
  });

  it('knows a bundle that is mined late, and its accounts cannot repeat it', async () => {
    const { proof, exit } = await miss();
    await expect(builder.mine(proof.serializedTransaction, exit.serializedTransaction)).resolves.toEqual([
      'success',
      'success',
    ]);
    await expect(getStates()).resolves.toEqual(['success', 'success']);
    await waitForAttempt(exit.hash, 'mined');
    await expect(signExit(undefined, (await reconcile()) + 1n)).rejects.toMatchObject({ reason: 'work-held' });

    const ordinary = await signProof({ nonce: 0, maxFeePerGas: 2n * 10n ** 11n });
    await expect(sendProofPublicly(ordinary)).rejects.toThrow();
    await expect(getCounts()).resolves.toEqual({ proofs: 1, exits: 1 });
  });

  it('pays once for an exit that is mined before its proof, and still allows the proof', async () => {
    const { proof, exit } = await miss();
    const balance = await getBalance();
    await expect(builder.mine(exit.serializedTransaction)).resolves.toEqual(['reverted']);
    const attempt = await waitForAttempt(exit.hash, 'mined');
    const cost = balance - (await getBalance());
    expect(cost).toBeGreaterThan(0n);
    expect(attempt).toMatchObject({ state: { status: 'reverted', cost } });
    await expect(getStates()).resolves.toEqual(['pending', 'reverted']);

    await expect(builder.mine(proof.serializedTransaction)).resolves.toEqual(['success']);
    await expect(getStates()).resolves.toEqual(['success', 'reverted']);
    await expect(builder.mine(exit.serializedTransaction)).resolves.toEqual([undefined]);
    await expect(getCounts()).resolves.toEqual({ proofs: 1, exits: 0 });
  });

  it('sends nothing after a restart between the two journals, and frees the account of the exit', async () => {
    const targetBlockNumber = (await reconcile()) + 1n;
    const exit = await signExit('first', targetBlockNumber);
    await restart();
    expect(bundles.getBundles()).toEqual([]);
    expect(pool.attempts.getAttempts()).toMatchObject([
      { hash: exit.hash, bundleIds: ['first'], state: { type: 'live' } },
    ]);

    await builder.mine();
    const retry = await signExit('second', targetBlockNumber + 1n);
    expect(retry.nonce).toBe(exit.nonce);
    expect(builder.requests).toEqual([]);
    expect(getPublicSends()).toEqual([]);
  });

  it('follows a bundle after a restart before it was sent, and never sends it', async () => {
    const { exit } = await recordBundle('first');
    await restart();
    await expect(getStates()).resolves.toEqual(['pending', 'pending']);
    expect(pool.getFreeAccounts()).toEqual([]);

    await builder.mine();
    await waitForAttempt(exit.hash, 'missed');
    expect(builder.requests).toEqual([]);
    expect(getPublicSends()).toEqual([]);
  });

  it('finds what was mined while it was down, even if the endpoint never answered', async () => {
    const { exit, recorded } = await recordBundle('first');
    builder.answer = () => undefined;
    await expect(transport.submit(recorded, { targetTimeMs: Date.now() + 1000 })).resolves.toMatchObject({
      status: 'unknown',
    });
    await stop();
    await builder.mineHonestly(builder.bundles[0]);
    await start();
    await expect(getStates()).resolves.toEqual(['success', 'success']);
    expect(pool.attempts.getAttempts()).toMatchObject([{ hash: exit.hash, state: { type: 'mined' } }]);
    expect(builder.requests).toHaveLength(1);
    expect(getPublicSends()).toEqual([]);
  });

  it('only allows the proof to go to the public RPC if the endpoint does not take bundles', async () => {
    const { proof, exit, recorded } = await recordBundle('first');
    builder.answer = ({ id }) => ({ body: { jsonrpc: '2.0', id, error: { code: -32601, message: 'no method' } } });
    await expect(submit(recorded)).resolves.toMatchObject({ status: 'refused' });

    await sendProofPublicly(proof);
    await expect(getStates()).resolves.toEqual(['success', 'pending']);
    await waitForAttempt(exit.hash, 'missed');
    expect(getPublicSends()).toEqual([proof.hash]);
    expect(builder.requests).toHaveLength(1);
  });

  it('keeps following both transactions through a reorg', async () => {
    const { proof, exit, recorded } = await recordBundle('first');
    await submit(recorded);
    await builder.mineHonestly(builder.bundles[0]);
    await waitForAttempt(exit.hash, 'mined');
    await expect(getStates()).resolves.toEqual(['success', 'success']);

    await chain.cheatCodes.reorgWithReplacement(1);
    await expect(getStates()).resolves.toEqual(['pending', 'pending']);
    await waitForAttempt(exit.hash, 'missed');
    await builder.mine(proof.serializedTransaction, exit.serializedTransaction);
    await expect(getStates()).resolves.toEqual(['success', 'success']);
    await expect(getCounts()).resolves.toEqual({ proofs: 1, exits: 1 });

    await expect(bundles.forget(['first'])).rejects.toThrow(/could still be mined/);
    await chain.cheatCodes.mine(3);
    await getStates();
    await bundles.forget(['first']);
    expect(bundles.getBundles()).toEqual([]);
  });

  it('gives each journal the same deployment and purpose for the exit', async () => {
    const { exit } = await recordBundle('first');
    expect(pool.attempts.getWorkHold(journalDeployment, workKey)).toEqual({
      sender: relayer,
      nonce: exit.nonce,
      retired: false,
    });
  });
});
