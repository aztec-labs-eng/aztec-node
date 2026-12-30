import { MAX_BLOCKS_PER_CHECKPOINT, MAX_L2_TO_L1_MSGS_PER_TX, OUT_HASH_TREE_HEIGHT } from '@aztec-labs/constants';
import { sum } from '@aztec-labs/foundation/collection';
import { readTestData, updateInlineTestData, writeTestData } from '@aztec-labs/foundation/testing/files';
import { MAX_TXS_PER_CHECKPOINT } from '@aztec-labs/stdlib/deserialization';
import { type Hex, hexToNumber, size } from 'viem';

import type { RelayTerms } from './core.js';
import type { RelayErrorReason } from './errors.js';
import {
  MAX_OUTER_GAS_LIMIT,
  type OverheadParams,
  assertOuterGasLimit,
  computeExecutionSizeBounds,
  computeGasPayment,
  computeMaxOverheadGas,
  computeMaxTotalGasLimit,
  computeReimbursableGas,
  computeRequiredGasLimit,
  computeTargetGas,
} from './gas.js';
import { EXECUTOR_GAS_COEFFICIENTS, MARGINAL_SETTLEMENT_GAS, SETTLEMENT_GAS_COEFFICIENTS } from './gas_coefficients.js';
import { computeCost } from './quotes.js';
import { MAX_WITNESS_PATH_LENGTH, MIN_WITNESS_PATH_LENGTH } from './witness.js';

type Case<Expected = Record<string, string>> = { name: string; description: string; expected: Expected };
type ParamsJson = { maxArgsLen: string; fixedArgsLength: string; flags: Hex; messageCount: string };
type QuoteCase = Case & { params: ParamsJson; targetGas: string };
type SectionCase = Case<unknown> & { gasBefore: string; gasAfter: string };
type ChargeJson = { maxTotalGasLimit: string; calldataLength: string; measuredGas: string };
type PaymentJson = {
  reimbursableGas: string;
  gasPrice: string;
  baseFee: string;
  ethPerFeeAsset: string;
  maxAztecPerGas: string;
  maxPriorityAztecPerGas: string;
};
type OutcomeJson = {
  maxTotalGasLimit: string;
  maxAztecPerGas: string;
  relayTip: string;
  latencyTip: string;
  /** Absent if nobody executed the request. */
  gasPayment?: string;
  isLatencyTipEarned: boolean;
};
type InvalidCase = { name: string; description: string; operation: string; input: never; reason: RelayErrorReason };
type GasFixtures = {
  schemaVersion: number;
  description: string;
  coefficients: Record<string, string>;
  quotes: QuoteCase[];
  sections: SectionCase[];
  charges: (Case & ChargeJson)[];
  payments: (Case & PaymentJson)[];
  marginalSettlementGas: string;
  settlementCoefficients: Record<string, string>;
  outcomes: (Case & OutcomeJson)[];
  invalid: InvalidCase[];
};
type ExecuteCase = {
  name: string;
  request: { terms: { maxArgsLen: string }; payload: { flags: Hex; fixedArgs: Hex; messages: unknown[] } };
  expected: { executeCalldata: Hex; targetArgsLength: string };
};

const FIXTURES_DIR = 'yarn-project/relay-lib/fixtures/v1';
// @dependency ../../../l1-contracts/src/relay/libraries/RelayGasCoefficients.sol
const SOLIDITY_COEFFICIENTS_FILE = 'l1-contracts/src/relay/libraries/RelayGasCoefficients.sol';
// @dependency ../../../noir-projects/noir-contracts/contracts/relay/relay_request_lib/src/gas/coefficients.nr
const NOIR_COEFFICIENTS_FILE = 'noir-projects/noir-contracts/contracts/relay/relay_request_lib/src/gas/coefficients.nr';
const NOIR_EXCLUDED_COEFFICIENTS = new Set(['callGas', 'finishGas']);
const NOIR_GAS_COEFFICIENTS = Object.fromEntries(
  Object.entries(EXECUTOR_GAS_COEFFICIENTS).filter(([name]) => !NOIR_EXCLUDED_COEFFICIENTS.has(name)),
);

