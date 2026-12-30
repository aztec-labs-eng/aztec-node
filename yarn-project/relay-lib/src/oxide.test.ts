import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { bufferToHex, hexToBuffer } from '@aztec-labs/foundation/string';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { Buffer } from 'buffer';
import { readFileSync } from 'fs';
import { type Hex, concat, parseSignature } from 'viem';

import { buildOxideRequest } from './builders.js';
import { unpackRelayTerms } from './core.js';
import { OXIDE_WITHDRAWAL_ADAPTER_ADDRESS } from './deployment.js';
import type { RelayErrorReason } from './errors.js';
import {
  type OxideWithdrawal,
  decodeOxideWithdrawal,
  encodeOxideResolvedArgs,
  encodeOxideWithdrawal,
} from './oxide.js';
import { type ExecutionPayload, RelayPayloadType, validateDispatch } from './payload.js';
import { assembleTargetArgs } from './target_args.js';
import { MAX_WITNESS_PATH_LENGTH } from './witness.js';

type WithdrawalJson = {
  name: string;
  initiation: {
    portal: Hex;
    executor: Hex;
    amount: string;
    proverTip: string;
    randomness: Hex;
    signatureR: Hex;
    signatureS: Hex;
    userPayload: Hex;
    relayerPayload: Hex;
  };
  witness: { epoch: string; numCheckpointsInEpoch: string; leafIndex: string; path: Hex[] };
  finalization: { checkpointNumber: string; messageHash: Hex; withdrawalId: Hex; signature: Hex };
  expected: { resolvedArgs: Hex; adapterCalldata: Hex };
};

const fixtures: { withdrawals: WithdrawalJson[] } = JSON.parse(
  readFileSync(new URL('../fixtures/v1/oxide_withdrawals.json', import.meta.url), 'utf8'),
);

const NOW = 1_900_000_000n;
const FLEET_URL = 'https://fleet.example.org/v1?instance=a%2Fb';

const parseWithdrawal = ({ initiation }: WithdrawalJson): OxideWithdrawal => ({
  portal: EthAddress.fromString(initiation.portal),
  executor: EthAddress.fromString(initiation.executor),
  amount: BigInt(initiation.amount),
  proverTip: BigInt(initiation.proverTip),
  randomness: Fr.fromHexString(initiation.randomness),
  signature: { r: Buffer32.fromString(initiation.signatureR), s: Buffer32.fromString(initiation.signatureS) },
  userPayload: hexToBuffer(initiation.userPayload),
  relayerPayload: hexToBuffer(initiation.relayerPayload),
});

const parseFinalization = ({ finalization }: WithdrawalJson) => {
  const { r, s, yParity } = parseSignature(finalization.signature);
  return {
    checkpointNumber: BigInt(finalization.checkpointNumber),
    withdrawalId: Buffer32.fromString(finalization.withdrawalId),
    signature: { r: Buffer32.fromString(r), s: Buffer32.fromString(s), yParity },
  };
};

const expectReason = (fn: () => unknown, reason: RelayErrorReason) =>
  expect(fn).toThrow(expect.objectContaining({ name: 'RelayCodecError', reason }));

