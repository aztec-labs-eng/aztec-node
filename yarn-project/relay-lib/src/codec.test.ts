import { EpochNumber } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { SiblingPath } from '@aztec-labs/foundation/trees';
import { FunctionSelector } from '@aztec-labs/stdlib/abi';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { TxHash } from '@aztec-labs/stdlib/tx';
import { Buffer } from 'buffer';
import type { Hex } from 'viem';

import {
  type RelayTerms,
  computeReservation,
  getRelayMode,
  packRelayTerms,
  relayCoreFromAbi,
  relayCoreFromFields,
  relayCoreToAbi,
  relayCoreToFields,
  unpackRelayTerms,
} from './core.js';
import { decodeDebitArgs, decodeDebitCalldata, encodeDebitArgs, encodeDebitCalldata } from './debit_call.js';
import { RelayCodecError, type RelayErrorReason } from './errors.js';
import { type ExecutionPayload, RelayPayloadType, computePayloadHash, validateDispatch } from './payload.js';
import { decodeExecutionPayload, decodeRequestPayload, encodeExecutionPayload } from './payload_stream.js';
import { type MessageReference, resolveMessageReferences } from './references.js';
import { assembleTargetArgs, splitTargetCalldata } from './target_args.js';
import { type OutboxWitness, packWitness, toOutboxWitness } from './witness.js';

