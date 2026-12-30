import { createExtendedL1Client, getPublicClient } from '@aztec-labs/ethereum/client';
import type { IL1AttemptStore, L1Attempt } from '@aztec-labs/ethereum/l1-attempts';
import {
  DisplacedTransactionError,
  type L1TxState,
  type L1TxUtils,
  TxUtilsState,
} from '@aztec-labs/ethereum/l1-tx-utils';
import {
  type Anvil,
  EthCheatCodes,
  type RecordingRpcServer,
  describeWithAnvil,
  startAnvil,
  startRecordingRpcServer,
} from '@aztec-labs/ethereum/test';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { TimeoutError } from '@aztec-labs/foundation/error';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { sleep } from '@aztec-labs/foundation/sleep';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { type EthPrivateKey, KeystoreManager } from '@aztec-labs/node-keystore';
import { createL1AttemptStore, createRelayerL1TxStore } from '@aztec-labs/node-lib/factories';
import type { RelayDeployment } from '@aztec-labs/relay-lib';
import { estimateRelayPriorityFees } from '@aztec-labs/relay-lib/client';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { jest } from '@jest/globals';
import { mkdtemp, readFile, readdir, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { setImmediate } from 'timers/promises';
import { type Hex, bytesToHex, keccak256, numberToHex } from 'viem';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import { foundry, mainnet } from 'viem/chains';

import type { PrivateTransaction, RelayPublisherLease, UnsentTransaction } from './publisher-lease.js';
import { RelayPublisherPool, type RelayPublisherPoolDeps } from './publisher-pool.js';
import { SETTLEMENT_TASK, getExecutionWorkKey } from './work-keys.js';

const MNEMONIC = 'test test test test test test test test test test test junk';
const SLOT_DURATION = 12;
const TIMEOUT_MS = 60_000;

describeWithAnvil('RelayPublisherPool', () => {
  const log = createLogger('relayer:test:publisher-pool');
  const vault = EthAddress.random();
  const payee = EthAddress.random();
  const deployment: RelayDeployment = {
    l1ChainId: foundry.id,
    rollupVersion: 7,
    ledger: AztecAddress.fromNumberUnsafe(3),
    vault,
  };
  const keys = [0, 1].map(addressIndex =>
    bytesToHex(mnemonicToAccount(MNEMONIC, { addressIndex }).getHdKey().privateKey!),
  ) as EthPrivateKey[];
  const request = { to: EthAddress.fromNumber(0x1234).toString(), value: 1n };

  let anvil: Anvil;
  let anvilUrl: string;
  /** Public endpoint, which the pool uses. */
  let rpc: RecordingRpcServer;
  let isRpcDown: boolean;
  /** Holds the answers of the public endpoint to transactions, which L1 gets anyway. */
  let answerGate: Promise<void> | undefined;
  /** Reaches anvil without going through the public endpoint, as a private one would. */
  let privateClient: ViemPublicClient;
  let cheatCodes: EthCheatCodes;
  let dataDirectory: string;
  let attemptStore: IL1AttemptStore;
  let pool: RelayPublisherPool;
  /** Runs before the journal writes. */
  let beforeSave: ((attempts: L1Attempt[]) => void) | undefined;
  /** Ordinary transactions in the store, from which a restarted pool can resume them. */
  let savedHashes: Set<Hex>;

  beforeEach(async () => {
    const started = await startAnvil({ port: 0 });
    anvil = started.anvil;
    anvilUrl = started.rpcUrl;
    isRpcDown = false;
    answerGate = undefined;
    beforeSave = undefined;
    savedHashes = new Set();
    rpc = await startRecordingRpcServer({
      forwardTo: started.rpcUrl,
      answer: async (method, forward) => {
        if (isRpcDown) {
          throw new Error('down');
        }
        const answer = await forward();
        if (method === 'eth_sendRawTransaction') {
          await answerGate;
        }
        return answer;
      },
    });
    privateClient = getPublicClient({ l1RpcUrls: [started.rpcUrl], l1ChainId: foundry.id });
    cheatCodes = new EthCheatCodes([started.rpcUrl], new DateProvider());
    await cheatCodes.setAutomine(false);
    await cheatCodes.mine(3);
    dataDirectory = await mkdtemp(join(tmpdir(), 'publisher-pool-test-'));
    attemptStore = await createL1AttemptStore({ dataDirectory, dataStoreMapSizeKb: 1024 });
    pool = await startPool();
  });

  afterEach(async () => {
    isRpcDown = false;
    await pool.stop();
    await attemptStore.close();
    await rpc.close();
    await anvil.stop();
    await rm(dataDirectory, { recursive: true, force: true, maxRetries: 3 });
  });

  const makePool = (overrides: Partial<RelayPublisherPoolDeps> = {}, accounts = 1) => {
    const keyStore = new KeystoreManager({ schemaVersion: 1, relayer: { payee, publisher: keys.slice(0, accounts) } });
    return new RelayPublisherPool({
      client: getPublicClient({ l1RpcUrls: [rpc.url], l1ChainId: foundry.id, viemPollingIntervalMS: 50 }),
      signers: keyStore.createRelayerSigners()!.signers,
      payee,
      config: {
        ethereumSlotDuration: SLOT_DURATION,
        checkIntervalMs: 50,
        stallTimeMs: 12_000,
        txTimeoutMs: TIMEOUT_MS,
        cancelTxOnTimeout: false,
      },
      attemptStore: hookSaves(attemptStore),
      openTxStore: () => openHookedTxStore((_state, save) => save()),
      dateProvider: new DateProvider(),
      log,
      ...overrides,
    });
  };

  const hookSaves = (store: IL1AttemptStore): IL1AttemptStore => ({
    saveAttempts: async attempts => {
      beforeSave?.(attempts);
      await store.saveAttempts(attempts);
    },
    loadAttempts: () => store.loadAttempts(),
    deleteAttempts: hashes => store.deleteAttempts(hashes),
    close: () => store.close(),
  });

  /** Opens the store of ordinary transactions, and runs a hook in place of each write. */
  const openHookedTxStore = async (
    onSave: (state: L1TxState, save: () => Promise<L1TxState>) => Promise<L1TxState>,
  ) => {
    const store = await createRelayerL1TxStore({ dataDirectory, dataStoreMapSizeKb: 1024 }, log);
    const saveState = store.saveState.bind(store);
    store.saveState = (account, state) =>
      onSave(state, async () => {
        const saved = await saveState(account, state);
        saved.txHashes.forEach(hash => savedHashes.add(hash));
        return saved;
      });
    return store;
  };

  const startPool = async (accounts?: number) => {
    const pool = makePool({}, accounts);
    await pool.start(deployment);
    return pool;
  };

  const restartPool = async () => {
    await pool.stop();
    pool = await startPool();
  };

  const tryLease = (expiresInMs = 60_000) =>
    pool.tryAcquireLease({ requirement: { gasLimit: 100_000n, blobCount: 0 }, expiresInMs });

  const waitForLease = (): Promise<RelayPublisherLease> => retryFastUntil(() => tryLease(), 'lease');

  const purposeOf = (key: string) => ({ role: 'settle', work: [{ key }] });

  const sendOrdinary = (lease: RelayPublisherLease, key: string) =>
    lease.sendOrdinary(purposeOf(key), utils => utils.sendAndMonitorTransaction(request));

  const signPrivate = async (lease: RelayPublisherLease, key: string, overrides: Partial<PrivateTransaction> = {}) =>
    lease.signPrivate({
      ...request,
      role: 'execute',
      work: [{ key }],
      gasLimit: 21_000n,
      maxFeePerGas: 10n ** 11n,
      maxPriorityFeePerGas: 1n,
      target: { blockNumber: BigInt(await cheatCodes.blockNumber()) + 1n },
      endpointIds: ['TEST'],
      ...overrides,
    });

  const getPublicSends = (): Hex[] =>
    rpc.requests
      .filter(({ method }) => method === 'eth_sendRawTransaction')
      .map(({ params }) => String(params[0]) as Hex);

  /** Waits until ordinary transactions are sent and saved, since the endpoint gets them before they are saved. */
  const waitForSends = (count: number) =>
    retryFastUntil(() => {
      const hashes = getPublicSends().map(signed => keccak256(signed));
      return hashes.length >= count && hashes.every(hash => savedHashes.has(hash));
    }, `${count} saved sends`);

  const getAttempt = (hash: Hex) => pool.attempts.getAttempts().find(attempt => attempt.hash === hash);

  const waitForState = (hash: Hex, state: L1Attempt['state']['type']) =>
    retryFastUntil(() => getAttempt(hash)?.state.type === state, `attempt ${state}`);

  /** Waits until the pool has checked the head of L1 several times. */
  const waitForHeadChecks = () => {
    const { length } = rpc.requests;
    return retryFastUntil(() => rpc.requests.length > length + 10, 'checks of the L1 head');
  };

  /** Takes the last ordinary transaction out of the pool of the L1 node, so that only a later send can mine it. */
  const dropLastSend = async () => {
    const signed = getPublicSends().at(-1)!;
    await cheatCodes.dropTransaction(keccak256(signed));
    return signed;
  };

  const passTime = async (seconds: number) =>
    cheatCodes.warp((await cheatCodes.lastBlockTimestamp()) + seconds, { silent: true });

  const landPrivately = async (serializedTransaction: Hex) => {
    await privateClient.sendRawTransaction({ serializedTransaction });
    await cheatCodes.mine();
  };

  it('records an ordinary transaction and its speed-up before sending each', async () => {
    const sentBeforeSave = new Map<Hex, boolean>();
    beforeSave = attempts => {
      const sent = getPublicSends().map(signed => keccak256(signed));
      attempts
        .filter(({ hash }) => !sentBeforeSave.has(hash))
        .forEach(({ hash }) => sentBeforeSave.set(hash, sent.includes(hash)));
    };

    const lease = await waitForLease();
    const sending = sendOrdinary(lease, 'batch');
    await waitForSends(1);
    await dropLastSend();
    await passTime(20);
    await waitForSends(2);
    await cheatCodes.mine();
    const { receipt } = await sending;

    const [first, second] = getPublicSends().map(signed => keccak256(signed));
    expect(receipt.transactionHash).toBe(second);
    expect(sentBeforeSave).toEqual(
      new Map([
        [first, false],
        [second, false],
      ]),
    );
    await waitForState(second, 'mined');
    const common = { sender: lease.address, payee, nonce: 0, role: 'settle', work: [{ key: 'batch', retired: false }] };
    expect(getAttempt(first)).toMatchObject({
      ...common,
      deployment: { rollupVersion: 7, vault },
      route: { type: 'ordinary', kind: 'initial' },
      state: { type: 'displaced', winner: second },
    });
    expect(getAttempt(second)).toMatchObject({
      ...common,
      route: { type: 'ordinary', kind: 'speed-up' },
      state: { type: 'mined', cost: receipt.gasUsed * receipt.effectiveGasPrice },
    });

    const next = await waitForLease();
    expect(lease.state).toBe('released');
    const { attempt } = await signPrivate(next, 'r1');
    expect(attempt.nonce).toBe(1);
  });

  it('keeps an account for itself while it monitors, even after the target has passed', async () => {
    const lease = await waitForLease();
    const failure = expect(sendOrdinary(lease, 'batch')).rejects.toThrow(TimeoutError);
    await waitForSends(1);
    const hash = keccak256(await dropLastSend());

    // Passes the target, but not the timeout nor the time to speed it up.
    const { target } = getAttempt(hash)!;
    await cheatCodes.setBlockInterval(0);
    const timestamp = await cheatCodes.lastBlockTimestamp();
    await cheatCodes.mine(Number(target.blockNumber) - (await cheatCodes.blockNumber()));
    expect((await cheatCodes.lastBlockTimestamp()) - timestamp).toBeLessThan(TIMEOUT_MS / 1000);
    await waitForState(hash, 'missed');
    expect(lease.state).toBe('signing');
    await expect(tryLease()).resolves.toBeUndefined();

    await passTime(TIMEOUT_MS / 1000);
    await failure;
    const next = await waitForLease();
    expect(next.address).toEqual(lease.address);
    expect(lease.state).toBe('released');
  });

  it('keeps an account fenced after a timeout, and finds a transaction that lands later', async () => {
    const lease = await waitForLease();
    const failure = expect(sendOrdinary(lease, 'batch')).rejects.toThrow(TimeoutError);
    await waitForSends(1);
    const signed = await dropLastSend();
    await passTime(TIMEOUT_MS / 1000);
    await failure;
    const hash = keccak256(signed);
    expect(getAttempt(hash)).toMatchObject({ state: { type: 'live' } });
    await expect(tryLease()).resolves.toBeUndefined();

    await landPrivately(signed);
    await waitForState(hash, 'mined');
    const { attempt } = await signPrivate(await waitForLease(), 'r1');
    expect(attempt.nonce).toBe(1);
  });

  it('does not send executions as ordinary transactions of the account', async () => {
    const lease = await waitForLease();
    await expect(sendOrdinary(lease, getExecutionWorkKey(Fr.random()))).rejects.toThrow(/Executions/);
    expect(getPublicSends()).toEqual([]);
    expect(pool.attempts.getAttempts()).toEqual([]);
  });

  it('only signs calls to the vault for the mempool of mainnet', async () => {
    await pool.stop();
    pool = makePool({ client: getPublicClient({ l1RpcUrls: [rpc.url], l1ChainId: mainnet.id }) });
    await cheatCodes.rpcCall('anvil_setChainId', [mainnet.id]);
    await pool.start({ ...deployment, l1ChainId: mainnet.id });
    const lease = await waitForLease();
    const sign = (work: UnsentTransaction['work']) =>
      lease.signForMempool({
        ...request,
        role: 'vault',
        work,
        gasLimit: 21_000n,
        maxFeePerGas: 10n ** 11n,
        maxPriorityFeePerGas: 1n,
        target: { blockNumber: 100n },
      });
    const [execution, settlement] = [{ key: getExecutionWorkKey(Fr.random()) }, { key: SETTLEMENT_TASK }];
    for (const work of [[], [execution], [settlement, execution], [{ key: 'settler' }]]) {
      await expect(sign(work)).rejects.toThrow(/mainnet/);
    }
    expect(pool.attempts.getAttempts()).toEqual([]);

    await sign([settlement]);
    expect(pool.attempts.getAttempts()).toMatchObject([{ work: [settlement] }]);
  });

  it('sends nothing to the public endpoint after a restart with a private transaction on its way', async () => {
    const target = { blockNumber: BigInt(await cheatCodes.blockNumber()) + 2n };
    const { attempt, serializedTransaction } = await signPrivate(await waitForLease(), 'r1', { target });
    await restartPool();
    expect(getAttempt(attempt.hash)).toEqual(attempt);
    await expect(tryLease()).resolves.toBeUndefined();
    await cheatCodes.mine();
    await expect(tryLease()).resolves.toBeUndefined();

    await landPrivately(serializedTransaction);
    await waitForState(attempt.hash, 'mined');
    await waitForLease();
    expect(getPublicSends()).toEqual([]);

    await pool.stop();
    for (const file of await readdir(dataDirectory, { recursive: true, withFileTypes: true })) {
      const data = file.isFile() ? await readFile(join(file.parentPath, file.name)) : '';
      expect(data.includes(serializedTransaction.slice(2, 100))).toBe(false);
    }
  });

  it('finds before any lease what was mined while it was down', async () => {
    const sending = sendOrdinary(await waitForLease(), 'batch').catch((err: unknown) => err);
    await waitForSends(1);
    await pool.stop();
    expect(await sending).toBeInstanceOf(TimeoutError);
    await cheatCodes.mine();

    pool = await startPool();
    const [attempt] = pool.attempts.getAttempts();
    expect(attempt).toMatchObject({ hash: keccak256(getPublicSends()[0]), state: { type: 'mined' } });
    const next = await signPrivate(await waitForLease(), 'r1');
    expect(next.attempt.nonce).toBe(1);
  });

  it('resumes an ordinary transaction after a crash, and records its speed-ups with the same purpose', async () => {
    await pool.stop();
    let hasCrashed = false;
    pool = makePool({
      openTxStore: () =>
        openHookedTxStore((state, save) => {
          // Stopping the pool saves the transaction as not mined, which a crash would not do.
          return hasCrashed ? Promise.resolve(state) : save();
        }),
    });
    await pool.start(deployment);
    const sending = sendOrdinary(await waitForLease(), 'batch').catch((err: unknown) => err);
    await waitForSends(1);
    await retryFastUntil(async () => (await tryLease()) === undefined, 'monitoring');
    await waitForState(keccak256(getPublicSends()[0]), 'live');
    hasCrashed = true;
    await restartPool();
    await sending;
    await expect(tryLease()).resolves.toBeUndefined();

    await dropLastSend();
    await passTime(20);
    await waitForSends(2);
    await cheatCodes.mine();
    const hash = keccak256(getPublicSends()[1]);
    await waitForState(hash, 'mined');
    expect(getAttempt(hash)).toMatchObject({
      route: { type: 'ordinary', kind: 'speed-up' },
      role: 'settle',
      work: [{ key: 'batch' }],
    });
    await waitForLease();
  });

  it('saves an ordinary transaction that it is sending when it stops', async () => {
    await pool.stop();
    const saving = promiseWithResolvers<void>();
    const gate = promiseWithResolvers<void>();
    pool = makePool({
      openTxStore: () =>
        openHookedTxStore(async (_state, save) => {
          saving.resolve();
          await gate.promise;
          return await save();
        }),
    });
    await pool.start(deployment);

    const lease = await waitForLease();
    const interrupted = promiseWithResolvers<void>();
    const sending = lease
      .sendOrdinary(purposeOf('batch'), utils => {
        const waitMonitoringStopped = utils.waitMonitoringStopped.bind(utils);
        jest.spyOn(utils, 'waitMonitoringStopped').mockImplementation(async () => {
          await waitMonitoringStopped();
          interrupted.resolve();
        });
        return utils.sendAndMonitorTransaction(request);
      })
      .catch((err: unknown) => err);
    await saving.promise;
    const stopping = pool.stop();
    await interrupted.promise;
    // By the next turn of the event loop, a pool that does not wait for the transaction has begun to close the store.
    await setImmediate();
    gate.resolve();
    await stopping;
    expect(await sending).toBeInstanceOf(TimeoutError);

    const store = await createRelayerL1TxStore({ dataDirectory, dataStoreMapSizeKb: 1024 }, log);
    const states = await store.loadStates(lease.address.toString());
    await store.close();
    expect(states).toMatchObject([
      { txHashes: getPublicSends().map(signed => keccak256(signed)), status: TxUtilsState.NOT_MINED },
    ]);
  });

  it('stops without an answer from the RPC, and later keeps the account for the unsaved transaction', async () => {
    const gate = promiseWithResolvers<void>();
    answerGate = gate.promise;
    const lease = await waitForLease();
    let hasEnded = false;
    const sending = sendOrdinary(lease, 'batch')
      .catch((err: unknown) => err)
      .finally(() => (hasEnded = true));
    await retryFastUntil(() => getPublicSends().length === 1, 'send');
    await pool.stop();
    expect(hasEnded).toBe(false);
    answerGate = undefined;
    gate.resolve();
    expect(await sending).toBeInstanceOf(Error);
    const hash = keccak256(await dropLastSend());
    expect(savedHashes).toEqual(new Set());
    const sends = getPublicSends().length;

    // The same happens after a crash between sending a transaction and saving it.
    pool = await startPool();
    await passTime(20);
    await waitForHeadChecks();
    expect(getPublicSends()).toHaveLength(sends);
    const { deployment: attemptDeployment, nonce, sender, state, target } = getAttempt(hash)!;
    expect(state).toEqual({ type: 'live' });
    expect(pool.attempts.getWorkHold(attemptDeployment, 'batch')).toEqual({ sender, nonce, retired: false });
    await expect(tryLease()).resolves.toBeUndefined();

    await cheatCodes.mine(Number(target.blockNumber) - (await cheatCodes.blockNumber()));
    await waitForState(hash, 'missed');
    const next = await waitForLease();
    expect(next.address).toEqual(sender);
    const { attempt } = await signPrivate(next, 'batch');
    expect(attempt.nonce).toBe(nonce);
  });

  it('does not disturb a lease taken while it settles an earlier timeout', async () => {
    const sending = sendOrdinary(await waitForLease(), 'first').catch((err: unknown) => err);
    await waitForSends(1);
    await dropLastSend();
    await pool.stop();
    await sending;
    await cheatCodes.mine(20);

    const settling = promiseWithResolvers<void>();
    const gate = promiseWithResolvers<void>();
    pool = makePool({
      openTxStore: () =>
        openHookedTxStore(async (state, save) => {
          if (state.status === TxUtilsState.IDLE) {
            settling.resolve();
            await gate.promise;
          }
          return await save();
        }),
    });
    await pool.start(deployment);
    await settling.promise;

    const lease = await waitForLease();
    const { receipt } = await lease.sendOrdinary(purposeOf('second'), async utils => {
      gate.resolve();
      await waitForHeadChecks();
      const sending = utils.sendAndMonitorTransaction(request);
      await waitForSends(2);
      await cheatCodes.mine();
      return await sending;
    });
    expect(getAttempt(receipt.transactionHash)).toMatchObject({ work: [{ key: 'second' }] });
    await waitForLease();
    expect(lease.state).toBe('released');
  });

  it('tells which private transaction displaced an ordinary one', async () => {
    const { attempt, serializedTransaction } = await signPrivate(await waitForLease(), 'r1');
    await cheatCodes.mine();
    const sending = sendOrdinary(await waitForLease(), 'batch').catch((err: unknown) => err);
    await waitForSends(1);
    const ordinaryHash = keccak256(await dropLastSend());
    expect(getAttempt(ordinaryHash)).toMatchObject({ nonce: attempt.nonce });

    await landPrivately(serializedTransaction);
    const error = await sending;
    expect(error).toBeInstanceOf(DisplacedTransactionError);
    expect(error).toMatchObject({ winner: attempt.hash });
    expect(getAttempt(ordinaryHash)).toMatchObject({ state: { type: 'displaced', winner: attempt.hash } });
    await waitForLease();
  });

  it('sends nothing if the journal cannot be written', async () => {
    beforeSave = () => {
      throw new Error('disk full');
    };
    await expect(sendOrdinary(await waitForLease(), 'batch')).rejects.toThrow('disk full');
    await expect(signPrivate(await waitForLease(), 'r1')).rejects.toThrow('disk full');
    expect(getPublicSends()).toEqual([]);
    expect(pool.attempts.getAttempts()).toEqual([]);

    beforeSave = undefined;
    await signPrivate(await waitForLease(), 'r1');
  });

  describe('with a funding account', () => {
    const restartWithFunder = async () => {
      await pool.stop();
      const requested = promiseWithResolvers<EthAddress[]>();
      const funder = {
        threshold: 10n ** 30n,
        sendCount: 0,
        getSenderAddress: () => EthAddress.ZERO,
        getSenderBalance: () => Promise.resolve(0n),
        request: requested.resolve,
      };
      pool = makePool({ funder }, 2);
      await pool.start(deployment);
      return await requested.promise;
    };

    it('asks for a top-up of its accounts with a low balance, also of one with a transaction on its way', async () => {
      const { attempt } = await signPrivate(await waitForLease(), 'r1');
      const requested = await restartWithFunder();
      expect(requested).toHaveLength(2);
      expect(requested).toContainEqual(attempt.sender);
    });

    it('does not ask for one of an account that something else used', async () => {
      const { attempt } = await signPrivate(await waitForLease(), 'r1');
      const { address } = mnemonicToAccount(MNEMONIC, { addressIndex: 0 });
      const other = createExtendedL1Client([anvilUrl], privateKeyToAccount(keys[0]), foundry);
      expect(attempt.sender).toEqual(EthAddress.fromString(address));
      await other.sendTransaction({ ...request, to: EthAddress.random().toString(), nonce: attempt.nonce });
      await cheatCodes.mine();
      const requested = await restartWithFunder();
      expect(requested).toHaveLength(1);
      expect(requested).not.toContainEqual(attempt.sender);
    });
  });

  it('does not attempt work with another account while it can still land', async () => {
    await pool.stop();
    pool = await startPool(2);
    const { attempt } = await signPrivate(await waitForLease(), 'r1');
    const other = await waitForLease();
    expect(other.address).not.toEqual(attempt.sender);
    await expect(signPrivate(other, 'r1')).rejects.toMatchObject({ reason: 'work-held' });
    await signPrivate(await waitForLease(), 'r2');
  });

  it('frees an account whose holder fails before sending', async () => {
    const lease = await waitForLease();
    await expect(lease.sendOrdinary(purposeOf('batch'), () => Promise.reject(new Error('changed')))).rejects.toThrow(
      'changed',
    );
    await waitForLease();
    expect(lease.state).toBe('released');
  });

  it('ends an unused lease with its scope, and keeps the account while it is in use', async () => {
    {
      using _lease = await waitForLease();
      await expect(tryLease()).resolves.toBeUndefined();
    }
    let kept: L1TxUtils | undefined;
    const sending = (await waitForLease()).sendOrdinary(purposeOf('batch'), async utils => {
      kept = utils;
      await cheatCodes.mine();
      await waitForHeadChecks();
      await expect(tryLease()).resolves.toBeUndefined();
    });
    await sending;
    expect(kept).toBeDefined();
    // Without a lease, there is no purpose to record.
    await waitForLease();
    await expect(kept!.sendTransaction(request)).rejects.toThrow(/purpose/);
  });

  it('keeps running while L1 cannot be read, and catches up later', async () => {
    const { attempt, serializedTransaction } = await signPrivate(await waitForLease(), 'r1');
    isRpcDown = true;
    await landPrivately(serializedTransaction);
    const { length } = rpc.requests;
    await retryFastUntil(() => rpc.requests.length > length + 5, 'failed requests');
    expect(getAttempt(attempt.hash)).toMatchObject({ state: { type: 'live' } });

    isRpcDown = false;
    await waitForState(attempt.hash, 'mined');
    await waitForLease();
  });

  describe('between two polls', () => {
    const { signal } = new AbortController();

    const getHead = async () => {
      const { number, hash } = await privateClient.getBlock();
      return { number, hash };
    };

    beforeEach(async () => {
      await pool.stop();
      pool = makePool({
        client: getPublicClient({ l1RpcUrls: [rpc.url], l1ChainId: foundry.id, viemPollingIntervalMS: 3_600_000 }),
      });
      await pool.start(deployment);
      await pool.catchUp(await getHead(), signal);
    });

    it.each(['a private', 'an ordinary'])('frees the account of %s transaction that is done', async kind => {
      const lease = await waitForLease();
      if (kind === 'a private') {
        await signPrivate(lease, 'r1');
        await cheatCodes.mine();
      } else {
        const sending = sendOrdinary(lease, 'batch');
        await waitForSends(1);
        await cheatCodes.mine();
        await sending;
      }
      await expect(tryLease()).resolves.toBeUndefined();
      await pool.catchUp(await getHead(), signal);
      await expect(tryLease()).resolves.toBeDefined();
    });

    it('frees the account also if something else already moved the journal to the block', async () => {
      const sending = sendOrdinary(await waitForLease(), 'batch');
      await waitForSends(1);
      await cheatCodes.mine();
      await sending;
      await pool.syncHead();
      await expect(tryLease()).resolves.toBeUndefined();
      await pool.catchUp(await getHead(), signal);
      await expect(tryLease()).resolves.toBeDefined();
    });

    it('does not read L1 if it is not behind', async () => {
      const head = await getHead();
      isRpcDown = true;
      const { length } = rpc.requests;
      await pool.catchUp(head, signal);
      await pool.catchUp({ number: head.number - 1n, hash: numberToHex(1, { size: 32 }) }, signal);
      expect(rpc.requests).toHaveLength(length);
    });

    it('knows as much as before if L1 cannot be read, and later catches up', async () => {
      const { attempt, serializedTransaction } = await signPrivate(await waitForLease(), 'r1');
      await landPrivately(serializedTransaction);
      isRpcDown = true;
      await pool.catchUp(await getHead(), signal);
      expect(getAttempt(attempt.hash)).toMatchObject({ state: { type: 'live' } });
      isRpcDown = false;
      await pool.catchUp(await getHead(), signal);
      expect(getAttempt(attempt.hash)).toMatchObject({ state: { type: 'mined' } });
    });

    it('stops waiting when it is told to', async () => {
      await cheatCodes.mine();
      const controller = new AbortController();
      const caughtUp = pool.catchUp(await getHead(), controller.signal);
      controller.abort(new Error('too late'));
      await expect(caughtUp).rejects.toThrow('too late');
    });
  });

  it('leases nothing while its RPC lags, and does again at the head that it had seen', async () => {
    await pool.stop();
    const client = getPublicClient({ l1RpcUrls: [rpc.url], l1ChainId: foundry.id, viemPollingIntervalMS: 50 });
    const getBlock = client.getBlock.bind(client);
    const head = BigInt(await cheatCodes.blockNumber());
    let isLagging = false;
    jest
      .spyOn(client, 'getBlock')
      .mockImplementation(args =>
        getBlock(isLagging && args?.blockTag === 'latest' ? { blockNumber: head - 1n } : args),
      );
    pool = makePool({ client });
    await pool.start(deployment);
    isLagging = true;
    await waitForHeadChecks();
    await expect(tryLease()).resolves.toBeUndefined();

    isLagging = false;
    await waitForLease();
  });

  it('does not start if the journal cannot be loaded or L1 cannot be read, and can start later', async () => {
    await pool.stop();
    await expect(tryLease()).resolves.toBeUndefined();
    expect(() => pool.attempts).toThrow(/not ready/);

    let isUnreadable = true;
    pool = makePool({
      attemptStore: {
        ...hookSaves(attemptStore),
        loadAttempts: () => (isUnreadable ? Promise.reject(new Error('unreadable')) : attemptStore.loadAttempts()),
      },
    });
    await expect(pool.start(deployment)).rejects.toThrow('unreadable');
    await expect(tryLease()).resolves.toBeUndefined();
    await pool.stop();

    isUnreadable = false;
    isRpcDown = true;
    await expect(pool.start(deployment)).rejects.toThrow();
    await pool.stop();

    isRpcDown = false;
    await pool.start(deployment);
    await waitForLease();
  });

  it('closes everything if it is stopped while it resumes monitoring', async () => {
    await pool.stop();
    const loading = promiseWithResolvers<void>();
    const gate = promiseWithResolvers<void>();
    pool = makePool({
      openTxStore: async () => {
        const store = await openHookedTxStore((_state, save) => save());
        const loadStates = store.loadStates.bind(store);
        store.loadStates = async account => {
          loading.resolve();
          await gate.promise;
          return await loadStates(account);
        };
        return store;
      },
    });
    const starting = pool.start(deployment);
    await loading.promise;
    const stopping = pool.stop();
    gate.resolve();
    await Promise.all([starting, stopping]);
    await expect(tryLease()).resolves.toBeUndefined();

    const { length } = rpc.requests;
    await sleep(300);
    expect(rpc.requests).toHaveLength(length);
    await restartPool();
    await waitForLease();
  });

  it('closes everything if it is stopped while it starts', async () => {
    await pool.stop();
    pool = makePool();
    const starting = pool.start(deployment);
    await pool.stop();
    await starting;
    await expect(tryLease()).resolves.toBeUndefined();
    await restartPool();
    await waitForLease();
  });

  it('uses the same execution bid as the SDK and the unmodified RPC tip for settlement', async () => {
    await pool.stop();
    const client = getPublicClient({ l1RpcUrls: [rpc.url], l1ChainId: foundry.id });
    client.estimateMaxPriorityFeePerGas = () => Promise.resolve(2n);
    client.getFeeHistory = ({ blockCount, rewardPercentiles }) =>
      Promise.resolve({
        oldestBlock: 1n,
        baseFeePerGas: times(blockCount + 1, () => 1_000_000_000n),
        gasUsedRatio: times(blockCount, () => 0.5),
        reward: times(blockCount, () => [rewardPercentiles?.[0] === 50 ? 4_000_000n : 2_500_000n]),
      });
    const priorityFee = { percentile: 50, blockCount: 4 };
    pool = makePool({
      client,
      priorityFee,
      config: { ethereumSlotDuration: SLOT_DURATION, priorityFeeBumpPercentage: 50 },
    });
    await pool.start(deployment);
    const market = await pool.getFeeMarket();
    const sdk = await estimateRelayPriorityFees(client, priorityFee);
    expect(market.executionPriorityFee).toEqual(sdk.execution);
    expect(market.settlementPriorityFee).toEqual(sdk.settlement);
    expect(market).toMatchObject({ executionPriorityFee: 4_000_000n, settlementPriorityFee: 2n });
  });
});
