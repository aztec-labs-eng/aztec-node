import { times } from '@aztec-labs/foundation/collection';
import { sha256 } from '@aztec-labs/foundation/crypto/sha256';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { bufferToHex, hexToBuffer } from '@aztec-labs/foundation/string';
import { readTestData, writeTestData } from '@aztec-labs/foundation/testing/files';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { computeSecretHash } from '@aztec-labs/stdlib/hash';
import { TxHash } from '@aztec-labs/stdlib/tx';
import { Buffer } from 'buffer';
import { type Abi, type Hex, hexToNumber, toEventSelector, toFunctionSelector } from 'viem';

import { RELAY_EXECUTOR_ABI, RELAY_EXECUTOR_METADATA_ABI, RELAY_RESOLVER_ABI, RELAY_VAULT_ABI } from './abi.js';
import {
  CREDIT_SECRET,
  type RelayDeployment,
  computeCreditContent,
  computeLedgerMessageLeaf,
  computeRelayDomain,
  computeRelayRequestId,
  computeWithdrawalDomain,
  computeWithdrawalId,
} from './commitments.js';
import {
  type RelayCore,
  type RelayTerms,
  computeReservation,
  getRelayMode,
  packRelayTerms,
  relayCoreFromAbi,
  unpackRelayTerms,
} from './core.js';
import { decodeDebitArgs, encodeDebitArgs } from './debit_call.js';
import { RelayCodecError } from './errors.js';
import { type RelayerInputs, buildRelayCall, encodeExecuteCalldata } from './executor.js';
import {
  type ExecutionPayload,
  computePayloadDigests,
  computePayloadHash,
  getRelayDescriptor,
  relayDescriptorToField,
  validateDispatch,
} from './payload.js';
import {
  countPayloadFields,
  decodeExecutionPayload,
  decodeRequestPayload,
  encodeExecutionPayload,
} from './payload_stream.js';
import { type MessageReference, resolveMessageReferences } from './references.js';
import { assembleTargetArgs, splitTargetCalldata } from './target_args.js';
import { type OutboxWitness, packWitness, packWitnesses, unpackWitnesses } from './witness.js';

type DeploymentJson = { l1ChainId: string; rollupVersion: string; ledger: Hex; vault: Hex };
type TermsJson = Record<keyof RelayTerms, string>;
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
type TxMessagesJson = { txHash: Hex; messages: Hex[] };
type RequestJson = { app: Hex; salt: Hex; terms: TermsJson; payload?: PayloadJson };
type WitnessJson = { epoch: string; numCheckpointsInEpoch: string; leafIndex: string; path: Hex[] };
type RelayerInputsJson = { witnesses: WitnessJson[]; relayerResolvedArgs?: Hex; requestWitness?: WitnessJson };

type Case = { name: string; description: string };
type RequestCase = Case & { deployment: DeploymentJson; request: RequestJson; expected: Record<string, string> };
type WithdrawalCase = Case & {
  deployment: DeploymentJson;
  withdrawal: { app: Hex; salt: Hex; amount: string; recipient: Hex };
  expected: Record<string, string>;
};
type CreditCase = Case & { app: Hex; amount: string; expected: { content: Hex } };
type DebitCase = Case & { request: RequestJson; expected: { args: Hex[] } & Record<string, unknown> };
type BoundaryCase = {
  name: string;
  fixedArgsLength: string;
  messageCount: string;
  explicitTxHashCount: string;
  expected: Record<string, string>;
};
type ExecuteCase = Case & {
  targetSignature: string;
  placeholderCalldata: Hex;
  request: RequestJson;
  relayerInputs: RelayerInputsJson;
  payee: Hex;
  expected: Record<string, string>;
};
type InvalidCase = Case & { operation: string; input: never; reason: string };
type SelectorEntry = { contract: string; type: string; signature: string; selector: Hex };

const FIXTURES_DIR = 'yarn-project/relay-lib/fixtures/v1';

const readFixtures = (name: string) => JSON.parse(readTestData(`${FIXTURES_DIR}/${name}.json`).toString());