describe('relay codec', () => {
  const terms: RelayTerms = {
    maxTotalGasLimit: 300_000,
    maxArgsLen: 4096,
    maxAztecPerGas: 100_000n,
    maxPriorityAztecPerGas: 12_000n,
    executionAuthorityId: 1,
    relayTip: 200n,
    deadline: 1_900_086_400n,
    latencyTip: 300n,
    latencyDeadline: 1_900_003_600n,
  };

  const makePayload = (overrides: Partial<ExecutionPayload> = {}): ExecutionPayload => ({
    payloadType: RelayPayloadType.VANILLA,
    target: EthAddress.fromNumber(8),
    selector: 0xff223344,
    flags: 1,
    fixedArgs: Buffer.alloc(64, 7),
    messages: [{ hash: new Fr(9) }],
    handlerData: Buffer.alloc(0),
    ...overrides,
  });

  const makeCore = (payload: ExecutionPayload) => ({
    app: AztecAddress.fromNumberUnsafe(4),
    salt: new Fr(5),
    payloadHash: computePayloadHash(payload),
    ...packRelayTerms(terms),
  });

  const expectReason = (fn: () => unknown, reason: RelayErrorReason) =>
    expect(fn).toThrow(expect.objectContaining({ name: 'RelayCodecError', reason }));

  it.each([
    { maxTotalGasLimit: 2 ** 32 },
    { maxAztecPerGas: 1n << 64n },
    { executionAuthorityId: 65_536 },
    { relayTip: 1n << 80n },
    { deadline: 1n << 40n },
    { latencyTip: -1n },
    { maxArgsLen: 1.5 },
  ])('does not pack terms that exceed their width: %p', overrides => {
    expectReason(() => packRelayTerms({ ...terms, ...overrides }), 'value_out_of_range');
  });

  it('converts a core to fields and to the L1 struct and back', () => {
    const core = makeCore(makePayload());
    expect(relayCoreFromFields(relayCoreToFields(core))).toEqual(core);
    expect(relayCoreFromAbi(relayCoreToAbi(core))).toEqual(core);
    expectReason(() => relayCoreFromFields(relayCoreToFields(core).slice(1)), 'wrong_field_count');
  });

  it.each<[string, Hex]>([
    ['odd-length', `0x${'1'.repeat(63)}`],
    ['short', `0x${'11'.repeat(31)}`],
    ['non-hex', `0x${'zz'.repeat(32)}`],
  ])('rejects %s words in the L1 struct', (_, word) => {
    const request = relayCoreToAbi(makeCore(makePayload()));
    expectReason(() => relayCoreFromAbi({ ...request, app: word }), 'non_canonical_field');
    expectReason(() => relayCoreFromAbi({ ...request, salt: word }), 'non_canonical_field');
    expectReason(() => relayCoreFromAbi({ ...request, payloadHash: word }), 'payload_hash_out_of_range');
  });

  it('decodes a request whose arguments limit only prevents its execution', () => {
    const payload = makePayload();
    const core = { ...makeCore(payload), ...packRelayTerms({ ...terms, maxArgsLen: 65_537 }) };
    const decoded = decodeDebitArgs(encodeDebitArgs(core, payload));
    expect(decoded.core).toEqual(core);
    expect(getRelayMode(decoded.core)).toBe('execution');
    expect(decodeRequestPayload(decoded.core, decoded.payloadFields)).toEqual(payload);
    expectReason(() => validateDispatch(payload, 65_537), 'max_args_len_out_of_range');
  });

  it('keeps the hints for finding messages out of the payload hash', () => {
    const local = makePayload();
    const hinted = makePayload({ messages: [{ hash: new Fr(9), index: 3, txHash: TxHash.random() }] });
    expect(computePayloadHash(hinted)).toEqual(computePayloadHash(local));
  });

  it('gives access to the core of a request with a malformed payload', () => {
    const payload = makePayload();
    const core = makeCore(payload);
    const args = encodeDebitArgs(core, payload);
    args[args.length - 1] = new Fr(1);

    const decoded = decodeDebitArgs(args);
    expect(decoded.core).toEqual(core);
    expect(decoded.reservation).toBe(computeReservation(unpackRelayTerms(core)));
    expectReason(() => decodeRequestPayload(decoded.core, decoded.payloadFields), 'nonzero_padding');
  });

  it('decodes payloads of unknown types', () => {
    const payload = makePayload({ payloadType: 0xffffffff, flags: 0xff });
    expect(decodeExecutionPayload(encodeExecutionPayload(payload))).toEqual(payload);
  });

  it('checks the selector of a debit call', () => {
    const payload = makePayload();
    const core = makeCore(payload);
    const selector = FunctionSelector.fromString('0x01020304');
    const calldata = encodeDebitCalldata(selector, core, payload);
    expect(decodeDebitCalldata(selector, calldata).core).toEqual(core);
    expectReason(
      () => decodeDebitCalldata(FunctionSelector.fromString('0x01020305'), calldata),
      'debit_selector_mismatch',
    );
    expectReason(() => decodeDebitCalldata(selector, []), 'debit_selector_mismatch');
  });

  it('does not encode a debit call whose payload does not match the core', () => {
    const payload = makePayload();
    const core = makeCore(payload);
    expectReason(() => encodeDebitArgs(core, undefined), 'missing_payload');
    expectReason(() => encodeDebitArgs(core, makePayload({ flags: 3 })), 'payload_hash_mismatch');
  });

  it('rejects payloads above the largest bucket', () => {
    const maxArgsLength = 2048 * 31 - 34;
    const largest = makePayload({ flags: 0, messages: [], fixedArgs: Buffer.alloc(maxArgsLength) });
    expect(encodeExecutionPayload(largest)).toHaveLength(2048);
    expectReason(
      () => encodeExecutionPayload({ ...largest, fixedArgs: Buffer.alloc(maxArgsLength + 1) }),
      'payload_too_large',
    );
    expectReason(
      () => decodeExecutionPayload([...encodeExecutionPayload(largest), ...times(2048, () => Fr.ZERO)]),
      'invalid_bucket',
    );
  });

  it.each<[MessageReference[], RelayErrorReason]>([
    [times(9, i => ({ hash: new Fr(i + 1) })), 'too_many_messages'],
    [[{ hash: new Fr(9), index: 8 }], 'invalid_message_reference'],
    [[{ hash: new Fr(1n << 248n) }], 'value_out_of_range'],
    [[{ hash: Fr.ZERO }], 'missing_message_reference'],
  ])('does not encode invalid references: %p', (messages, reason) => {
    expectReason(() => encodeExecutionPayload(makePayload({ messages })), reason);
  });

  it('finds messages across transactions', () => {
    const [requestTx, earlierTx] = times(2, () => TxHash.random());
    const sourceTxs = [
      { txHash: earlierTx, messages: [new Fr(9), new Fr(10), new Fr(9)] },
      { txHash: requestTx, messages: [new Fr(11), new Fr(9)] },
    ];
    const references = [
      { hash: new Fr(9) },
      { hash: new Fr(9), index: 2, txHash: earlierTx },
      { hash: new Fr(9), index: 0, txHash: earlierTx },
      { hash: new Fr(10), txHash: earlierTx },
    ];
    expect(resolveMessageReferences(references, requestTx, sourceTxs)).toEqual([
      { hash: new Fr(9), index: 1, txHash: requestTx },
      { hash: new Fr(9), index: 2, txHash: earlierTx },
      { hash: new Fr(9), index: 0, txHash: earlierTx },
      { hash: new Fr(10), index: 1, txHash: earlierTx },
    ]);
  });

  it('rejects target calldata with no empty value for the last argument', () => {
    const selector = Buffer.from('01020304', 'hex');
    expectReason(() => splitTargetCalldata(1, Buffer.concat([selector, Buffer.alloc(32, 1)])), 'invalid_placeholder');
    expectReason(() => splitTargetCalldata(3, Buffer.concat([selector, Buffer.alloc(64)])), 'invalid_placeholder');
    expectReason(() => splitTargetCalldata(1, Buffer.alloc(34)), 'invalid_placeholder');
  });

  it('converts a membership witness of the node', () => {
    const path = times(5, i => new Fr(i + 1));
    const witness = toOutboxWitness({
      epochNumber: EpochNumber(17),
      numCheckpointsInEpoch: 8,
      root: Fr.random(),
      leafIndex: 3n,
      siblingPath: new SiblingPath<number>(
        5,
        path.map(sibling => sibling.toBuffer()),
      ),
    });
    expect(witness).toEqual({
      epoch: 17n,
      numCheckpointsInEpoch: 8n,
      leafIndex: 3n,
      path: path.map(sibling => sibling.toString()),
    });
  });

  it.each<Partial<OutboxWitness>>([
    { epoch: 1n << 32n },
    { path: times(5, () => `0x${'zz'.repeat(32)}` as const) },
    { path: times(5, () => `0x${'1'.repeat(63)}` as const) },
    { path: times(5, () => `0X${'1'.repeat(64)}` as Hex) },
  ])('does not encode a malformed witness: %p', overrides => {
    const path = times(5, i => new Fr(i).toString());
    const witness = { epoch: 17n, numCheckpointsInEpoch: 8n, leafIndex: 3n, path, ...overrides };
    const appended = { witnesses: [witness], relayerResolvedArgs: Buffer.alloc(0) };
    expectReason(() => packWitness(witness), 'value_out_of_range');
    expectReason(() => assembleTargetArgs(1, Buffer.alloc(32), appended, 4096), 'value_out_of_range');
  });

  it('only throws its own errors when any field of a debit call is replaced', () => {
    const payload = makePayload({
      messages: [{ hash: new Fr(9), index: 1, txHash: TxHash.random() }, { hash: new Fr(10) }],
    });
    const args = encodeDebitArgs(makeCore(payload), payload);
    const replacements = [Fr.ZERO, Fr.ONE, new Fr(Fr.MODULUS - 1n), new Fr((1n << 248n) - 1n), Fr.random()];
    const accepted: string[] = [];
    for (let i = 0; i < args.length; i++) {
      for (const replacement of replacements) {
        const changed = args.with(i, replacement);
        for (const candidate of [changed, changed.slice(0, i)]) {
          try {
            const { core, payloadFields } = decodeDebitArgs(candidate);
            decodeRequestPayload(core, payloadFields);
            accepted.push(`${i}`);
          } catch (err) {
            expect(err).toBeInstanceOf(RelayCodecError);
          }
        }
      }
    }
    // These are not covered by the payload hash: app, salt, transaction hash of a message, and padding set to zero again.
    expect(accepted.length).toBeGreaterThan(0);
    expect(accepted.every(i => ['0', '2', '11', `${args.length - 1}`].includes(i))).toBe(true);
  });
});
