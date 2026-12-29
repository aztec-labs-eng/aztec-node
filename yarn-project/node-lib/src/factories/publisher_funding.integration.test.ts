import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import { deployMulticall3 } from '@aztec-labs/ethereum/contracts';
import { type L1TxUtilsConfig, createL1TxUtils } from '@aztec-labs/ethereum/l1-tx-utils';
import { PublisherFunder } from '@aztec-labs/ethereum/publisher-funder';
import { PublisherManager } from '@aztec-labs/ethereum/publisher-manager';
import {
  type Anvil,
  EthCheatCodes,
  type RecordingRpcServer,
  RpcErrorAnswer,
  describeWithAnvil,
  startAnvil,
  startRecordingRpcServer,
} from '@aztec-labs/ethereum/test';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { DateProvider } from '@aztec-labs/foundation/timer';
import type { AztecAsyncKVStore } from '@aztec-labs/kv-store';
import { openTmpStore } from '@aztec-labs/kv-store/lmdb-v2';
import { type Hex, parseEther, parseTransaction } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { L1TxStore } from '../stores/l1_tx_store.js';

/** The first account of anvil's default mnemonic. */
const FUNDED_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const THRESHOLD = parseEther('0.1');
const AMOUNT = parseEther('0.5');
const TIMEOUT_S = 60;