const specVectors: { requests: RequestCase[]; withdrawals: WithdrawalCase[] } = readFixtures('spec_vectors');
const requests: { requests: RequestCase[]; withdrawals: WithdrawalCase[] } = readFixtures('requests');
const credits: { secret: Hex; secretHash: Hex; credits: CreditCase[] } = readFixtures('credits');
const debitCalls: { calls: DebitCase[]; bucketBoundaries: BoundaryCase[] } = readFixtures('debit_calls');
const executeCalls: { calls: ExecuteCase[] } = readFixtures('execute_calls');
const invalidCases: { cases: InvalidCase[] } = readFixtures('invalid_cases');
const selectors: { entries: SelectorEntry[] } = readFixtures('abi_selectors');

const parseField = (hex: Hex) => Fr.fromHexString(hex);
const parseApp = (hex: Hex) => AztecAddress.fromFieldUnsafe(parseField(hex));
const parseFields = (fields: Hex[]) => fields.map(parseField);

const parseDeployment = (json: DeploymentJson): RelayDeployment => ({
  l1ChainId: Number(json.l1ChainId),
  rollupVersion: Number(json.rollupVersion),
  ledger: parseApp(json.ledger),
  vault: EthAddress.fromString(json.vault),
});

const parseTerms = (json: TermsJson): RelayTerms => ({
  maxTotalGasLimit: Number(json.maxTotalGasLimit),
  maxArgsLen: Number(json.maxArgsLen),
  maxAztecPerGas: BigInt(json.maxAztecPerGas),
  maxPriorityAztecPerGas: BigInt(json.maxPriorityAztecPerGas),
  executionAuthorityId: Number(json.executionAuthorityId),
  relayTip: BigInt(json.relayTip),
  deadline: BigInt(json.deadline),
  latencyTip: BigInt(json.latencyTip),
  latencyDeadline: BigInt(json.latencyDeadline),
});

const parseMessage = ({ hash, index, txHash }: MessageJson): MessageReference => ({
  hash: parseField(hash),
  ...(index !== undefined && { index: Number(index) }),
  ...(txHash !== undefined && { txHash: TxHash.fromString(txHash) }),
});

const parsePayload = (json: PayloadJson): ExecutionPayload => ({
  payloadType: hexToNumber(json.payloadType),
  target: EthAddress.fromString(json.target),
  selector: hexToNumber(json.selector),
  flags: hexToNumber(json.flags),
  fixedArgs: hexToBuffer(json.fixedArgs),
  messages: json.messages.map(parseMessage),
  handlerData: hexToBuffer(json.handlerData),
});

const parseRequest = (json: RequestJson): { core: RelayCore; payload: ExecutionPayload | undefined } => {
  const payload = json.payload && parsePayload(json.payload);
  const payloadHash = payload ? computePayloadHash(payload) : Fr.ZERO;
  const words = packRelayTerms(parseTerms(json.terms));
  return { core: { app: parseApp(json.app), salt: parseField(json.salt), payloadHash, ...words }, payload };
};

const parseCoreWords = ([app, salt, payloadHash, a, b]: Hex[]) =>
  relayCoreFromAbi({ app, salt, payloadHash, a: BigInt(a), b: BigInt(b) });

const parseWitness = (json: WitnessJson): OutboxWitness => ({
  epoch: BigInt(json.epoch),
  numCheckpointsInEpoch: BigInt(json.numCheckpointsInEpoch),
  leafIndex: BigInt(json.leafIndex),
  path: json.path,
});

const parseRelayerInputs = (json: RelayerInputsJson): RelayerInputs => ({
  witnesses: json.witnesses.map(parseWitness),
  relayerResolvedArgs: json.relayerResolvedArgs === undefined ? undefined : hexToBuffer(json.relayerResolvedArgs),
  requestWitness: json.requestWitness && parseWitness(json.requestWitness),
});

const wordHex = (word: bigint) => new Fr(word).toString();

/** Returns the reason for which a function rejects its input. Any error other than ours fails the test. */
function rejectionReason(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof RelayCodecError) {
      return err.reason;
    }
    throw err;
  }
  return 'accepted';
}

