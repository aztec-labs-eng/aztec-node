import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { TxHash } from '@aztec-labs/stdlib/tx';
import { Buffer } from 'buffer';
import { concat, encodeFunctionData, padHex, parseAbi } from 'viem';

import {
  type ExecutionTerms,
  type RelayRequestContext,
  buildFinalizeWithdrawalRequest,
  buildHttpRequest,
  buildOxideRequest,
  buildProofRequest,
  buildResolverRequest,
  buildVanillaRequest,
  getOverheadParams,
} from './builders.js';
import type { RelayErrorReason } from './errors.js';
import { computeTargetGas } from './gas.js';
import { assembleTargetArgs } from './target_args.js';
import { MAX_WITNESS_PATH_LENGTH } from './witness.js';

const NOW = 1_900_000_000n;
const HOUR = 3600n;
const DAY = 24n * HOUR;

const ABI = parseAbi([
  'struct OutboxWitness { uint256 epoch; uint256 numCheckpointsInEpoch; uint256 leafIndex; bytes32[] path; }',
  'struct RelayInputs { OutboxWitness[] witnesses; bytes relayerResolvedArgs; }',
  'function ping(uint256 value)',
  'function consume(uint256 value, OutboxWitness[] witnesses)',
  'function swap(uint256 value, bytes resolved)',
  'function run(uint256 value, RelayInputs inputs)',
]);

const expectReason = (fn: () => unknown, reason: RelayErrorReason) =>
  expect(fn).toThrow(expect.objectContaining({ name: 'RelayCodecError', reason }));

