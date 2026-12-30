import { BlockNumber, EpochNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash } from '@aztec-labs/stdlib/block';
import {
  computeEpochOutHash,
  computeL2ToL1MembershipWitnessFromMessagesInEpoch,
  getL2ToL1MessageLeafId,
} from '@aztec-labs/stdlib/messaging';
import {
  DroppedTxReceipt,
  MinedTxReceipt,
  type MinedTxStatus,
  PendingTxReceipt,
  TxEffect,
  TxExecutionResult,
  TxHash,
  type TxReceipt,
  TxStatus,
} from '@aztec-labs/stdlib/tx';
import {
  type Hex,
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  numberToHex,
  parseAbi,
} from 'viem';

import { RELAY_VAULT_ABI } from '../abi.js';
import { computeWithdrawalId } from '../commitments.js';
import { computeWithdrawalMessage } from '../withdrawal.js';
import { type RelayWithdrawalRecord, buildFinalizationCall } from '../withdrawal_record.js';
import { toOutboxWitness } from '../witness.js';
import {
  type WithdrawalNode,
  type WithdrawalStatus,
  describeWithdrawalStatus,
  getWithdrawalStatus,
} from './withdrawal_status.js';

const ABI = [
  ...RELAY_VAULT_ABI,
  ...parseAbi([
    'function getRootData(uint256 epoch, uint256 numCheckpointsInEpoch) view returns (bytes32)',
    'function hasMessageBeenConsumedAtEpoch(uint256 epoch, uint256 leafId) view returns (bool)',
    'function getProvenCheckpointNumber() view returns (uint256)',
  ]),
];

/** A request of the client. Only what the test reads of each method is typed. */
type RpcRequest =
  | { method: 'eth_chainId'; params?: undefined }
  | { method: 'eth_getBlockByHash' | 'eth_getBlockByNumber'; params: [Hex | 'latest'] }
  | { method: 'eth_call'; params: [{ to: Hex; data: Hex }, unknown] }
  | { method: 'eth_getLogs'; params: [{ topics: Hex[]; fromBlock: Hex; toBlock: Hex }] };

const RPC_URL = 'https://rpc.test/key-of-the-rpc';

