import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { bufferToHex } from '@aztec-labs/foundation/string';
import { readTestData, writeTestData } from '@aztec-labs/foundation/testing/files';
import { type Hex, numberToHex } from 'viem';

import { computeRelayDomain } from './commitments.js';
import { computeMaxCost } from './quotes.js';
import { NOIR_PAYLOADS, NOIR_PAYLOADS_DEPLOYMENT } from './test/noir_payloads.js';

type MessageJson = { hash: Hex; index?: string; txHash?: Hex };
type PayloadJson = {
  payloadType: Hex;
  target: Hex;
  selector: Hex;
  flags: Hex;
  fixedArgs: Hex;
  messages: MessageJson[];
  handlerData: Hex;
};
type DeploymentJson = { l1ChainId: string; rollupVersion: string; ledger: Hex; vault: Hex };
type RequestJson = { app: Hex; salt: Hex; terms: Record<string, string>; payload?: PayloadJson };
type RequestCase = {
  name: string;
  deployment: DeploymentJson;
  request: RequestJson;
  expected: Record<string, string>;
};
type WithdrawalCase = {
  name: string;
  deployment: DeploymentJson;
  withdrawal: { app: Hex; salt: Hex; amount: string; recipient: Hex };
  expected: { domain: Hex; withdrawalId: Hex; leaf: Hex };
};
type DebitCase = { name: string; request: RequestJson; expected: { bucket?: string; args: Hex[] } };
type CreditFixtures = {
  secret: Hex;
  secretHash: Hex;
  credits: { name: string; app: Hex; amount: string; expected: { content: Hex } }[];
};
type BoundaryCase = {
  name: string;
  fixedArgsLength: string;
  messageCount: string;
  explicitTxHashCount: string;
  expected: { usedFields: string; bucket: string; payloadSha256: Hex };
};

type OverheadParams = { maxArgsLen: string; fixedArgsLength: string; flags: Hex; messageCount: string };
type QuoteCase = {
  name: string;
  params: OverheadParams;
  expected: { maxTargetArgsLength: string; maxCalldataLength: string; maxOverheadGas: string };
};
type InvalidGasCase = { name: string; reason: string } & (
  | { operation: 'computeMaxOverheadGas'; input: OverheadParams }
  | { operation: 'computeTargetGas' | 'computeGasPayment' }
);

/** A case of the operations that the library rejects too. It has no function for the others. */
type InvalidCase = { name: string; reason: string } & (
  | { operation: 'decodeCore'; input: { words: Hex[] } }
  | { operation: 'validateDispatch'; input: { payload: PayloadJson } }
);

type GasFixtures = { coefficients: Record<string, string>; quotes: QuoteCase[]; invalid: InvalidGasCase[] };

const FIXTURES_DIR = 'yarn-project/relay-lib/fixtures/v1';
// @dependency ../../../noir-projects/noir-contracts/contracts/relay/relay_request_lib/src/test/vectors.nr
const NOIR_FILE = 'noir-projects/noir-contracts/contracts/relay/relay_request_lib/src/test/vectors.nr';
const DEBIT_PREFIX_ARGS = 6;

/** Messages with which the library rejects the parameters of a quote, by reason. */
const QUOTE_REJECTIONS = new Map([
  ['too_many_messages', 'Too many messages'],
  ['unsupported_flags', 'Unsupported flags'],
  ['message_flag_mismatch', 'The witnesses flag does not match the number of messages'],
  ['max_args_len_out_of_range', 'The arguments limit is too high'],
  ['args_too_long', 'The arguments do not fit in their limit'],
]);

/** Messages with which the library rejects packed terms, by reason. The ledger checks what the terms mean. */
const TERMS_REJECTIONS = new Map([['unused_bits_set', 'Unused bits are set in the relay terms']]);

/** Messages with which the library rejects a payload, by reason. It leaves the rest to who builds the call. */
const PAYLOAD_REJECTIONS = new Map([
  ['zero_payload_type', 'Payload type cannot be zero'],
  ['too_many_messages', 'Too many messages'],
]);

const readFixtures = (name: string) => JSON.parse(readTestData(`${FIXTURES_DIR}/${name}.json`).toString());

const byteCount = (hex: Hex) => hex.length / 2 - 1;
const bytes = (hex: Hex) => `[${(hex.slice(2).match(/../g) ?? []).map(byte => `0x${byte}`).join(', ')}]`;
const address = (hex: Hex) => `AztecAddress::from_field(${hex})`;
const ethAddress = (hex: Hex) => `EthAddress::from_field(${hex})`;
const option = (value: string | undefined) => (value === undefined ? 'Option::none()' : `Option::some(${value})`);
const snakeCase = (name: string) => name.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);

