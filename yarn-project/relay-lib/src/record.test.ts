import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { TxHash } from '@aztec-labs/stdlib/tx';
import { decodeFunctionData, encodeFunctionData, padHex, parseAbi } from 'viem';

import { RELAY_VAULT_ABI } from './abi.js';
import { type ExecutionTerms, type RelayRequestContext, buildProofRequest, buildVanillaRequest } from './builders.js';
import { relayCoreFromAbi } from './core.js';
import { RelayCodecError, type RelayErrorReason } from './errors.js';
import {
  buildSettlementItem,
  createRelayRequestRecord,
  getRecordPayload,
  getSettlementMessage,
  parseRelayRequestDraft,
  parseRelayRequestRecord,
  serializeRelayRequestRecord,
} from './record.js';
import { buildRetryRequest } from './retry.js';
import { encodeSettle } from './settlement.js';

const NOW = 1_900_000_000n;
const DAY = 24n * 3600n;

const ABI = parseAbi([
  'struct OutboxWitness { uint256 epoch; uint256 numCheckpointsInEpoch; uint256 leafIndex; bytes32[] path; }',
  'function ping(uint256 value)',
  'function consume(uint256 value, OutboxWitness[] witnesses)',
]);

const expectReason = (fn: () => unknown, reason: RelayErrorReason) =>
  expect(fn).toThrow(expect.objectContaining({ name: 'RelayCodecError', reason }));

