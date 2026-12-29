import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type JsonRpcTestContext, createJsonRpcTestSetup } from '@aztec-labs/foundation/json-rpc/test';

import { AztecAddress } from '../aztec-address/index.js';
import {
  type CollectPendingResult,
  type PendingCollection,
  type RelayerApi,
  RelayerApiSchema,
  type RelayerStatus,
} from './relayer.js';

describe('RelayerApiSchema', () => {
  const accounts = { publishers: [EthAddress.random(), EthAddress.random()], payee: EthAddress.random() };

  let status: RelayerStatus;
  let collection: PendingCollection;
  let result: CollectPendingResult;
  let context: JsonRpcTestContext<RelayerApi>;

  beforeEach(async () => {
    const handler: RelayerApi = {
      getStatus: () => Promise.resolve(status),
      getPendingCollection: () => Promise.resolve(collection),
      collectPending: () => Promise.resolve(result),
    };
    context = await createJsonRpcTestSetup<RelayerApi>(handler, RelayerApiSchema);
  });

  afterEach(() => {
    context.httpServer.close();
  });

  it('returns the status of a relayer that has not verified its deployment', async () => {
    status = { ...accounts, state: 'retrying', lastError: { message: 'L1 is down', timestamp: 1_800_000_000_000 } };
    await expect(context.client.getStatus()).resolves.toEqual(status);
  });

  it('returns the status of a running relayer', async () => {
    const deployment = {
      l1ChainId: 1,
      rollupVersion: 2,
      ledger: await AztecAddress.random(),
      vault: EthAddress.random(),
    };
    status = { ...accounts, state: 'running', deployment };
    await expect(context.client.getStatus()).resolves.toEqual(status);

    status = { ...status, vault: { address: deployment.vault, source: 'default' } };
    await expect(context.client.getStatus()).resolves.toEqual(status);
  });

  it('returns exact amounts of what can be collected, and how the last collection went', async () => {
    // Above what a number can have.
    const amount = 123_456_789_012_345_678_901n;
    collection = {
      completion: 'pending',
      isComplete: true,
      problems: [],
      l1Block: { number: 20_000_000n, hash: `0x${'ab'.repeat(32)}`, readAt: 1_800_000_000_000 },
      collectible: {
        balances: { count: 1, amount: 1n },
        settlements: { count: 2, amount },
        amount: amount + 1n,
        value: 0n,
        gasCost: 10n ** 16n,
      },
      waiting: [{ reason: 'not-proven', count: 3, amount: 0n, estimate: amount, unknownCount: 1 }],
      beneficiaries: [{ address: EthAddress.random(), balance: 1n, settlements: amount }],
      run: {
        state: 'incomplete',
        startedAt: 1_800_000_000_000,
        endedAt: 1_800_000_000_001,
        requests: { found: 2, left: 1 },
        transactions: [{ hash: `0x${'cd'.repeat(32)}`, action: 'settle', state: 'included', isFinal: false }],
        blockers: ['Gas costs too much'],
      },
    };
    await expect(context.client.getPendingCollection()).resolves.toEqual(collection);
  });

  it('leaves out the amounts that are not known', async () => {
    collection = { completion: 'unknown', isComplete: false, problems: ['L1 is down'] };
    await expect(context.client.getPendingCollection()).resolves.toEqual(collection);
  });

  it.each(['accepted', 'already-running', 'nothing-to-collect'] as const)(
    'answers %s to a collection',
    async status => {
      result = { status };
      await expect(context.client.collectPending()).resolves.toEqual(result);
    },
  );
});
