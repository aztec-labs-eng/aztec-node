import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { sum, times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { createLogger } from '@aztec-labs/foundation/log';
import { sleep } from '@aztec-labs/foundation/sleep';
import { Timer } from '@aztec-labs/foundation/timer';
import { KeyStore } from '@aztec-labs/key-store';
import { openTmpStore } from '@aztec-labs/kv-store/lmdb-v2';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { type BlockData, BlockHash, type L2TipsProvider } from '@aztec-labs/stdlib/block';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/server';
import { deriveKeys } from '@aztec-labs/stdlib/keys';
import { MessagingSecret, OnchainDeliveryMode, type PrivateLogsQuery, SiloedTag } from '@aztec-labs/stdlib/logs';
import { makeBlockHeader, makeL2Tips, randomPrivateLogResult } from '@aztec-labs/stdlib/testing';
import { mkdir, writeFile } from 'fs/promises';
import { mock } from 'jest-mock-extended';
import path from 'path';

import { withRecording } from '../node/benchmarked_node.js';
import { createPxeCaches } from '../pxe_caches.js';
import { AddressStore } from '../storage/address_store/address_store.js';
import { FactStore } from '../storage/fact_store/fact_store.js';
import { MessagingSecretSourcesStore } from '../storage/tagging_store/messaging_secret_sources_store.js';
import { RecipientTaggingStore } from '../storage/tagging_store/recipient_tagging_store.js';
import { extractTags } from '../tagging/testing/tag_query_test_utils.js';
import { findAccountsWithNewLogs } from './find_accounts_with_new_logs.js';

/**
 * Benchmark for the multi-account scan of a PXE that holds many accounts, with implicit account senders off.
 *
 * Each scenario scans one contract for N accounts at steady state, with one account holding one new constrained log,
 * either for both delivery modes or for constrained deliveries only. It reports the tags queried, the node round trips, and the wall-clock time of the scan. The behaviour of the scan is
 * pinned by the unit tests; this only reports costs.
 *
 * Manual run:
 * ```bash
 * RUN_ACCOUNT_SCAN_BENCH=1 JEST_MAX_WORKERS=1 BENCH_OUTPUT=/tmp/account-scan-bench.json \
 *   yarn workspace @aztec-labs/pxe test src/logs/find_accounts_with_new_logs.bench.test.ts
 * ```
 */

const logger = createLogger('pxe:logs:bench');

const CHANGE_SET_ID = 'bench';
const FINALIZED_BLOCK = BlockNumber(30);
const SINCE = { number: BlockNumber(40), hash: BlockHash.random().toString() };
const ANCHOR_BLOCK_HEADER = makeBlockHeader(1, { blockNumber: BlockNumber(41) });

// Models per-call node RPC latency, so the scan's wall-clock time reflects its round trips.
const MODELED_NODE_RPC_LATENCY_MS = 5;

const SCENARIOS: { label: string; accountCount: number; deliveryModes: OnchainDeliveryMode[] }[] = [
  ...[1_000, 10_000].map(accountCount => ({
    label: `constrained-only/accounts=${accountCount}`,
    accountCount,
    deliveryModes: [OnchainDeliveryMode.CONSTRAINED],
  })),
  {
    label: 'both-modes/accounts=1000',
    accountCount: 1_000,
    deliveryModes: [OnchainDeliveryMode.UNCONSTRAINED, OnchainDeliveryMode.CONSTRAINED],
  },
];

const describeBench = process.env.RUN_ACCOUNT_SCAN_BENCH ? describe : describe.skip;

describeBench('findAccountsWithNewLogs bench', () => {
  async function runScenario({ label, accountCount, deliveryModes }: (typeof SCENARIOS)[number]) {
    const keyStore = new KeyStore(await openTmpStore('bench'));
    const addressStore = new AddressStore(await openTmpStore('bench'));
    const recipientTaggingStore = new RecipientTaggingStore(await openTmpStore('bench'));
    recipientTaggingStore.beginChangeSet(CHANGE_SET_ID);
    const factStore = new FactStore(await openTmpStore('bench'));
    factStore.beginChangeSet(CHANGE_SET_ID);

    const accounts = await Promise.all(
      times(accountCount, async () => {
        const completeAddress = await keyStore.addAccount(await deriveKeys(Fr.random()), Fr.random());
        await addressStore.addCompleteAddress(completeAddress);
        return completeAddress.address;
      }),
    );
    const contract = await AztecAddress.random();

    const hitTag = await SiloedTag.compute({
      extendedSecret: await MessagingSecret.computeFromRecipientTsk(
        await keyStore.getMasterTaggingSecretKey(accounts[0]),
        contract,
        accounts[0],
        OnchainDeliveryMode.CONSTRAINED,
      ),
      index: 0,
    });

    const aztecNode = mock<AztecNode>();
    aztecNode.getBlockData.mockResolvedValue(mock<BlockData>({ blockHash: BlockHash.fromString(SINCE.hash) }));
    aztecNode.getPrivateLogsByTags.mockImplementation(async (query: PrivateLogsQuery) => {
      await sleep(MODELED_NODE_RPC_LATENCY_MS);
      return extractTags(query).map(tag =>
        tag.equals(hitTag) ? [randomPrivateLogResult({ blockNumber: SINCE.number + 1, includeEffects: true })] : [],
      );
    });
    const l2TipsStore = mock<L2TipsProvider>();
    l2TipsStore.getL2Tips.mockResolvedValue(makeL2Tips(FINALIZED_BLOCK));

    const benchmarkedNode = withRecording(aztecNode);
    const recording = benchmarkedNode.startRecording();
    const timer = new Timer();

    const result = await findAccountsWithNewLogs(
      {
        aztecNode: benchmarkedNode,
        l2TipsStore,
        keyStore,
        addressStore,
        recipientTaggingStore,
        messagingSecretSourcesStore: new MessagingSecretSourcesStore(await openTmpStore('bench')),
        factStore,
        caches: createPxeCaches(),
        implicitAccountSenders: false,
      },
      {
        contracts: [contract],
        deliveryModes,
        accounts,
        since: SINCE,
        anchorBlockHeader: ANCHOR_BLOCK_HEADER,
        changeSetId: CHANGE_SET_ID,
      },
    );

    const scanMs = timer.ms();
    expect(result.accounts).toEqual([accounts[0]]);
    expect(result.complete).toBe(true);

    const tagQueries = sum(aztecNode.getPrivateLogsByTags.mock.calls.map(([query]) => extractTags(query).length));
    return { label, tagQueries, rpcRoundTrips: recording.stats().roundTrips.roundTrips, scanMs };
  }

  it('reports tag-queries, round-trips, and wall-clock time per scan', async () => {
    const rows = [];
    for (const scenario of SCENARIOS) {
      const row = await runScenario(scenario);
      rows.push(row);
      logger.info(
        `${row.label.padEnd(30)} tag-queries=${String(row.tagQueries).padStart(9)} ` +
          `round-trips=${String(row.rpcRoundTrips).padStart(5)} scan=${row.scanMs.toFixed(0).padStart(7)}ms`,
      );
    }

    if (process.env.BENCH_OUTPUT) {
      const results = rows.flatMap(row => [
        { name: `AccountScan/${row.label}/tag-queries`, value: row.tagQueries, unit: 'tag-queries' },
        {
          name: `AccountScan/${row.label}/rpc-round-trips`,
          value: row.rpcRoundTrips,
          unit: 'round_trips',
        },
        { name: `AccountScan/${row.label}/scan-time`, value: Math.round(row.scanMs), unit: 'ms' },
      ]);
      await mkdir(path.dirname(process.env.BENCH_OUTPUT), { recursive: true });
      await writeFile(process.env.BENCH_OUTPUT, JSON.stringify(results, null, 2));
    }
  }, 3_600_000);
});