// The contracts of L1 are answers to the requests of a real client, to control what each RPC knows.
describe('getWithdrawalStatus', () => {
  const rollup = EthAddress.random();
  const outbox = EthAddress.random();
  const deployment = {
    l1ChainId: 1,
    rollupVersion: 6,
    ledger: AztecAddress.fromNumberUnsafe(2),
    vault: EthAddress.random(),
  };
  const withdrawal = {
    app: AztecAddress.fromNumberUnsafe(4),
    salt: new Fr(5),
    amount: 1000n,
    recipient: EthAddress.random(),
  };
  const record: RelayWithdrawalRecord = { deployment, withdrawal, txHash: TxHash.random() };
  const message = computeWithdrawalMessage(withdrawal, deployment);

  const epoch = EpochNumber(9);
  const firstCheckpoint = 40;
  /** The transaction is the second one of the second checkpoint of its epoch, and has another message before. */
  const checkpointIndex = 1;
  const l1Block = { number: 500n, hash: Fr.random().toString() as Hex };
  const l1Timestamp = 1_900_000_000n;

  let messages: Fr[][][][];
  /** Roots that L1 has, by the number of checkpoints that they cover. */
  let roots: Map<number, Fr>;
  let consumed: Set<bigint>;
  let provenCheckpoint: number;
  let payments: Hex[];
  let canonicalHash: Hex;
  let vaultValues: { ledger: AztecAddress; version: bigint; hasCode: boolean };
  let failingMethods: Set<string>;
  let blocksOfReads: unknown[];
  let logRequests: { fromBlock: Hex; toBlock: Hex }[];

  let receipt: TxReceipt;
  let node: WithdrawalNode;
  let getWitness: WithdrawalNode['getL2ToL1MembershipWitness'];
  let syncedL1Timestamp: bigint | undefined;

  const rootOf = (count: number) => computeEpochOutHash(messages.slice(0, count));

  const buildWitness = (count: number) => ({
    epochNumber: epoch,
    numCheckpointsInEpoch: count,
    ...computeL2ToL1MembershipWitnessFromMessagesInEpoch(messages.slice(0, count), message, checkpointIndex, 0, 1),
  });

  const callContract = ({ to, data }: { to: Hex; data: Hex }): Hex => {
    if (!vaultValues.hasCode) {
      return '0x';
    }
    const { functionName, args } = decodeFunctionData({ abi: ABI, data });
    const answer = (result: unknown) =>
      encodeFunctionResult({ abi: ABI, functionName, result } as Parameters<typeof encodeFunctionResult>[0]);
    const ofEpoch = args?.[0] === BigInt(epoch);
    switch (`${to.toLowerCase()} ${functionName}`) {
      case `${deployment.vault} ROLLUP`:
        return answer(rollup.toString());
      case `${deployment.vault} OUTBOX`:
        return answer(outbox.toString());
      case `${deployment.vault} VERSION`:
        return answer(vaultValues.version);
      case `${deployment.vault} LEDGER`:
        return answer(vaultValues.ledger.toString());
      case `${rollup} getProvenCheckpointNumber`:
        return answer(BigInt(provenCheckpoint));
      case `${outbox} getRootData`:
        return answer(((ofEpoch && roots.get(Number(args![1]))) || Fr.ZERO).toString());
      case `${outbox} hasMessageBeenConsumedAtEpoch`:
        return answer(ofEpoch && consumed.has(args![1] as bigint));
      default:
        throw new Error(`Unexpected call of ${functionName} at ${to}`);
    }
  };

  const l1 = createPublicClient({
    transport: custom(
      {
        request({ method, params }: RpcRequest) {
          if (failingMethods.has(method)) {
            return Promise.reject(new Error(`Failed at ${RPC_URL}`));
          }
          switch (method) {
            case 'eth_chainId':
              return Promise.resolve(numberToHex(1));
            case 'eth_getBlockByHash':
            case 'eth_getBlockByNumber': {
              const isPinned = method === 'eth_getBlockByNumber' && params[0] === 'latest';
              const hash = isPinned || method === 'eth_getBlockByHash' ? l1Block.hash : canonicalHash;
              return Promise.resolve({
                number: numberToHex(l1Block.number),
                hash,
                timestamp: numberToHex(l1Timestamp),
              });
            }
            case 'eth_call':
              blocksOfReads.push(params[1]);
              return Promise.resolve(callContract(params[0]));
            case 'eth_getLogs': {
              logRequests.push(params[0]);
              const { topics } = params[0];
              const found = payments.filter(id => id === topics[1]);
              return Promise.resolve(
                found.map(withdrawalId => ({
                  address: deployment.vault.toString(),
                  topics: encodeEventTopics({
                    abi: RELAY_VAULT_ABI,
                    eventName: 'WithdrawalFinalized',
                    args: { withdrawalId, app: withdrawal.app.toString(), recipient: withdrawal.recipient.toString() },
                  }),
                  data: encodeAbiParameters([{ type: 'uint128' }], [withdrawal.amount]),
                  transactionHash: numberToHex(7, { size: 32 }),
                  blockNumber: numberToHex(l1Block.number),
                  blockHash: l1Block.hash,
                })),
              );
            }
          }
        },
      },
      { retryCount: 0 },
    ),
  });

  const mine = (status: MinedTxStatus, l2ToL1Msgs: Fr[], result = TxExecutionResult.SUCCESS) =>
    new MinedTxReceipt(
      record.txHash,
      status,
      result,
      0n,
      BlockHash.random(),
      BlockNumber(77),
      SlotNumber(88),
      1,
      epoch,
      TxEffect.from({ ...TxEffect.empty(), l2ToL1Msgs }),
    );

  /** Adds proofs of the first checkpoints of the epoch, which both the node and L1 have. */
  const prove = (...counts: number[]) => {
    counts.forEach(count => roots.set(count, rootOf(count)));
    provenCheckpoint = firstCheckpoint + Math.max(...counts) - 1;
    receipt = mine(TxStatus.PROVEN, [Fr.random(), message]);
  };

  const getStatus = (options: Parameters<typeof getWithdrawalStatus>[2] = {}, of = record) =>
    getWithdrawalStatus(of, { l1, node }, options);

  beforeEach(() => {
    messages = times(4, i => [
      times(3, j => (i === checkpointIndex && j === 1 ? [Fr.random(), message] : [Fr.random()])),
    ]);
    roots = new Map();
    consumed = new Set();
    provenCheckpoint = firstCheckpoint - 1;
    payments = [];
    canonicalHash = l1Block.hash;
    vaultValues = { ledger: deployment.ledger, version: BigInt(deployment.rollupVersion), hasCode: true };
    failingMethods = new Set();
    blocksOfReads = [];
    logRequests = [];
    syncedL1Timestamp = l1Timestamp;
    receipt = mine(TxStatus.CHECKPOINTED, [Fr.random(), message]);
    // As nodes do, with the smallest root that covers the transaction.
    getWitness = () => {
      const count = [...roots.keys()].filter(count => count > checkpointIndex).sort((a, b) => a - b)[0];
      return Promise.resolve(count === undefined ? undefined : buildWitness(count));
    };
    const { l1ChainId, rollupVersion } = deployment;
    const nodeInfo = { l1ChainId, rollupVersion, l1ContractAddresses: { rollupAddress: rollup } };
    node = {
      getNodeInfo: () => Promise.resolve(nodeInfo as Awaited<ReturnType<WithdrawalNode['getNodeInfo']>>),
      getTxReceipt: (() => Promise.resolve(receipt)) as WithdrawalNode['getTxReceipt'],
      getSyncedL1Timestamp: () => Promise.resolve(syncedL1Timestamp),
      getL2ToL1MembershipWitness: (...args) => getWitness(...args),
      getBlockData: () =>
        Promise.resolve({ checkpointNumber: firstCheckpoint + checkpointIndex } as Awaited<
          ReturnType<WithdrawalNode['getBlockData']>
        >),
    };
  });

  it('waits for a transaction in the mempool, and then for its proof', async () => {
    receipt = new PendingTxReceipt(record.txHash, undefined);
    expect(await getStatus()).toMatchObject({ status: 'waiting', reason: 'not-included' });
    receipt = mine(TxStatus.PROPOSED, [message]);
    expect(await getStatus()).toMatchObject({ status: 'waiting', reason: 'not-proven' });
  });

  it('waits if the only proof of its epoch does not reach its checkpoint', async () => {
    prove(1);
    receipt = mine(TxStatus.CHECKPOINTED, [Fr.random(), message]);
    expect(await getStatus()).toMatchObject({ status: 'waiting', reason: 'not-proven' });
  });

  it('is ready with a witness for any of the roots of its epoch, and reads all on one block', async () => {
    prove(1, 2, 4);
    for (const count of [2, 4]) {
      getWitness = () => Promise.resolve(buildWitness(count));
      const status = await getStatus();
      expect(status).toEqual({
        status: 'ready',
        l1Block,
        call: buildFinalizationCall(record, toOutboxWitness(buildWitness(count))),
      });
    }
    expect(blocksOfReads.length).toBeGreaterThan(0);
    expect(blocksOfReads.every(block => (block as { blockHash: Hex }).blockHash === l1Block.hash)).toBe(true);
  });

  it('is finalized with any of the roots of its epoch, once its message is consumed', async () => {
    prove(2);
    consumed.add(getL2ToL1MessageLeafId(buildWitness(2)));
    expect(await getStatus()).toEqual({ status: 'finalized', l1Block });
    // A later proof has another root, and the message keeps its place.
    prove(2, 4);
    getWitness = () => Promise.resolve(buildWitness(4));
    expect(await getStatus()).toEqual({ status: 'finalized', l1Block });
  });

  it('tells a transaction that reverted from data that is wrong, and does not say which value is', async () => {
    prove(4);
    receipt = mine(TxStatus.PROVEN, [], TxExecutionResult.REVERTED);
    const reverted = await getStatus();
    expect(reverted).toMatchObject({ status: 'mismatch', reason: 'reverted' });
    expect(describeWithdrawalStatus(record, reverted)).toMatch(/reverted/);
    expect(describeWithdrawalStatus(record, reverted)).not.toMatch(/can still change/);
    receipt = mine(TxStatus.PROPOSED, [], TxExecutionResult.REVERTED);
    expect(describeWithdrawalStatus(record, await getStatus())).toMatch(/can still change/);

    prove(4);
    const wrong = {
      app: AztecAddress.fromNumberUnsafe(8),
      salt: new Fr(6),
      amount: 1001n,
      recipient: EthAddress.random(),
    };
    for (const [name, value] of Object.entries(wrong)) {
      const other = { ...record, withdrawal: { ...withdrawal, [name]: value } };
      const status = await getStatus({}, other);
      expect(status).toMatchObject({ status: 'mismatch', reason: 'wrong-data' });
      expect(describeWithdrawalStatus(other, status)).toMatch(/app, the salt, the amount and the recipient/);
    }
  });

  it('tells a transaction that is not there from a node that is behind', async () => {
    receipt = new DroppedTxReceipt(record.txHash);
    expect(await getStatus()).toMatchObject({ status: 'unknown', reason: 'transaction-not-found' });
    for (const timestamp of [undefined, l1Timestamp - 3600n]) {
      syncedL1Timestamp = timestamp;
      receipt = new DroppedTxReceipt(record.txHash);
      expect(await getStatus()).toMatchObject({ status: 'unknown', reason: 'node-behind' });
      receipt = new PendingTxReceipt(record.txHash, undefined);
      expect(await getStatus()).toMatchObject({ status: 'unknown', reason: 'node-behind' });
    }
  });

  it('is unknown if the node and L1 do not have the same proofs', async () => {
    const expectUnknown = async (reason: string) =>
      expect(await getStatus()).toMatchObject({ status: 'unknown', reason, hasNoPayment: false });

    // L1 has a proof that the node has not seen.
    prove(4);
    getWitness = () => Promise.resolve(undefined);
    await expectUnknown('node-behind');
    // The node has a proof that L1 does not have.
    provenCheckpoint = firstCheckpoint - 1;
    await expectUnknown('rpcs-disagree');
    roots.clear();
    getWitness = () => Promise.resolve(buildWitness(4));
    await expectUnknown('rpcs-disagree');
    // Each has another root for the same checkpoints.
    roots.set(4, Fr.random());
    await expectUnknown('rpcs-disagree');
  });

  it('does not take a witness that does not lead to its root', async () => {
    prove(4);
    getWitness = () => Promise.resolve({ ...buildWitness(4), leafIndex: buildWitness(4).leafIndex ^ 1n });
    expect(await getStatus()).toMatchObject({ status: 'unknown', reason: 'node-failed' });
  });

  it('is unknown if a client fails, and does not explain it with the URL of the RPC', async () => {
    prove(4);
    getWitness = () => Promise.reject(new Error('The node failed'));
    expect(await getStatus()).toMatchObject({ status: 'unknown', reason: 'node-failed', l1Block });
    for (const method of ['eth_chainId', 'eth_getBlockByNumber', 'eth_call']) {
      failingMethods = new Set([method]);
      const status = await getStatus();
      expect(status).toMatchObject({ status: 'unknown', reason: 'l1-failed', hasNoPayment: false });
      expect(describeWithdrawalStatus(record, status)).not.toContain('key-of-the-rpc');
      expect(describeWithdrawalStatus(record, status)).toMatch(/may be paid already/);
    }
  });

  describe('if the node cannot tell where the message is', () => {
    const withdrawalId = computeWithdrawalId(withdrawal, deployment).toString();

    beforeEach(() => {
      receipt = new DroppedTxReceipt(record.txHash);
    });

    it('finds the payment in the events of the vault, with one request', async () => {
      payments = [Fr.random().toString(), withdrawalId];
      const expected = { status: 'finalized', l1Block, transactionHash: numberToHex(7, { size: 32 }) };
      expect(await getStatus({ fromBlock: 100n })).toEqual(expected);
      expect(logRequests).toHaveLength(1);
      expect(logRequests[0]).toMatchObject({ fromBlock: numberToHex(100), toBlock: numberToHex(l1Block.number) });
      // Also if only the transaction hash is wrong.
      receipt = mine(TxStatus.PROVEN, [Fr.random()]);
      expect(await getStatus({ fromBlock: 100n })).toEqual(expected);
    });

    it('says that there is no payment only after looking for it', async () => {
      payments = [Fr.random().toString()];
      const describe = (status: WithdrawalStatus) => describeWithdrawalStatus(record, status);
      const looked = await getStatus({ fromBlock: 100n });
      expect(looked).toMatchObject({ status: 'unknown', hasNoPayment: true });
      expect(describe(looked)).toMatch(/no event of its payment up to L1 block 500/);

      const notLooked = await getStatus();
      expect(logRequests).toHaveLength(1);
      expect(notLooked).toMatchObject({ status: 'unknown', hasNoPayment: false });
      expect(describe(notLooked)).toMatch(/may be paid already/);
      expect(describe(notLooked)).toContain(withdrawalId);
      expect(describe(notLooked)).toContain(deployment.vault.toString());

      // RPCs answer that there are no events after the last block.
      expect(await getStatus({ fromBlock: l1Block.number + 1n })).toMatchObject({ hasNoPayment: false });
      expect(logRequests).toHaveLength(1);
      failingMethods.add('eth_getLogs');
      expect(await getStatus({ fromBlock: 100n })).toMatchObject({ status: 'unknown', hasNoPayment: false });
    });

    it('does not trust the events of a block that is not there any more', async () => {
      payments = [withdrawalId];
      canonicalHash = Fr.random().toString();
      expect(await getStatus({ fromBlock: 100n })).toMatchObject({ status: 'unknown', hasNoPayment: false });
    });
  });

  it('rejects a withdrawal that the ledger would not accept', async () => {
    const invalid = { ...record, withdrawal: { ...withdrawal, recipient: deployment.vault } };
    await expect(getStatus({}, invalid)).rejects.toMatchObject({ reason: 'invalid_recipient' });
  });

  it('rejects a vault or a node of another deployment', async () => {
    prove(4);
    const expectRejection = (message: RegExp, of = record) =>
      expect(getStatus({}, of)).rejects.toMatchObject({
        reason: 'wrong_deployment',
        message: expect.stringMatching(message),
      });
    await expectRejection(/is for chain 1/, { ...record, deployment: { ...deployment, l1ChainId: 5 } });
    vaultValues.version = 7n;
    await expectRejection(/rollup version 7/);
    vaultValues = { ...vaultValues, version: 6n, ledger: AztecAddress.fromNumberUnsafe(12) };
    await expectRejection(/is for ledger/);
    vaultValues = { ...vaultValues, ledger: deployment.ledger, hasCode: false };
    await expectRejection(/no relay vault/);
    vaultValues.hasCode = true;
    const info = await node.getNodeInfo();
    node.getNodeInfo = () =>
      Promise.resolve({
        ...info,
        l1ContractAddresses: { ...info.l1ContractAddresses, rollupAddress: EthAddress.random() },
      });
    await expectRejection(/The node is for rollup/);
  });
});