describeWithAnvil('publisher funding on anvil', () => {
  const log = createLogger('node-lib:test:publisher-funding');
  const funderAccount = privateKeyToAccount(FUNDED_KEY);

  let anvil: Anvil;
  let rpc: RecordingRpcServer;
  let answer: ((method: string, forward: () => Promise<unknown>) => unknown) | undefined;
  let client: ExtendedViemWalletClient;
  let cheatCodes: EthCheatCodes;
  let stores: AztecAsyncKVStore[];
  let nodes: TestNode[];
  let firstNonce: number;

  beforeEach(async () => {
    const started = await startAnvil({ port: 0 });
    anvil = started.anvil;
    answer = undefined;
    rpc = await startRecordingRpcServer({
      forwardTo: started.rpcUrl,
      answer: (method, forward) => (answer ? answer(method, forward) : forward()),
    });
    client = createExtendedL1Client([started.rpcUrl], funderAccount, foundry);
    cheatCodes = new EthCheatCodes([started.rpcUrl], new DateProvider());
    await deployMulticall3(client, log);
    await cheatCodes.setAutomine(false);
    firstNonce = await client.getTransactionCount(funderAccount);
    nodes = [];
    stores = [];
  });

  afterEach(async () => {
    await Promise.all(nodes.map(node => node.stop()));
    await Promise.all(stores.map(store => store.close()));
    await rpc.close();
    await anvil.stop();
  });

  const openStore = async () => {
    const store = await openTmpStore('publisher-funding-test', true, 10_000);
    stores.push(store);
    return store;
  };

  /** Starts a node with a role for each list of publishers. */
  const startNode = async (roles: Hex[][], store: AztecAsyncKVStore, config: L1TxUtilsConfig = {}) => {
    const makeUtils = (key: Hex) =>
      createL1TxUtils(
        createExtendedL1Client([rpc.url], privateKeyToAccount(key), foundry),
        { dateProvider: new DateProvider(), store: new L1TxStore(store) },
        { checkIntervalMs: 50, ...config },
      );
    const funder = new TestPublisherFunder(makeUtils(FUNDED_KEY), { threshold: THRESHOLD, amount: AMOUNT });
    const node = new TestNode(
      funder,
      roles.map(publishers => new TestPublisherManager(publishers.map(makeUtils), {}, { funder })),
    );
    nodes.push(node);
    await node.start();
    return node;
  };

  /** Returns the nonces of the transactions of the funding account, in the order in which the L1 node got them. */
  const getSentNonces = () =>
    rpc.requests
      .filter(({ method }) => method === 'eth_sendRawTransaction')
      .map(({ params }) => parseTransaction(params[0] as Hex).nonce! - firstNonce);

  const getBalance = (key: Hex) => client.getBalance({ address: privateKeyToAccount(key).address });

  const getPendingCount = async () =>
    (await client.getTransactionCount({ address: funderAccount.address, blockTag: 'pending' })) - firstNonce;

  const waitForPending = (count: number) =>
    retryFastUntil(async () => (await getPendingCount()) === count, `${count} transactions sent`, TIMEOUT_S);

  const mineUntilFunded = (node: TestNode, publishers: Hex[]) =>
    retryFastUntil(
      async () => {
        await cheatCodes.evmMine();
        await node.checkBalances();
        const balances = await Promise.all(publishers.map(getBalance));
        return balances.every(balance => balance >= THRESHOLD);
      },
      'every account has a top-up',
      TIMEOUT_S,
    );

  /** Gives the node several chances to send something more, and mines whatever it sends. */
  const settle = async (node: TestNode) => {
    for (let i = 0; i < 3; i++) {
      await node.checkBalances();
      await node.funder.waitUntilIdle(() => cheatCodes.evmMine());
    }
  };

  it('gives each account one top-up, and each transaction its nonce, when two roles need them at once', async () => {
    const [first, second, shared] = [generatePrivateKey(), generatePrivateKey(), generatePrivateKey()];
    const node = await startNode(
      [
        [first, shared],
        [second, shared],
      ],
      await openStore(),
    );
    await mineUntilFunded(node, [first, second, shared]);
    await settle(node);
    await expect(Promise.all([first, second, shared].map(getBalance))).resolves.toEqual([AMOUNT, AMOUNT, AMOUNT]);
    const nonces = getSentNonces();
    expect(nonces).toEqual(nonces.map((_, i) => i));
  });

  it('goes on for the other roles when one stops', async () => {
    const [first, second] = [generatePrivateKey(), generatePrivateKey()];
    await cheatCodes.setBalance(privateKeyToAccount(second).address, THRESHOLD);
    const node = await startNode([[first], [second]], await openStore());
    await mineUntilFunded(node, [first]);
    await node.managers[0].stop();
    await cheatCodes.setBalance(privateKeyToAccount(second).address, THRESHOLD - 1n);
    await mineUntilFunded(node, [second]);
    await expect(getBalance(second)).resolves.toBe(THRESHOLD - 1n + AMOUNT);
  });

  describe('with a top-up that is pending when the node restarts', () => {
    let publisher: Hex;
    let store: AztecAsyncKVStore;

    beforeEach(async () => {
      publisher = generatePrivateKey();
      store = await openStore();
      const node = await startNode([[publisher]], store);
      await waitForPending(1);
      await node.stop();
      expect(await getBalance(publisher)).toBe(0n);
    });

    it('only sends another one that replaces it', async () => {
      const node = await startNode([[publisher]], store);
      await mineUntilFunded(node, [publisher]);
      await settle(node);
      await expect(getBalance(publisher)).resolves.toBe(AMOUNT);
      expect(new Set(getSentNonces())).toEqual(new Set([0]));
    });

    it('sends none until it is mined if the node ended before it could save it', async () => {
      const node = await startNode([[publisher]], await openStore());
      await node.checkBalances();
      await node.funder.waitUntilIdle();
      expect(getSentNonces()).toEqual([0]);
      await cheatCodes.evmMine();
      await settle(node);
      await expect(getBalance(publisher)).resolves.toBe(AMOUNT);
      expect(getSentNonces()).toEqual([0]);
    });
  });

  it('waits for a pending top-up when the node starts again after it was killed', async () => {
    const publisher = generatePrivateKey();
    const store = await openStore();
    await startNode([[publisher]], store);
    await waitForPending(1);
    // Saved after it is sent.
    await retryFastUntil(
      async () => (await new L1TxStore(store).loadStates(funderAccount.address.toLowerCase())).length === 1,
    );

    // The first one is not stopped, so the store has what a killed process leaves.
    const node = await startNode([[publisher]], store);
    await node.checkBalances();
    await node.funder.waitUntilIdle();
    expect(getSentNonces()).toEqual([0]);
    await cheatCodes.evmMine();
    await settle(node);
    await expect(getBalance(publisher)).resolves.toBe(AMOUNT);
    expect(getSentNonces()).toEqual([0]);
  });

  it('waits for the cancellation of a top-up that timed out', async () => {
    const publisher = generatePrivateKey();
    const config = { txTimeoutMs: 60_000, stallTimeMs: 600_000 };
    const node = await startNode([[publisher]], await openStore(), config);
    await waitForPending(1);
    const { timestamp } = await client.getBlock();
    await cheatCodes.setNextBlockTimestamp(Number(timestamp) + 120);
    await cheatCodes.mineEmptyBlock();
    await retryFastUntil(() => getSentNonces().length === 2, 'the cancellation is sent', TIMEOUT_S);
    await node.checkBalances();
    await node.funder.waitUntilIdle();
    expect(getSentNonces()).toEqual([0, 0]);

    await cheatCodes.evmMine();
    await expect(getBalance(publisher)).resolves.toBe(0n);
    await mineUntilFunded(node, [publisher]);
    await settle(node);
    await expect(getBalance(publisher)).resolves.toBe(AMOUNT);
    expect(getSentNonces()).toEqual([0, 0, 1]);
  });

  it('does not repeat a top-up if the L1 node is behind the block that has it', async () => {
    const publisher = generatePrivateKey();
    const oldBlock = await client.request({ method: 'eth_getBlockByNumber', params: ['latest', false] });
    const node = await startNode([[publisher]], await openStore());
    await mineUntilFunded(node, [publisher]);
    answer = (method, forward) => (method === 'eth_getBlockByNumber' ? oldBlock : forward());
    node.funder.request([EthAddress.fromString(privateKeyToAccount(publisher).address)]);
    await node.funder.waitUntilIdle();
    answer = undefined;
    await settle(node);
    await expect(getBalance(publisher)).resolves.toBe(AMOUNT);
  });

  it('follows a top-up that reached L1 although the L1 node did not answer', async () => {
    const publisher = generatePrivateKey();
    answer = async (method, forward) => {
      const result = await forward();
      if (method === 'eth_sendRawTransaction') {
        throw new RpcErrorAnswer(-32005, 'request rate limit exceeded');
      }
      return result;
    };
    const node = await startNode([[publisher]], await openStore());
    await waitForPending(1);
    await mineUntilFunded(node, [publisher]);
    await settle(node);
    await expect(getBalance(publisher)).resolves.toBe(AMOUNT);
  });

  it('tops up later what it could not when L1 failed, and then when the funding account was empty', async () => {
    const publisher = generatePrivateKey();
    let failedSends = 0;
    answer = (method, forward) => {
      if (method === 'eth_sendRawTransaction') {
        failedSends++;
        throw new RpcErrorAnswer(-32000, 'internal error');
      }
      return forward();
    };
    const node = await startNode([[publisher]], await openStore());
    await retryFastUntil(() => failedSends > 0, 'the first try', TIMEOUT_S);
    await node.funder.waitUntilIdle();
    expect(await getPendingCount()).toBe(0);

    answer = undefined;
    // Without the gas for it.
    await cheatCodes.setBalance(funderAccount.address, AMOUNT);
    await settle(node);
    await expect(getBalance(publisher)).resolves.toBe(0n);

    await cheatCodes.setBalance(funderAccount.address, 2n * AMOUNT);
    await mineUntilFunded(node, [publisher]);
    await settle(node);
    await expect(getBalance(publisher)).resolves.toBe(AMOUNT);
    const funderBalance = await client.getBalance(funderAccount);
    expect(funderBalance).toBeLessThan(AMOUNT);
    expect(funderBalance).toBeGreaterThan(0n);
  });
});