const generics = (payload: PayloadJson | undefined) =>
  payload ? [byteCount(payload.fixedArgs), payload.messages.length, byteCount(payload.handlerData)] : [0, 0, 0];

const struct = (name: string, fields: Record<string, string>) =>
  `${name} { ${Object.entries(fields)
    .map(([field, value]) => `${snakeCase(field)}: ${value}`)
    .join(', ')} }`;

const renderMessage = ({ hash, index, txHash }: MessageJson) =>
  struct('MessageReference', { hash, index: option(index), txHash: option(txHash) });

const renderDeployment = ({ l1ChainId, rollupVersion, ledger, vault }: DeploymentJson) =>
  struct('RelayDeployment', { l1ChainId, rollupVersion, ledger: address(ledger), vault: ethAddress(vault) });

const renderPayload = (payload: PayloadJson) =>
  struct('RelayPayload', {
    payloadType: payload.payloadType,
    target: ethAddress(payload.target),
    selector: payload.selector,
    flags: payload.flags,
    fixedArgs: bytes(payload.fixedArgs),
    messages: `[${payload.messages.map(renderMessage).join(', ')}]`,
    handlerData: bytes(payload.handlerData),
  });

const renderRequest = ({ app, salt, terms, payload }: RequestJson) => ({
  app: address(app),
  salt,
  terms: struct('RelayTerms', terms),
  payload: option(payload && renderPayload(payload)),
});

/** Renders a function that returns a vector. */
const renderVectorFunction = (name: string, type: string, fields: Record<string, string>) =>
  `
    pub fn ${name}() -> ${type} {
        // noir-fmt:ignore
        ${type.split('<')[0]} {
${Object.entries(fields)
  .map(([field, value]) => `            ${snakeCase(field)}: ${value},\n`)
  .join('')}        }
    }
`;

/** Renders a function that returns a vector, and the test that checks the vector against the library. */
const renderVector = (name: string, type: string, fields: Record<string, string>, check: string) =>
  `${renderVectorFunction(name, type, fields)}
    #[test]
    unconstrained fn reproduces_${name}() {
        ${check}(${name}());
    }
`;

function renderRequestVector({ name, deployment, request, expected }: RequestCase) {
  return renderVector(
    name,
    `RequestVector<${generics(request.payload).join(', ')}>`,
    {
      deployment: renderDeployment(deployment),
      ...renderRequest(request),
      domain: expected.domain,
      a: expected.a,
      b: expected.b,
      reservation: expected.reservation,
      payloadHash: expected.payloadHash,
      requestId: expected.requestId,
      leaf: expected.leaf,
    },
    'check_request',
  );
}

function renderWithdrawalVector({ name, deployment, withdrawal, expected }: WithdrawalCase) {
  const { app, salt, amount, recipient } = withdrawal;
  return renderVector(
    name,
    'WithdrawalVector',
    {
      deployment: renderDeployment(deployment),
      withdrawal: struct('RelayWithdrawal', { app: address(app), salt, amount, recipient: ethAddress(recipient) }),
      domain: expected.domain,
      withdrawalId: expected.withdrawalId,
      leaf: expected.leaf,
    },
    'check_withdrawal',
  );
}

function renderDebitVector({ name, request, expected }: DebitCase) {
  return renderVector(
    name,
    `DebitVector<${[...generics(request.payload), expected.bucket ?? 0].join(', ')}>`,
    {
      ...renderRequest(request),
      prefix: `[${expected.args.slice(0, DEBIT_PREFIX_ARGS).join(', ')}]`,
      payloadFields: `[${expected.args.slice(DEBIT_PREFIX_ARGS).join(', ')}]`,
    },
    'check_debit',
  );
}

function renderBoundary({ name, fixedArgsLength, messageCount, explicitTxHashCount, expected }: BoundaryCase) {
  // The library compares hashes truncated to a field, which drops the last byte.
  const encodingHash = `0x00${expected.payloadSha256.slice(2, -2)}`;
  return `
    #[test]
    unconstrained fn reproduces_${name}() {
        check_boundary::<${fixedArgsLength}, ${messageCount}, ${expected.bucket}>(
            ${explicitTxHashCount},
            ${expected.usedFields},
            ${encodingHash},
        );
    }
`;
}

