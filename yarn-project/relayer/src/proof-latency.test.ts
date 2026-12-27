import { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { sha256ToField } from '@aztec-labs/foundation/crypto/sha256';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { type MessageReference, type RelayDeployment, RelayFlag } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { InMemoryMetrics } from '@aztec-labs/telemetry-client/test';
import {
  type Hex,
  createPublicClient,
  custom,
  encodeEventTopics,
  hexToBigInt,
  numberToHex,
  parseAbi,
  zeroHash,
} from 'viem';

import { ProofLatencyMetrics } from './metrics.js';
import { ProofLatency } from './proof-latency.js';
import { TestL2Chain } from './test/l2_chain.js';
import { makeExecutionPayload } from './test/requests.js';

const PROOF_ABI = parseAbi(['event L2ProofVerified(uint256 indexed checkpointNumber, address indexed proverId)']);
const EXECUTION: Hex = `0x${'ab'.repeat(32)}`;

describe('ProofLatency', () => {
  const deployment: RelayDeployment = {
    l1ChainId: 31337,
    rollupVersion: 7,
    ledger: AztecAddress.fromNumberUnsafe(3),
    vault: EthAddress.random(),
  };
  const rollup = EthAddress.random();

  /** The proofs on L1, and the execution. */
  let proofs: { checkpoint: number; l1Block: number }[];
  let executionL1Block: number;
  let isStuck: boolean;
  let requests: string[];
  let chain: TestL2Chain;
  let metrics: InMemoryMetrics;
  let latency: ProofLatency;

  beforeEach(() => {
    proofs = [];
    executionL1Block = 100;
    requests = [];
    isStuck = false;
    chain = new TestL2Chain({ getRoots: () => Promise.resolve([]) });
    metrics = new InMemoryMetrics();
    const request = ({ method, params }: { method: string; params: [{ fromBlock: Hex; toBlock: Hex }] }) => {
      requests.push(method);
      if (isStuck) {
        return new Promise(() => {});
      }
      return Promise.resolve(method === 'eth_getLogs' ? getLogs(params[0]) : receipt());
    };
    latency = new ProofLatency({
      l1Client: createPublicClient({ transport: custom({ request }, { retryCount: 0 }) }),
      rollup,
      blockSource: chain,
      metrics: new ProofLatencyMetrics(metrics),
      log: createLogger('relayer:test:proof-latency'),
    });
  });

  afterEach(async () => {
    await metrics.stop();
  });

  const position = (l1Block: number) => ({
    blockNumber: numberToHex(l1Block),
    blockHash: zeroHash,
    transactionHash: EXECUTION,
    transactionIndex: '0x1',
  });
  const receipt = () => ({ ...position(executionL1Block), logs: [], status: '0x1', type: '0x2' });
  const getLogs = ({ fromBlock, toBlock }: { fromBlock: Hex; toBlock: Hex }) =>
    proofs
      .filter(({ l1Block }) => hexToBigInt(fromBlock) <= l1Block && l1Block <= hexToBigInt(toBlock))
      .map(({ checkpoint, l1Block }) => ({
        ...position(l1Block),
        address: rollup.toString(),
        logIndex: '0x0',
        removed: false,
        data: '0x',
        topics: encodeEventTopics({
          abi: PROOF_ABI,
          eventName: 'L2ProofVerified',
          args: { checkpointNumber: BigInt(checkpoint), proverId: EthAddress.random().toString() },
        }),
      }));

  const addRequest = (messages: MessageReference[], ownMessages: Fr[] = [], flags: number = RelayFlag.WITNESSES) =>
    chain.addRequest(deployment, { ...makeExecutionPayload(), flags, messages }, {}, ownMessages);

  const getSums = async () => {
    const { 'aztec.relayer.proof.wait': wait, 'aztec.relayer.execution.proof_delay': delay } = await metrics.collect();
    return [wait, delay].map(points => points?.map(({ value }) => (value as { sum: number }).sum));
  };

  const randomMessage = () => sha256ToField([Fr.random()]);

  it('measures from the checkpoint to the first proof that covers it, and from there to the execution', async () => {
    const hash = randomMessage();
    chain.addTx([]);
    const candidate = addRequest([{ hash }], [hash]);
    proofs = [
      { checkpoint: 1, l1Block: 60 },
      { checkpoint: 3, l1Block: 90 },
      { checkpoint: 4, l1Block: 95 },
    ];
    await latency.measure(candidate, EXECUTION);
    const l1Block = (await chain.getCheckpointData({ number: CheckpointNumber(2) }))!.l1.blockNumber;
    expect(await getSums()).toEqual([[90 - Number(l1Block)], [10]]);
  });

  it('says 0 for an execution in the same block as the proof', async () => {
    const hash = randomMessage();
    const { txHash } = chain.addTx([hash]).data;
    const candidate = addRequest([{ hash, txHash }]);
    executionL1Block = 90;
    proofs = [{ checkpoint: 1, l1Block: 90 }];
    await latency.measure(candidate, EXECUTION);
    expect((await getSums())[1]).toEqual([0]);
  });

  it('waits for the proof of the request itself if it asked for that', async () => {
    const hash = randomMessage();
    const { txHash } = chain.addTx([hash]).data;
    const candidate = addRequest([{ hash, txHash }], [], RelayFlag.WITNESSES | RelayFlag.REQUIRE_PROVEN);
    proofs = [
      { checkpoint: 1, l1Block: 50 },
      { checkpoint: 2, l1Block: 99 },
    ];
    await latency.measure(candidate, EXECUTION);
    expect((await getSums())[1]).toEqual([1]);
  });

  it('does not read L1 for a request that did not need a proof', async () => {
    await latency.measure(addRequest([], [], 0), EXECUTION);
    expect(requests).toEqual([]);
    expect(await getSums()).toEqual([undefined, undefined]);
  });

  it('measures in the background, and does not wait for a slow RPC to stop', async () => {
    const hash = randomMessage();
    const candidate = addRequest([{ hash }], [hash]);
    proofs = [{ checkpoint: 1, l1Block: 90 }];
    latency.start();
    latency.add(candidate, EXECUTION);
    latency.add(candidate, EXECUTION);
    await retryFastUntil(async () => (await getSums())[1]?.[0] === 20, 'both');

    isStuck = true;
    latency.add(candidate, EXECUTION);
    latency.add(candidate, EXECUTION);
    await retryFastUntil(() => requests.length === 5, 'request');
    await latency.stop();
    latency.add(candidate, EXECUTION);
    expect(requests).toHaveLength(5);
    expect((await getSums())[1]).toEqual([20]);
  });

  it('records nothing if it cannot tell', async () => {
    const hash = randomMessage();
    const candidate = addRequest([{ hash }], [hash]);
    await latency.measure(candidate, EXECUTION);
    chain.reincludeTx(candidate.request.txHash);
    await latency.measure(candidate, EXECUTION);
    expect(await getSums()).toEqual([undefined, undefined]);
  });
});