const readFixtures = (name: string) => JSON.parse(readTestData(`${FIXTURES_DIR}/${name}.json`).toString());

const fixtures: GasFixtures = readFixtures('gas');
const executeCalls: { calls: ExecuteCase[] } = readFixtures('execute_calls');

const parseParams = (json: ParamsJson): OverheadParams => ({
  maxArgsLen: Number(json.maxArgsLen),
  fixedArgsLength: Number(json.fixedArgsLength),
  flags: hexToNumber(json.flags),
  messageCount: Number(json.messageCount),
});

const toStrings = (values: Record<string, number | bigint>) =>
  Object.fromEntries(Object.entries(values).map(([name, value]) => [name, value.toString()]));

function computeQuote({ params: json, targetGas }: Pick<QuoteCase, 'params' | 'targetGas'>) {
  const params = parseParams(json);
  const { maxTargetArgsLength, maxCalldataLength } = computeExecutionSizeBounds(params);
  return {
    maxTargetArgsLength: maxTargetArgsLength.toString(),
    maxCalldataLength: maxCalldataLength.toString(),
    maxOverheadGas: computeMaxOverheadGas(params).toString(),
    maxTotalGasLimit: computeMaxTotalGasLimit(params, Number(targetGas)).toString(),
  };
}

const computeCharge = ({ maxTotalGasLimit, calldataLength, measuredGas }: ChargeJson) => ({
  reimbursableGas: computeReimbursableGas({
    maxTotalGasLimit: Number(maxTotalGasLimit),
    calldataLength: Number(calldataLength),
    measuredGas: Number(measuredGas),
  }).toString(),
});

const computePayment = (json: PaymentJson) => ({
  gasPayment: computeGasPayment({
    reimbursableGas: Number(json.reimbursableGas),
    gasPrice: BigInt(json.gasPrice),
    baseFee: BigInt(json.baseFee),
    ethPerFeeAsset: BigInt(json.ethPerFeeAsset),
    maxAztecPerGas: BigInt(json.maxAztecPerGas),
    maxPriorityAztecPerGas: BigInt(json.maxPriorityAztecPerGas),
  }).toString(),
});

function computeOutcome({ gasPayment, isLatencyTipEarned, ...json }: OutcomeJson) {
  const terms: RelayTerms = {
    maxTotalGasLimit: Number(json.maxTotalGasLimit),
    maxArgsLen: 0,
    maxAztecPerGas: BigInt(json.maxAztecPerGas),
    maxPriorityAztecPerGas: 0n,
    executionAuthorityId: 0,
    relayTip: BigInt(json.relayTip),
    deadline: 1n,
    latencyTip: BigInt(json.latencyTip),
    latencyDeadline: 1n,
  };
  const outcome = { isLatencyTipEarned, gasPayment: gasPayment === undefined ? undefined : BigInt(gasPayment) };
  return toStrings(computeCost(terms, outcome));
}

const update = <T, E>(cases: T[], compute: (testCase: T) => E) =>
  cases.map(testCase => ({ ...testCase, expected: compute(testCase) }));

const expectReason = (fn: () => unknown, reason: RelayErrorReason) =>
  expect(fn).toThrow(expect.objectContaining({ name: 'RelayCodecError', reason }));

function syncCoefficients(file: string, coefficients: Record<string, number>) {
  const constants = Object.entries(coefficients).map(
    ([key, value]) => [key.replace(/[A-Z]/g, letter => '_' + letter).toUpperCase(), value] as const,
  );
  for (const [name, value] of constants) {
    const formatted =
      file.endsWith('.sol') && value < 10_000 ? String(value) : value.toLocaleString('en-US').replaceAll(',', '_');
    updateInlineTestData(file, name, formatted);
  }
  const source = readTestData(file).toString();
  for (const [name, value] of constants) {
    const declaration = new RegExp(`\\b${name}\\b[^=;]*=\\s*([0-9_]+);`);
    expect(source.match(declaration)?.[1].replaceAll('_', '')).toBe(String(value));
  }
}