/** Lets a test wait for the top-ups that it asked for. */
class TestPublisherFunder extends PublisherFunder {
  public async waitUntilIdle(whileWaiting?: () => Promise<unknown>): Promise<void> {
    if (whileWaiting) {
      await retryFastUntil(
        async () => {
          await whileWaiting();
          return this.funding === undefined;
        },
        'the funder is idle',
        TIMEOUT_S,
      );
    }
    await this.funding;
  }
}

/** Lets a test check the balances whenever it needs. */
class TestPublisherManager extends PublisherManager {
  public override checkBalances(): Promise<void> {
    return super.checkBalances();
  }
}

/** The roles of a node, with the funder that they share. */
class TestNode {
  private stopped = false;

  constructor(
    public readonly funder: TestPublisherFunder,
    public readonly managers: TestPublisherManager[],
  ) {}

  public async start(): Promise<void> {
    await this.funder.start();
    await Promise.all(this.managers.map(manager => manager.start()));
  }

  public async stop(): Promise<void> {
    if (!this.stopped) {
      this.stopped = true;
      await Promise.all(this.managers.map(manager => manager.stop()));
      await this.funder.stop();
    }
  }

  public async checkBalances(): Promise<void> {
    await Promise.all(this.managers.map(manager => manager.checkBalances()));
  }
}