function computeRequest({ deployment: deploymentJson, request }: RequestCase) {
  const deployment = parseDeployment(deploymentJson);
  const { core, payload } = parseRequest(request);
  const requestId = computeRelayRequestId(core, deployment);
  const digests = payload && computePayloadDigests(payload);
  return {
    domain: computeRelayDomain(deployment).toString(),
    a: wordHex(core.a),
    b: wordHex(core.b),
    reservation: computeReservation(unpackRelayTerms(core)).toString(),
    ...(payload && { descriptor: relayDescriptorToField(getRelayDescriptor(payload)).toString() }),
    ...(digests && {
      fixedArgsHash: digests.fixedArgsHash.toString(),
      messageDigest: digests.messageDigest.toString(),
      handlerDataHash: digests.handlerDataHash.toString(),
    }),
    payloadHash: core.payloadHash.toString(),
    requestId: requestId.toString(),
    leaf: computeLedgerMessageLeaf(requestId, deployment).toString(),
    ...(payload && {
      dispatch: rejectionReason(() => validateDispatch(payload, unpackRelayTerms(core).maxArgsLen)),
    }),
  };
}

function computeWithdrawal({ deployment: deploymentJson, withdrawal }: WithdrawalCase) {
  const deployment = parseDeployment(deploymentJson);
  const withdrawalId = computeWithdrawalId(
    {
      app: parseApp(withdrawal.app),
      salt: parseField(withdrawal.salt),
      amount: BigInt(withdrawal.amount),
      recipient: EthAddress.fromString(withdrawal.recipient),
    },
    deployment,
  );
  return {
    domain: computeWithdrawalDomain(deployment).toString(),
    withdrawalId: withdrawalId.toString(),
    leaf: computeLedgerMessageLeaf(withdrawalId, deployment).toString(),
  };
}

function computeDebit({ request }: DebitCase) {
  const { core, payload } = parseRequest(request);
  return {
    payloadHash: core.payloadHash.toString(),
    reservation: computeReservation(unpackRelayTerms(core)).toString(),
    ...(payload && {
      usedFields: countPayloadFields(payload).toString(),
      bucket: encodeExecutionPayload(payload).length.toString(),
    }),
    args: encodeDebitArgs(core, payload).map(field => field.toString()),
  };
}

function boundaryPayload(boundary: BoundaryCase): ExecutionPayload {
  const messageCount = Number(boundary.messageCount);
  return {
    payloadType: 1,
    target: EthAddress.fromNumber(8),
    selector: 0x11223344,
    flags: messageCount > 0 ? 1 : 0,
    fixedArgs: Buffer.from(times(Number(boundary.fixedArgsLength), i => (i % 255) + 1)),
    messages: times(messageCount, i => ({
      hash: new Fr(i + 1),
      ...(i < Number(boundary.explicitTxHashCount) && { txHash: TxHash.fromField(new Fr(100 + i)) }),
    })),
    handlerData: Buffer.alloc(0),
  };
}

function computeBoundary(boundary: BoundaryCase) {
  const payload = boundaryPayload(boundary);
  const fields = encodeExecutionPayload(payload);
  return {
    usedFields: countPayloadFields(payload).toString(),
    bucket: fields.length.toString(),
    payloadSha256: bufferToHex(sha256(Buffer.concat(fields.map(field => field.toBuffer())))),
  };
}

function parseExecuteCase({ request, relayerInputs }: ExecuteCase) {
  const { core, payload } = parseRequest(request);
  return { core, payload: payload!, inputs: parseRelayerInputs(relayerInputs) };
}

function computeExecute(testCase: ExecuteCase) {
  const { core, payload, inputs } = parseExecuteCase(testCase);
  const { witnesses, relayerResolvedArgs = Buffer.alloc(0), requestWitness } = inputs;
  const { maxArgsLen } = unpackRelayTerms(core);
  const targetArgs = assembleTargetArgs(
    payload.flags,
    payload.fixedArgs,
    { witnesses, relayerResolvedArgs },
    maxArgsLen,
  );
  return {
    payloadHash: core.payloadHash.toString(),
    packedWitnesses: bufferToHex(packWitnesses(witnesses)),
    packedRequestWitness: requestWitness ? bufferToHex(packWitness(requestWitness)) : '0x',
    executeCalldata: encodeExecuteCalldata(
      buildRelayCall(core, payload, inputs),
      EthAddress.fromString(testCase.payee),
    ),
    targetArgsLength: targetArgs.length.toString(),
    targetArgs: bufferToHex(targetArgs),
  };
}