describe('gas', () => {
  const params: OverheadParams = { maxArgsLen: 4096, fixedArgsLength: 160, flags: 1, messageCount: 1 };

  describe('fixtures', () => {
    // Runs with AZTEC_GENERATE_TEST_DATA=1 to update gas.json and the shared Solidity and Noir constants.
    beforeAll(() => {
      const updated = {
        ...fixtures,
        coefficients: toStrings(EXECUTOR_GAS_COEFFICIENTS),
        quotes: update(fixtures.quotes, computeQuote),
        charges: update(fixtures.charges, computeCharge),
        payments: update(fixtures.payments, computePayment),
        marginalSettlementGas: MARGINAL_SETTLEMENT_GAS.toString(),
        settlementCoefficients: toStrings(SETTLEMENT_GAS_COEFFICIENTS),
        outcomes: update(fixtures.outcomes, computeOutcome),
      };
      writeTestData(`${FIXTURES_DIR}/gas.json`, JSON.stringify(updated, null, 2) + '\n');
    });

    it('have the coefficients of the executor and of settlements', () => {
      expect(toStrings(EXECUTOR_GAS_COEFFICIENTS)).toEqual(fixtures.coefficients);
      expect(MARGINAL_SETTLEMENT_GAS.toString()).toEqual(fixtures.marginalSettlementGas);
      expect(toStrings(SETTLEMENT_GAS_COEFFICIENTS)).toEqual(fixtures.settlementCoefficients);
    });

    it('match the Solidity and Noir gas coefficients', () => {
      syncCoefficients(SOLIDITY_COEFFICIENTS_FILE, EXECUTOR_GAS_COEFFICIENTS);
      syncCoefficients(NOIR_COEFFICIENTS_FILE, NOIR_GAS_COEFFICIENTS);
    });

    it.each(fixtures.quotes)('quotes $name', testCase => {
      expect(computeQuote(testCase)).toEqual(testCase.expected);
    });

    it.each(fixtures.charges)('charges $name', testCase => {
      expect(computeCharge(testCase)).toEqual(testCase.expected);
    });

    it.each(fixtures.payments)('converts $name', testCase => {
      expect(computePayment(testCase)).toEqual(testCase.expected);
    });

    it.each(fixtures.outcomes)('split the reservation of $name', testCase => {
      expect(computeOutcome(testCase)).toEqual(testCase.expected);
    });

    it.each(fixtures.invalid)('rejects $name in $operation', ({ operation, input, reason }) => {
      const operations: Record<string, (input: never) => unknown> = {
        computeMaxOverheadGas: (json: ParamsJson) => computeMaxOverheadGas(parseParams(json)),
        computeTargetGas: ({ params, maxTotalGasLimit }: { params: ParamsJson; maxTotalGasLimit: string }) =>
          computeTargetGas(parseParams(params), Number(maxTotalGasLimit)),
        computeGasPayment: computePayment,
      };
      expectReason(() => operations[operation](input), reason);
    });
  });

  it('bounds the paths of an application witness, and adds the one of the request only to the calldata', () => {
    const bounds = computeExecutionSizeBounds(params);
    expect(bounds).toEqual({ maxTargetArgsLength: 1280, maxCalldataLength: 1668 });
    expect(computeExecutionSizeBounds({ ...params, flags: 9 })).toEqual({
      maxTargetArgsLength: bounds.maxTargetArgsLength,
      maxCalldataLength: bounds.maxCalldataLength + 928,
    });
  });

  it.each(executeCalls.calls)('bounds the encoded call of $name', ({ request, expected }) => {
    const { flags, fixedArgs, messages } = request.payload;
    const bounds = computeExecutionSizeBounds({
      maxArgsLen: Number(request.terms.maxArgsLen),
      fixedArgsLength: size(fixedArgs),
      flags: hexToNumber(flags),
      messageCount: messages.length,
    });
    expect(size(expected.executeCalldata)).toBeLessThanOrEqual(bounds.maxCalldataLength);
    expect(Number(expected.targetArgsLength)).toBeLessThanOrEqual(bounds.maxTargetArgsLength);
  });

  it('accepts the paths of every message that a node can include', () => {
    // The paths in the trees of a transaction, a block and a checkpoint are shorter if there are fewer leaves, or empty.
    // The tree of an epoch always has all its levels.
    const leaves = [MAX_L2_TO_L1_MSGS_PER_TX, MAX_TXS_PER_CHECKPOINT, MAX_BLOCKS_PER_CHECKPOINT];
    const longestPath = OUT_HASH_TREE_HEIGHT + sum(leaves.map(count => Math.ceil(Math.log2(count))));
    expect(longestPath).toBeLessThanOrEqual(MAX_WITNESS_PATH_LENGTH);
    expect(OUT_HASH_TREE_HEIGHT).toBeGreaterThanOrEqual(MIN_WITNESS_PATH_LENGTH);
  });

  it('gives the target the gas that the app asked for', () => {
    for (const targetGas of [0, 1, 300_000]) {
      expect(computeTargetGas(params, computeMaxTotalGasLimit(params, targetGas))).toBe(targetGas);
    }
    expectReason(() => computeTargetGas(params, computeMaxOverheadGas(params) - 1), 'total_gas_limit_too_low');
  });

  it('rejects a target gas whose total does not fit in the request', () => {
    const tooMuchGas = 2 ** 32 - computeMaxOverheadGas(params);
    expectReason(() => computeMaxTotalGasLimit(params, tooMuchGas), 'value_out_of_range');
  });

  it.each<[string, Partial<OverheadParams>]>([
    ['a short call', {}],
    ['long arguments', { maxArgsLen: 65_536, flags: 2, messageCount: 0 }],
    ['all flags and messages', { maxArgsLen: 65_536, flags: 15, messageCount: 8 }],
  ])('rejects a target gas that no transaction can carry with %s', (_name, overrides) => {
    const request = { ...params, ...overrides };
    const fits = (targetGas: number) => {
      const maxTotalGasLimit = computeMaxOverheadGas(request) + targetGas;
      return computeRequiredGasLimit(request, maxTotalGasLimit) <= MAX_OUTER_GAS_LIMIT;
    };
    let [mostTargetGas, tooMuchGas] = [0, Number(MAX_OUTER_GAS_LIMIT)];
    expect([fits(mostTargetGas), fits(tooMuchGas)]).toEqual([true, false]);
    while (tooMuchGas - mostTargetGas > 1) {
      const middle = Math.floor((mostTargetGas + tooMuchGas) / 2);
      [mostTargetGas, tooMuchGas] = fits(middle) ? [middle, tooMuchGas] : [mostTargetGas, middle];
    }

    expect(computeTargetGas(request, computeMaxTotalGasLimit(request, mostTargetGas))).toBe(mostTargetGas);
    expectReason(() => computeMaxTotalGasLimit(request, tooMuchGas), 'outer_gas_limit_too_high');
    // Besides the calldata, the transaction has to leave 1/63 of what the target gets.
    const { maxCalldataLength } = computeExecutionSizeBounds(request);
    expect(mostTargetGas).toBeLessThan(((Number(MAX_OUTER_GAS_LIMIT) - 21_000 - 16 * maxCalldataLength) * 63) / 64);
  });

  it('never charges more than the total, which covers a target that takes all its gas', () => {
    const targetGas = 300_000;
    const maxTotalGasLimit = computeMaxTotalGasLimit(params, targetGas);
    const { maxCalldataLength: calldataLength } = computeExecutionSizeBounds(params);
    const charge = (measuredGas: number) => computeReimbursableGas({ maxTotalGasLimit, calldataLength, measuredGas });
    expect(charge(targetGas)).toBeGreaterThan(targetGas);
    expect(charge(targetGas)).toBeLessThan(maxTotalGasLimit);
    expect(charge(maxTotalGasLimit)).toBe(maxTotalGasLimit);
  });

  it.each<Partial<OverheadParams>>([
    { maxArgsLen: 4096.5 },
    { fixedArgsLength: -1 },
    { flags: 0.5 },
    { messageCount: Number.NaN },
  ])('rejects parameters that are not unsigned integers: %p', overrides => {
    expectReason(() => computeMaxOverheadGas({ ...params, ...overrides }), 'value_out_of_range');
  });

  it('rejects signed gas limits above 2^24', () => {
    expect(() => assertOuterGasLimit(16_777_216n)).not.toThrow();
    expectReason(() => assertOuterGasLimit(16_777_217n), 'outer_gas_limit_too_high');
  });
});