function renderCredits({ secret, secretHash, credits }: CreditFixtures) {
  return `
    pub global SECRET: Field = ${secret};
    pub global SECRET_HASH: Field = ${secretHash};
${credits
  .map(({ name, app, amount, expected }) =>
    renderVectorFunction(name, 'CreditVector', { app: address(app), amount, content: expected.content }),
  )
  .join('')}
    pub fn all() -> [CreditVector; ${credits.length}] {
        [${credits.map(({ name }) => `${name}()`).join(', ')}]
    }
`;
}

/** The library only computes the maximum overhead, which does not depend on what has to be left before the call. */
const COEFFICIENTS_NOT_IN_NOIR = ['callGas', 'finishGas'];

const renderCoefficients = (coefficients: Record<string, string>) => `
    #[test]
    unconstrained fn has_the_shared_coefficients() {
${Object.entries(coefficients)
  .filter(([name]) => !COEFFICIENTS_NOT_IN_NOIR.includes(name))
  .map(([name, value]) => `        assert_eq(coefficients::${snakeCase(name).toUpperCase()}, ${value});\n`)
  .join('')}    }
`;

const renderOverheadParams = ({ maxArgsLen, fixedArgsLength, flags, messageCount }: OverheadParams) =>
  [maxArgsLen, fixedArgsLength, flags, messageCount].join(', ');

const renderQuote = ({ name, params, expected }: QuoteCase) => `
    #[test]
    unconstrained fn quotes_${name}() {
        let params = (${renderOverheadParams(params)});
        check_quote(params, (${expected.maxTargetArgsLength}, ${expected.maxCalldataLength}), ${expected.maxOverheadGas});
    }
`;

/** The library only computes the maximum overhead, so it has no other gas operations to reject. */
const renderInvalidQuote = (testCase: InvalidGasCase) =>
  testCase.operation !== 'computeMaxOverheadGas'
    ? ''
    : `
    #[test(should_fail_with = "${QUOTE_REJECTIONS.get(testCase.reason)}")]
    unconstrained fn rejects_${testCase.name}() {
        let _ = max_overhead_gas(${renderOverheadParams(testCase.input)});
    }
`;

const renderRejection = (name: string, message: string, expression: string) => `
    #[test(should_fail_with = "${message}")]
    fn rejects_${name}() {
        // noir-fmt:ignore
        let _ = ${expression};
    }
`;

function renderInvalidCase(testCase: InvalidCase) {
  if (testCase.operation === 'decodeCore') {
    const [a, b] = testCase.input.words.slice(-2);
    const message = TERMS_REJECTIONS.get(testCase.reason);
    // Noir cannot even write a word that is not a field.
    const isWritable = [a, b].every(word => BigInt(word) < Fr.MODULUS);
    return message && isWritable ? renderRejection(testCase.name, message, `RelayTerms::unpack(${a}, ${b})`) : '';
  }
  if (testCase.operation === 'validateDispatch') {
    const payload = renderPayload(testCase.input.payload);
    const message = PAYLOAD_REJECTIONS.get(testCase.reason);
    // The library checks the size of the bucket after the payload, so any size works.
    return message ? renderRejection(testCase.name, message, `${payload}.encode::<16>()`) : '';
  }
  return '';
}

/** Renders a request from a builder, and the test that creates its payload with a constructor of the library. */
function renderBuiltRequest({ name, request, expression }: (typeof NOIR_PAYLOADS)[number]) {
  const { id, core, terms, messageHash } = request;
  const { payloadType, target, selector, flags, fixedArgs, messages, handlerData } = request.payload!;
  const { l1ChainId, rollupVersion, ledger, vault } = NOIR_PAYLOADS_DEPLOYMENT;
  const payload = {
    payloadType: numberToHex(payloadType),
    target: target.toString(),
    selector: numberToHex(selector),
    flags: numberToHex(flags),
    fixedArgs: bufferToHex(fixedArgs),
    messages: messages.map(({ hash, index, txHash }) => ({
      hash: hash.toString(),
      index: index?.toString(),
      txHash: txHash?.toString(),
    })),
    handlerData: bufferToHex(handlerData),
  };
  const vector = renderVectorFunction(name, `RequestVector<${generics(payload).join(', ')}>`, {
    deployment: renderDeployment({
      l1ChainId: l1ChainId.toString(),
      rollupVersion: rollupVersion.toString(),
      ledger: ledger.toString(),
      vault: vault.toString(),
    }),
    ...renderRequest({
      app: core.app.toString(),
      salt: core.salt.toString(),
      terms: Object.fromEntries(Object.entries(terms).map(([term, value]) => [term, value.toString()])),
      payload,
    }),
    domain: computeRelayDomain(NOIR_PAYLOADS_DEPLOYMENT).toString(),
    a: core.a.toString(),
    b: core.b.toString(),
    reservation: computeMaxCost(terms).total.toString(),
    payloadHash: core.payloadHash.toString(),
    requestId: id.toString(),
    leaf: messageHash.toString(),
  }).replace('pub fn', 'fn');
  return `${vector}
    #[test]
    unconstrained fn creates_${name}() {
        // noir-fmt:ignore
        let payload = ${expression};
        check_built_request(payload, ${name}());
    }
`;
}