describe('records', () => {
  const deployment = {
    l1ChainId: 1,
    rollupVersion: 6,
    ledger: AztecAddress.fromNumberUnsafe(2),
    vault: EthAddress.fromNumber(3),
  };
  const context: RelayRequestContext = {
    deployment,
    app: AztecAddress.fromNumberUnsafe(4),
    salt: new Fr(5),
    anchorTimestamp: NOW,
  };
  const terms = {
    targetGas: 300_000,
    maxAztecPerGas: 100_000n,
    maxPriorityAztecPerGas: 12_000n,
    relayTip: 200n,
    deadline: NOW + DAY,
  } satisfies ExecutionTerms;
  const target = EthAddress.fromNumber(8);
  const txHash = TxHash.fromField(new Fr(100));
  const otherTxHash = TxHash.fromField(new Fr(101));

  const exitCall = {
    target,
    calldata: encodeFunctionData({ abi: ABI, functionName: 'consume', args: [7n, []] }),
    messages: [{ hash: new Fr(9), index: 2 }, { hash: new Fr(10) }, { hash: new Fr(11), txHash: otherTxHash }],
  };
  const exit = buildVanillaRequest(context, exitCall, terms);
  const ping = buildVanillaRequest(
    context,
    { target, calldata: encodeFunctionData({ abi: ABI, functionName: 'ping', args: [7n] }) },
    terms,
  );
  const proof = buildProofRequest(context, { latencyTip: 300n, latencyDeadline: NOW + DAY });
  const record = createRelayRequestRecord(deployment, exit, txHash);

  it.each([
    ['a call', exit],
    ['a proof', proof],
    ['a request whose payload is not known', { core: exit.core }],
    ['a request with an L1 block to look from', { core: exit.core, fromBlock: 2n ** 60n }],
  ])('survive being saved as text, for %s', (_name, request) => {
    const saved = createRelayRequestRecord(deployment, request, txHash);
    expect(parseRelayRequestRecord(serializeRelayRequestRecord(saved))).toEqual(saved);
  });

  it('have what the vault takes and the message that proves it', () => {
    const saved = parseRelayRequestRecord(serializeRelayRequestRecord(record));
    expect(getSettlementMessage(saved)).toEqual({ txHash, messageHash: exit.messageHash });

    const path = times(5, i => padHex(`0x${i + 1}`, { size: 32 }));
    const witness = { epoch: 1n, numCheckpointsInEpoch: 2n, leafIndex: 3n, path };
    const item = buildSettlementItem(saved, witness);
    expect(item.id).toEqual(exit.id);
    const { args } = decodeFunctionData({ abi: RELAY_VAULT_ABI, data: encodeSettle([item]) });
    const [{ request, paymentWitness }] = args![0] as Extract<typeof args, readonly [readonly object[]]>[0];
    expect(relayCoreFromAbi(request)).toEqual(exit.core);
    expect(paymentWitness).toEqual(witness);

    expectReason(() => buildSettlementItem(saved, { ...witness, path: [] }), 'invalid_path_length');
  });

  it('reject a payload other than the one of the request', () => {
    const { core } = exit;
    const { payloadFields } = ping;
    expectReason(() => createRelayRequestRecord(deployment, { core, payloadFields }, txHash), 'payload_hash_mismatch');
    const text = serializeRelayRequestRecord(record);
    const damaged = text.replace(exit.payloadFields[1].toString(), new Fr(1).toString());
    expect(damaged).not.toEqual(text);
    expect(() => parseRelayRequestRecord(damaged)).toThrow(RelayCodecError);
    expectReason(() => parseRelayRequestRecord(text.slice(0, -1)), 'invalid_record');
  });

  it('reject text of another version', () => {
    const { version, ...rest } = JSON.parse(serializeRelayRequestRecord(record));
    expectReason(() => parseRelayRequestRecord(JSON.stringify({ version: version + 1, ...rest })), 'invalid_record');
    expectReason(() => parseRelayRequestRecord(JSON.stringify(rest)), 'invalid_record');
  });

  describe('retries', () => {
    const retryContext = { salt: new Fr(6), anchorTimestamp: NOW + 2n * DAY };
    const retryTerms = { ...terms, relayTip: 900n, deadline: NOW + 3n * DAY };

    it('make the same call with the messages of the first transaction', () => {
      const retry = buildRetryRequest(record, retryContext, retryTerms);
      expect(retry.core.payloadHash).toEqual(exit.core.payloadHash);
      expect(retry.id).not.toEqual(exit.id);
      expect(retry.terms).toMatchObject({ relayTip: 900n, deadline: retryTerms.deadline });
      expect(retry.payload!.messages).toEqual([
        { hash: new Fr(9), index: 2, txHash },
        { hash: new Fr(10), txHash },
        { hash: new Fr(11), txHash: otherTxHash },
      ]);
      expect(getRecordPayload({ ...record, ...retry })).toEqual(retry.payload);
    });

    it('can be retried too', () => {
      const first = buildRetryRequest(record, retryContext, retryTerms);
      const firstRecord = createRelayRequestRecord(deployment, first, TxHash.random());
      const second = buildRetryRequest(
        firstRecord,
        { salt: new Fr(7), anchorTimestamp: NOW + 4n * DAY },
        { ...terms, deadline: NOW + 5n * DAY },
      );
      expect(second.payload!.messages).toEqual(first.payload!.messages);
    });

    it('keep the limit of the arguments unless there is another one', () => {
      const limited = buildVanillaRequest(context, exitCall, { ...terms, maxArgsLen: 4096 });
      const limitedRecord = createRelayRequestRecord(deployment, limited, txHash);
      expect(buildRetryRequest(limitedRecord, retryContext, retryTerms).terms.maxArgsLen).toBe(4096);
      const otherTerms = { ...retryTerms, maxArgsLen: 8192 };
      expect(buildRetryRequest(limitedRecord, retryContext, otherTerms).terms.maxArgsLen).toBe(8192);
    });

    it('are rejected if both requests could be executed, or if they are the same', () => {
      const retry = (request: Parameters<typeof createRelayRequestRecord>[1]) =>
        buildRetryRequest(createRelayRequestRecord(deployment, request, txHash), retryContext, retryTerms);
      expectReason(() => retry(ping), 'retry_without_messages');
      expectReason(() => retry(proof), 'retry_without_messages');
      expectReason(() => retry({ core: exit.core }), 'missing_payload');
      expectReason(() => buildRetryRequest(record, context, terms), 'duplicate_request');
    });

    it('are rejected with terms that the ledger does not accept', () => {
      expectReason(() => buildRetryRequest(record, retryContext, terms), 'deadline_out_of_range');
    });
  });

  it('keeps a draft without the hash, which is not a record yet', () => {
    const { core, payloadFields } = exit;
    const draft = { deployment, core, payloadFields, fromBlock: 7n };
    const json = serializeRelayRequestRecord(draft);
    expect(parseRelayRequestDraft(json)).toEqual(draft);
    expectReason(() => parseRelayRequestRecord(json), 'invalid_record');
  });
});