describe('withdrawals from Oxide', () => {
  const context = {
    deployment: {
      l1ChainId: 31337,
      rollupVersion: 6,
      ledger: AztecAddress.fromNumberUnsafe(2),
      vault: EthAddress.fromNumber(3),
    },
    app: AztecAddress.fromNumberUnsafe(4),
    salt: new Fr(5),
    anchorTimestamp: NOW,
  };
  const terms = {
    targetGas: 1_200_000,
    maxAztecPerGas: 100_000n,
    maxPriorityAztecPerGas: 12_000n,
    relayTip: 200n,
    deadline: NOW + 3600n,
  };
  const [plain] = fixtures.withdrawals;
  const build = (withdrawal: OxideWithdrawal, overrides: Partial<Parameters<typeof buildOxideRequest>[1]> = {}) =>
    buildOxideRequest(context, { withdrawal, message: { hash: new Fr(9) }, fleetUrl: FLEET_URL, ...overrides }, terms);

  it('quotes the extra payment proof without changing the withdrawal', () => {
    const ordinary = build(parseWithdrawal(plain));
    const proven = build(parseWithdrawal(plain), { requireProven: true });
    expect(proven.id).not.toEqual(ordinary.id);
    expect(proven.terms.maxTotalGasLimit).toBeGreaterThan(ordinary.terms.maxTotalGasLimit);
    expect(proven.payload!.messages).toEqual(ordinary.payload!.messages);
    expect(proven.payload!.fixedArgs).toEqual(ordinary.payload!.fixedArgs);
  });

  it.each(fixtures.withdrawals)('build the request whose execution makes the call to the adapter: $name', testCase => {
    const { witness, finalization, expected } = testCase;
    const message = { hash: Fr.fromHexString(finalization.messageHash) };
    const { payload, core } = build(parseWithdrawal(testCase), { message });
    expect(payload).toMatchObject({
      payloadType: RelayPayloadType.OXIDE_WITHDRAWAL,
      target: OXIDE_WITHDRAWAL_ADAPTER_ADDRESS,
      messages: [message],
      handlerData: Buffer.from(FLEET_URL),
    });

    const relayerResolvedArgs = encodeOxideResolvedArgs(parseFinalization(testCase));
    expect(bufferToHex(relayerResolvedArgs)).toBe(expected.resolvedArgs);

    const { flags, fixedArgs, selector } = payload!;
    const outboxWitness = {
      epoch: BigInt(witness.epoch),
      numCheckpointsInEpoch: BigInt(witness.numCheckpointsInEpoch),
      leafIndex: BigInt(witness.leafIndex),
      path: witness.path,
    };
    const { maxArgsLen } = unpackRelayTerms(core);
    const args = assembleTargetArgs(flags, fixedArgs, { witnesses: [outboxWitness], relayerResolvedArgs }, maxArgsLen);
    expect(concat([`0x${selector.toString(16)}`, bufferToHex(args)])).toBe(expected.adapterCalldata);
  });

  it.each(fixtures.withdrawals)('are read from the payload of a request: $name', testCase => {
    const withdrawal = parseWithdrawal(testCase);
    expect(decodeOxideWithdrawal(build(withdrawal).payload!)).toEqual(withdrawal);
  });

  it('leave room for the longest path by default, and no more', () => {
    const { payload, core } = build(parseWithdrawal(plain));
    const { maxArgsLen } = unpackRelayTerms(core);
    const assemble = (pathLength: number, resolvedLength: number) => {
      const path = times(pathLength, () => plain.witness.path[0]);
      const witnesses = [{ epoch: 1n, numCheckpointsInEpoch: 1n, leafIndex: 0n, path }];
      const relayerResolvedArgs = Buffer.alloc(resolvedLength);
      return assembleTargetArgs(payload!.flags, payload!.fixedArgs, { witnesses, relayerResolvedArgs }, maxArgsLen);
    };
    expect(assemble(MAX_WITNESS_PATH_LENGTH, 128)).toHaveLength(maxArgsLen);
    expectReason(() => assemble(MAX_WITNESS_PATH_LENGTH, 129), 'args_too_long');
    expect(() => validateDispatch(payload!, maxArgsLen)).not.toThrow();
  });

  it('commit to the URL of the fleet as it is', () => {
    const urls = ['https://example.org/v1?a=1&b=2', 'https://example.org/v1?b=2&a=1', 'https://EXAMPLE.org/v1?a=1&b=2'];
    const requests = urls.map(fleetUrl => build(parseWithdrawal(plain), { fleetUrl }));
    expect(requests.map(({ payload }) => payload!.handlerData.toString())).toEqual(urls);
    expect(new Set(requests.map(({ id }) => id.toString())).size).toBe(urls.length);
  });

  it.each([
    '',
    'http://example.org',
    'https://user@example.org/v1',
    'https://example.org:8443/v1',
    'https://127.0.0.1',
  ])('are rejected with a fleet at "%s"', fleetUrl => {
    expectReason(() => build(parseWithdrawal(plain), { fleetUrl }), 'invalid_handler_data');
  });

  it.each<[string, Partial<OxideWithdrawal>, RelayErrorReason]>([
    ['a tip above the amount', { amount: 1n, proverTip: 2n }, 'value_out_of_range'],
    ['too high an amount', { amount: 1n << 128n }, 'value_out_of_range'],
    ['no portal', { portal: EthAddress.ZERO }, 'invalid_target'],
    ['no executor', { executor: EthAddress.ZERO }, 'invalid_target'],
  ])('are rejected with %s', (_name, overrides, reason) => {
    expectReason(() => encodeOxideWithdrawal({ ...parseWithdrawal(plain), ...overrides }), reason);
  });

  describe('that are not valid in a payload', () => {
    const { payload } = build(parseWithdrawal(plain));
    const withWord = (index: number, word: Hex) => {
      const fixedArgs = Buffer.from(payload!.fixedArgs);
      hexToBuffer(word).copy(fixedArgs, index * 32);
      return { fixedArgs };
    };
    const WORD_OF_ONES: Hex = `0x${'ff'.repeat(32)}`;

    it.each<[string, Partial<ExecutionPayload>, RelayErrorReason]>([
      ['with another target', { target: EthAddress.fromNumber(8) }, 'invalid_target'],
      ['with another selector', { selector: 0x11223344 }, 'invalid_target'],
      ['without arguments', { fixedArgs: Buffer.alloc(0) }, 'invalid_calldata'],
      ['cut short', { fixedArgs: payload!.fixedArgs.subarray(0, -32) }, 'invalid_calldata'],
      [
        'with other data after it',
        { fixedArgs: Buffer.concat([payload!.fixedArgs, Buffer.alloc(32)]) },
        'invalid_calldata',
      ],
      ['with an offset out of bounds', withWord(0, WORD_OF_ONES), 'invalid_calldata'],
      ['with an address that has other bits set', withWord(2, WORD_OF_ONES), 'invalid_calldata'],
      ['with randomness that is not a field', withWord(6, WORD_OF_ONES), 'invalid_calldata'],
    ])('are rejected %s', (_name, overrides, reason) => {
      expectReason(() => decodeOxideWithdrawal({ ...payload!, ...overrides }), reason);
    });
  });

  it('are not finalized with a signature that has no compact form', () => {
    const finalization = parseFinalization(plain);
    const { r, s } = finalization.signature;
    const highS = Buffer32.fromBuffer(Buffer.alloc(32, 0x80));
    for (const signature of [
      { r, s, yParity: 27 },
      { r, s: highS, yParity: 0 },
    ]) {
      expectReason(() => encodeOxideResolvedArgs({ ...finalization, signature }), 'value_out_of_range');
    }
  });
});