describe('request builders', () => {
  const context: RelayRequestContext = {
    deployment: {
      l1ChainId: 1,
      rollupVersion: 6,
      ledger: AztecAddress.fromNumberUnsafe(2),
      vault: EthAddress.fromNumber(3),
    },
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
  const resolvedTerms = { ...terms, maxArgsLen: 4096 };
  const target = EthAddress.fromNumber(8);
  const messages = [{ hash: new Fr(9) }];

  const ping = { target, calldata: encodeFunctionData({ abi: ABI, functionName: 'ping', args: [7n] }) };
  const consume = {
    target,
    calldata: encodeFunctionData({ abi: ABI, functionName: 'consume', args: [7n, []] }),
    messages,
  };
  const swap = { target, calldata: encodeFunctionData({ abi: ABI, functionName: 'swap', args: [7n, '0x'] }) };
  const run = {
    target,
    calldata: encodeFunctionData({
      abi: ABI,
      functionName: 'run',
      args: [7n, { witnesses: [], relayerResolvedArgs: '0x' }],
    }),
    messages,
  };

  it('gives the target the gas that the app asks for', () => {
    for (const call of [ping, consume]) {
      const { payload, terms: built } = buildVanillaRequest(context, call, terms);
      expect(computeTargetGas(getOverheadParams(payload!, built.maxArgsLen), built.maxTotalGasLimit)).toBe(300_000);
    }
  });

  it('leaves room for the longest witnesses by default', () => {
    const { payload, terms: built } = buildVanillaRequest(context, consume, terms);
    const assemble = (maxArgsLen: number) => {
      const path = times(MAX_WITNESS_PATH_LENGTH, () => padHex('0x1', { size: 32 }));
      const witnesses = [{ epoch: 1n, numCheckpointsInEpoch: 1n, leafIndex: 0n, path }];
      const appended = { witnesses, relayerResolvedArgs: Buffer.alloc(0) };
      return assembleTargetArgs(payload!.flags, payload!.fixedArgs, appended, maxArgsLen);
    };
    expect(assemble(built.maxArgsLen)).toHaveLength(built.maxArgsLen);
    expectReason(() => assemble(built.maxArgsLen - 1), 'args_too_long');
  });

  it.each([
    ['execution', { deadline: NOW }, { deadline: NOW + 1n }],
    ['execution', { deadline: NOW + 7n * DAY + 1n }, { deadline: NOW + 7n * DAY }],
    ['latency', { latencyTip: 1n, latencyDeadline: NOW }, { latencyTip: 1n, latencyDeadline: NOW + 1n }],
    ['latency', { latencyTip: 1n, latencyDeadline: NOW + DAY + 1n }, { latencyTip: 1n, latencyDeadline: NOW + DAY }],
  ])('rejects an %s deadline out of the window of the ledger: %p', (_name, invalid, valid) => {
    expectReason(() => buildVanillaRequest(context, ping, { ...terms, ...invalid }), 'deadline_out_of_range');
    expect(() => buildVanillaRequest(context, ping, { ...terms, ...valid })).not.toThrow();
  });

  it('rejects a proof request without a tip or out of the window of the ledger', () => {
    const latencyDeadline = NOW + DAY;
    expect(() => buildProofRequest(context, { latencyTip: 1n, latencyDeadline })).not.toThrow();
    expectReason(() => buildProofRequest(context, { latencyTip: 0n, latencyDeadline }), 'latency_terms_mismatch');
    expectReason(() => buildProofRequest(context, { latencyTip: 0n, latencyDeadline: 0n }), 'invalid_proof_only_terms');
    expectReason(
      () => buildProofRequest(context, { latencyTip: 1n, latencyDeadline: latencyDeadline + 1n }),
      'deadline_out_of_range',
    );
  });

  it('rejects a latency deadline without a tip', () => {
    const latencyDeadline = NOW + HOUR;
    expectReason(() => buildVanillaRequest(context, ping, { ...terms, latencyDeadline }), 'latency_terms_mismatch');
  });

  it('rejects gas that no relayer can send, or that does not cover the initial executor', () => {
    const { targetGas: _targetGas, ...prices } = terms;
    const build = (maxTotalGasLimit: number, executionAuthorityId: number) =>
      buildVanillaRequest(context, ping, { ...prices, maxTotalGasLimit, executionAuthorityId });
    expectReason(
      () => buildVanillaRequest(context, ping, { ...terms, targetGas: 17_000_000 }),
      'outer_gas_limit_too_high',
    );
    expectReason(() => build(17_000_000, 0), 'outer_gas_limit_too_high');
    expectReason(() => build(100_000, 0), 'total_gas_limit_too_low');
    // Nothing is known about the overhead of other executors.
    expect(build(100_000, 1).terms).toMatchObject({ maxTotalGasLimit: 100_000, executionAuthorityId: 1 });
  });

  it('rejects calls that no relayer can execute', () => {
    expectReason(() => buildVanillaRequest(context, { ...ping, target: EthAddress.ZERO }, terms), 'invalid_target');
    expectReason(() => buildVanillaRequest(context, ping, { ...terms, maxArgsLen: 31 }), 'args_too_long');
    expectReason(
      () => buildVanillaRequest(context, ping, { ...terms, maxArgsLen: 65_537 }),
      'max_args_len_out_of_range',
    );
    // Without the empty list for the witnesses.
    expectReason(() => buildVanillaRequest(context, { ...ping, messages }, terms), 'invalid_placeholder');
    const tooManyMessages = times(9, () => messages[0]);
    expectReason(
      () => buildVanillaRequest(context, { ...consume, messages: tooManyMessages }, terms),
      'too_many_messages',
    );
    // The transaction also sends the message of the request.
    const eightMessages = times(8, i => ({ hash: new Fr(i + 1) }));
    const [firstMessage, ...ownMessages] = eightMessages;
    expectReason(
      () => buildVanillaRequest(context, { ...consume, messages: eightMessages }, terms),
      'too_many_messages',
    );
    const earlierMessage = { ...firstMessage, txHash: TxHash.random() };
    expect(() =>
      buildVanillaRequest(context, { ...consume, messages: [earlierMessage, ...ownMessages] }, terms),
    ).not.toThrow();
    for (const invalid of ['0x1122334', '0x112233445g'] as const) {
      expectReason(() => buildVanillaRequest(context, { target, calldata: invalid }, terms), 'invalid_calldata');
    }
    const calldata = concat([swap.calldata.slice(0, 10) as `0x${string}`, padHex('0x', { size: 70_000 })]);
    expectReason(() => buildVanillaRequest(context, { target, calldata }, terms), 'args_too_long');
  });

  it('needs a resolver', () => {
    const call = { ...swap, resolver: EthAddress.fromNumber(10) };
    expect(buildResolverRequest(context, call, resolvedTerms).payload!.handlerData).toEqual(call.resolver.toBuffer());
    expectReason(
      () => buildResolverRequest(context, { ...swap, resolver: EthAddress.ZERO }, resolvedTerms),
      'invalid_handler_data',
    );
  });

  it.each(['', 'http://example.org', 'example.org/path', 'https://', 'https://example.org/a b', '//example.org'])(
    'rejects a URL that is not an absolute HTTPS one: "%s"',
    url => {
      expectReason(() => buildHttpRequest(context, { ...swap, url }, resolvedTerms), 'invalid_handler_data');
      expectReason(() => buildOxideRequest(context, { ...run, fleetUrl: url }, resolvedTerms), 'invalid_handler_data');
    },
  );

  it.each([
    'https://user:password@example.org/v1',
    'https://user@example.org/v1',
    'https://@example.org/v1',
    'https://example.org:8443/v1',
    'https://127.0.0.1/v1',
    'https://2130706433/v1',
    'https://0x7f.1/v1',
    'https://8.8.8.8./v1',
    'https://[::1]/v1',
    'https://[2606:4700::1111]/v1',
  ])('rejects a URL that relayers do not send requests to: "%s"', url => {
    expectReason(() => buildHttpRequest(context, { ...swap, url }, resolvedTerms), 'invalid_handler_data');
    expectReason(() => buildOxideRequest(context, { ...run, fleetUrl: url }, resolvedTerms), 'invalid_handler_data');
  });

  it.each(['https://example.org', 'https://example.org:443/v1', 'https://1.example.org/a@b?c=d@e#f', 'https://7.org1'])(
    'accepts "%s"',
    url => {
      const { payload } = buildHttpRequest(context, { ...swap, url }, resolvedTerms);
      expect(payload!.handlerData.toString()).toBe(url);
    },
  );

  it('commits to the URL of the fleet as it is', () => {
    const build = (fleetUrl: string) => buildOxideRequest(context, { ...run, fleetUrl }, resolvedTerms);
    const urls = ['https://example.org/v1?a=1&b=2', 'https://example.org/v1?b=2&a=1', 'https://EXAMPLE.org/v1?a=1&b=2'];
    const requests = urls.map(build);
    expect(requests.map(({ payload }) => payload!.handlerData.toString())).toEqual(urls);
    expect(new Set(requests.map(({ id }) => id.toString())).size).toBe(urls.length);
  });

  it('needs a message for an Oxide withdrawal', () => {
    const call = { ...swap, fleetUrl: 'https://example.org' };
    expectReason(() => buildOxideRequest(context, call, resolvedTerms), 'invalid_handler_flags');
  });

  describe('withdrawals', () => {
    const withdrawal = { app: context.app, salt: new Fr(6), amount: 100n, recipient: EthAddress.fromNumber(11) };

    it('can finalize one of an earlier transaction', () => {
      const txHash = TxHash.random();
      const { payload } = buildFinalizeWithdrawalRequest(context, withdrawal, terms, { txHash });
      expect(payload!.messages).toEqual([{ hash: expect.any(Fr), txHash }]);
    });

    it.each<[string, object, RelayErrorReason]>([
      ['a zero amount', { amount: 0n }, 'value_out_of_range'],
      ['too high an amount', { amount: 1n << 128n }, 'value_out_of_range'],
      ['no recipient', { recipient: EthAddress.ZERO }, 'invalid_recipient'],
      ['the vault as its recipient', { recipient: context.deployment.vault }, 'invalid_recipient'],
    ])('rejects one with %s, as the ledger does', (_name, overrides, reason) => {
      expectReason(() => buildFinalizeWithdrawalRequest(context, { ...withdrawal, ...overrides }, terms), reason);
    });
  });
});