function renderNoirVectors() {
  const requests: RequestCase[] = [...readFixtures('spec_vectors').requests, ...readFixtures('requests').requests];
  const withdrawals: WithdrawalCase[] = ['spec_vectors', 'requests'].flatMap(name => readFixtures(name).withdrawals);
  const { calls, bucketBoundaries }: { calls: DebitCase[]; bucketBoundaries: BoundaryCase[] } =
    readFixtures('debit_calls');
  const { coefficients, quotes, invalid }: GasFixtures = readFixtures('gas');
  const { cases }: { cases: InvalidCase[] } = readFixtures('invalid_cases');
  return `// DO NOT EDIT. Generated from yarn-project/relay-lib/fixtures/v1, see the README there.

/// Requests with their commitments.
pub mod requests {
    use crate::{
        payload::{MessageReference, RelayPayload},
        request::RelayDeployment,
        terms::RelayTerms,
        test::{check_request, RequestVector},
    };
    use aztec::protocol::{address::{AztecAddress, EthAddress}, traits::FromField};
${requests.map(renderRequestVector).join('')}}

/// Requests from the TypeScript builders, whose payloads the constructors of the library have to create too.
mod built_requests {
    use crate::{
        payload::{EXPOSE_CONTEXT_FLAG, MessageReference, RelayPayload, REQUIRE_PROVEN_FLAG},
        request::RelayDeployment,
        terms::RelayTerms,
        test::{check_built_request, RequestVector},
        withdrawal::RelayWithdrawal,
    };
    use aztec::protocol::{address::{AztecAddress, EthAddress}, traits::FromField};
${NOIR_PAYLOADS.map(renderBuiltRequest).join('')}}

/// Withdrawals with their commitments.
pub mod withdrawals {
    use crate::{request::RelayDeployment, test::{check_withdrawal, WithdrawalVector}, withdrawal::RelayWithdrawal};
    use aztec::protocol::{address::{AztecAddress, EthAddress}, traits::FromField};
${withdrawals.map(renderWithdrawalVector).join('')}}

/// Requests with the arguments of the public call that debits the app.
pub mod debit_calls {
    use crate::{payload::{MessageReference, RelayPayload}, terms::RelayTerms, test::{check_debit, DebitVector}};
    use aztec::protocol::{address::{AztecAddress, EthAddress}, traits::FromField};
${calls.map(renderDebitVector).join('')}}

/// Messages that credit an app. The library does not use them: they are for the tests of the ledger.
pub mod credits {
    use crate::test::CreditVector;
    use aztec::protocol::{address::AztecAddress, traits::FromField};
${renderCredits(readFixtures('credits'))}}

/// Payloads at the limits of each bucket.
mod bucket_boundaries {
    use crate::test::check_boundary;
${bucketBoundaries.map(renderBoundary).join('')}}

/// Terms and payloads that the library rejects.
mod invalid_cases {
    use crate::{payload::{MessageReference, RelayPayload}, terms::RelayTerms};
    use aztec::protocol::{address::EthAddress, traits::FromField};
${cases.map(renderInvalidCase).join('')}}

/// Overhead of the executor for the parameters of a request.
mod gas {
    use crate::{gas::{coefficients, max_overhead_gas}, test::check_quote};
${renderCoefficients(coefficients)}${quotes.map(renderQuote).join('')}${invalid.map(renderInvalidQuote).join('')}}
`;
}

describe('Noir vectors', () => {
  it('match the fixtures', () => {
    const rendered = renderNoirVectors();
    writeTestData(NOIR_FILE, rendered);
    expect(readTestData(NOIR_FILE).toString()).toEqual(rendered);
  });
});