const computeCredit = ({ app, amount }: Pick<CreditCase, 'app' | 'amount'>) => ({
  content: computeCreditContent(parseApp(app), BigInt(amount)).toString(),
});

/** Runs with AZTEC_GENERATE_TEST_DATA=1 to update the expected values of a file from the inputs in it. */
function updateFixtures(name: string, contents: object) {
  writeTestData(`${FIXTURES_DIR}/${name}.json`, JSON.stringify(contents, null, 2) + '\n');
}

const update = <T, E>(cases: T[], compute: (testCase: T) => E) =>
  cases.map(testCase => ({ ...testCase, expected: compute(testCase) }));

describe('shared fixtures', () => {
  // The vectors of the specification are left out on purpose: an implementation must never overwrite them.
  beforeAll(() => {
    updateFixtures('requests', {
      ...requests,
      requests: update(requests.requests, computeRequest),
      withdrawals: update(requests.withdrawals, computeWithdrawal),
    });
    updateFixtures('credits', { ...credits, credits: update(credits.credits, computeCredit) });
    updateFixtures('debit_calls', {
      ...debitCalls,
      calls: update(debitCalls.calls, computeDebit),
      bucketBoundaries: update(debitCalls.bucketBoundaries, computeBoundary),
    });
    updateFixtures('execute_calls', { ...executeCalls, calls: update(executeCalls.calls, computeExecute) });
  });

  describe('requests', () => {
    it.each([...specVectors.requests, ...requests.requests])('commits to $name', testCase => {
      expect(computeRequest(testCase)).toEqual(testCase.expected);
    });

    it.each([...specVectors.requests, ...requests.requests])('reads the terms of $name', ({ request, expected }) => {
      const core = parseCoreWords([request.app, request.salt, expected.payloadHash, expected.a, expected.b] as Hex[]);
      expect(unpackRelayTerms(core)).toEqual(parseTerms(request.terms));
      expect(getRelayMode(core)).toBe(request.payload ? 'execution' : 'proof-only');
    });
  });

  it.each([...specVectors.withdrawals, ...requests.withdrawals])('commits to $name', testCase => {
    expect(computeWithdrawal(testCase)).toEqual(testCase.expected);
  });

  it('hashes the secret of credits', async () => {
    expect(CREDIT_SECRET).toEqual(parseField(credits.secret));
    expect((await computeSecretHash(CREDIT_SECRET)).toString()).toEqual(credits.secretHash);
  });

  it.each(credits.credits)('commits to $name', testCase => {
    expect(computeCredit(testCase)).toEqual(testCase.expected);
  });

  describe('debit calls', () => {
    it.each(debitCalls.calls)('encodes $name', testCase => {
      expect(computeDebit(testCase)).toEqual(testCase.expected);
    });

    it.each(debitCalls.calls)('decodes $name', ({ request, expected }) => {
      const { core, payload } = parseRequest(request);
      const decoded = decodeDebitArgs(parseFields(expected.args));
      expect(decoded.core).toEqual(core);
      expect(decoded.reservation).toBe(BigInt(expected.reservation as string));
      expect(decodeRequestPayload(decoded.core, decoded.payloadFields)).toEqual(payload);
    });

    it.each(debitCalls.bucketBoundaries)('fits $name in its bucket', boundary => {
      expect(computeBoundary(boundary)).toEqual(boundary.expected);
      const payload = boundaryPayload(boundary);
      expect(decodeExecutionPayload(encodeExecutionPayload(payload))).toEqual(payload);
    });
  });

  describe('execute calls', () => {
    it.each(executeCalls.calls)('encodes $name', testCase => {
      expect(computeExecute(testCase)).toEqual(testCase.expected);
    });

    it.each(executeCalls.calls)('unpacks the witnesses of $name', testCase => {
      const { inputs } = parseExecuteCase(testCase);
      const packed = hexToBuffer(testCase.expected.packedWitnesses);
      expect(unpackWitnesses(packed, inputs.witnesses.length)).toEqual(inputs.witnesses);
    });

    it.each(executeCalls.calls)('takes the fixed arguments of $name from its placeholder', testCase => {
      const { payload } = parseExecuteCase(testCase);
      const { selector, fixedArgs } = splitTargetCalldata(payload.flags, hexToBuffer(testCase.placeholderCalldata));
      expect(toFunctionSelector(testCase.targetSignature)).toBe(testCase.request.payload!.selector);
      expect(selector).toBe(payload.selector);
      expect(fixedArgs).toEqual(payload.fixedArgs);
    });
  });

  describe('invalid cases', () => {
    const operations: Record<string, (input: never) => unknown> = {
      decodeCore: ({ words }: { words: Hex[] }) => getRelayMode(parseCoreWords(words)),
      decodeDebitArgs: ({ args }: { args: Hex[] }) => decodeDebitArgs(parseFields(args)),
      decodePayload: ({ core, payloadFields }: { core: Hex[]; payloadFields: Hex[] }) =>
        decodeRequestPayload(parseCoreWords(core), parseFields(payloadFields)),
      validateDispatch: ({ payload, maxArgsLen }: { payload: PayloadJson; maxArgsLen: string }) =>
        validateDispatch(parsePayload(payload), Number(maxArgsLen)),
      resolveMessages: (input: { messages: MessageJson[]; requestTxHash: Hex; sourceTxs: TxMessagesJson[] }) =>
        resolveMessageReferences(
          input.messages.map(parseMessage),
          TxHash.fromString(input.requestTxHash),
          input.sourceTxs.map(tx => ({ txHash: TxHash.fromString(tx.txHash), messages: parseFields(tx.messages) })),
        ),
      unpackWitnesses: ({ packedWitnesses, count }: { packedWitnesses: Hex; count: string }) =>
        unpackWitnesses(hexToBuffer(packedWitnesses), Number(count)),
      buildRelayCall: (input: { core: Hex[]; payload: PayloadJson; relayerInputs: RelayerInputsJson }) =>
        buildRelayCall(
          parseCoreWords(input.core),
          parsePayload(input.payload),
          parseRelayerInputs(input.relayerInputs),
        ),
      computeRelayDomain: ({ deployment }: { deployment: DeploymentJson }) =>
        computeRelayDomain(parseDeployment(deployment)),
      computeWithdrawalDomain: ({ deployment }: { deployment: DeploymentJson }) =>
        computeWithdrawalDomain(parseDeployment(deployment)),
      computeLedgerMessageLeaf: ({ content, deployment }: { content: Hex; deployment: DeploymentJson }) =>
        computeLedgerMessageLeaf(parseField(content), parseDeployment(deployment)),
      computeCredit,
    };

    it.each(invalidCases.cases)('rejects $name in $operation', ({ operation, input, reason }) => {
      expect(rejectionReason(() => operations[operation](input))).toBe(reason);
    });
  });

  it('matches the selectors of the L1 contracts', () => {
    const abis = {
      executor: RELAY_EXECUTOR_ABI,
      executorMetadata: RELAY_EXECUTOR_METADATA_ABI,
      vault: RELAY_VAULT_ABI,
      resolver: RELAY_RESOLVER_ABI,
    };
    const actual = Object.entries(abis).flatMap(([contract, abi]) =>
      (abi as Abi)
        .filter(item => item.type === 'function' || item.type === 'event')
        .map(
          item =>
            `${contract} ${item.type} ${item.type === 'function' ? toFunctionSelector(item) : toEventSelector(item)}`,
        ),
    );
    const expected = selectors.entries.map(({ contract, type, selector }) => `${contract} ${type} ${selector}`);
    expect(actual.sort()).toEqual(expected.sort());
  });
});
