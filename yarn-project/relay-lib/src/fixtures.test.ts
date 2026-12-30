import { times } from '@aztec-labs/foundation/collection';
import { sha256 } from '@aztec-labs/foundation/crypto/sha256';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { bufferToHex, hexToBuffer } from '@aztec-labs/foundation/string';
import { readTestData, writeTestData } from '@aztec-labs/foundation/testing/files';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash } from '@aztec-labs/stdlib/block';
import { computeSecretHash } from '@aztec-labs/stdlib/hash';
import { TxHash } from '@aztec-labs/stdlib/tx';
import { Buffer } from 'buffer';
import {
  type Abi,
  type Hex,
  concat,
  encodeErrorResult,
  getAddress,
  hexToNumber,
  parseAbi,
  toEventSelector,
  toFunctionSelector,
} from 'viem';

import { RELAY_EXECUTOR_ABI, RELAY_EXECUTOR_METADATA_ABI, RELAY_RESOLVER_ABI, RELAY_VAULT_ABI } from './abi.js';
import {
  type BuiltRelayRequest,
  type RelayRequestContext,
  buildExecutionRequest,
  buildFinalizeWithdrawalRequest,
  buildHttpRequest,
  buildOxideRequest,
  buildProofRequest,
  buildResolverRequest,
  buildVanillaRequest,
} from './builders.js';
import {
  CREDIT_SECRET,
  type RelayDeployment,
  type RelayWithdrawal,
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
  relayCoreToFields,
  unpackRelayTerms,
} from './core.js';
import { decodeDebitArgs, encodeDebitArgs } from './debit_call.js';
import { OXIDE_WITHDRAWAL_ADAPTER_ADDRESS } from './deployment.js';
import { RelayCodecError } from './errors.js';
import { type RelayerInputs, buildRelayCall, encodeExecuteCalldata } from './executor.js';
import { RelayFlag, hasFlag } from './flags.js';
import {
  type L2TxRef,
  type LookupInputs,
  type RelayContext,
  encodeResolverCalldata,
  encodeServerRequest,
} from './lookup_inputs.js';
import {
  buildGatewayRequest,
  decodeLookupResponse,
  decodeOffchainLookup,
  decodeResolverResult,
  encodeLookupCallback,
} from './lookup_results.js';
import { decodeOxideWithdrawal } from './oxide.js';
import {
  type ExecutionPayload,
  RelayPayloadType,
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
type TxRefJson = Record<keyof L2TxRef, string>;
type LookupInputsCase = Case & {
  payload: PayloadJson;
  context: Record<Exclude<keyof RelayContext, 'requestTx'>, string> & { requestTx: TxRefJson };
  messages: { sourceTx: TxRefJson; messageIndexInTx: string; witness: WitnessJson }[];
  expected: { serverRequest?: string; resolverCalldata?: Hex };
};
type OffchainLookupCase = Case & {
  lookup: { sender: Hex; urls: string[]; callData: Hex; callbackFunction: Hex; extraData: Hex };
  response: Hex;
  expected: { revertData: Hex; requests: { url: string; body?: string }[]; callbackCalldata: Hex };
};
type InvalidCase = Case & { operation: string; input: never; reason: string };
type SelectorEntry = { contract: string; type: string; signature: string; selector: Hex };

const OFFCHAIN_LOOKUP_ABI = parseAbi([
  'error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData)',
]);

const FIXTURES_DIR = 'yarn-project/relay-lib/fixtures/v1';

const readFixtures = (name: string) => JSON.parse(readTestData(`${FIXTURES_DIR}/${name}.json`).toString());

const specVectors: { requests: RequestCase[]; withdrawals: WithdrawalCase[] } = readFixtures('spec_vectors');
const requests: { requests: RequestCase[]; withdrawals: WithdrawalCase[] } = readFixtures('requests');
const credits: { secret: Hex; secretHash: Hex; credits: CreditCase[] } = readFixtures('credits');
const debitCalls: { calls: DebitCase[]; bucketBoundaries: BoundaryCase[] } = readFixtures('debit_calls');
const executeCalls: { calls: ExecuteCase[] } = readFixtures('execute_calls');
const lookups: { inputs: LookupInputsCase[]; offchainLookups: OffchainLookupCase[] } = readFixtures('lookups');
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

const parseWithdrawal = ({ app, salt, amount, recipient }: WithdrawalCase['withdrawal']): RelayWithdrawal => ({
  app: parseApp(app),
  salt: parseField(salt),
  amount: BigInt(amount),
  recipient: EthAddress.fromString(recipient),
});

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

const parseTxRef = (json: TxRefJson): L2TxRef => ({
  txHash: TxHash.fromString(json.txHash),
  txIndexInBlock: Number(json.txIndexInBlock),
  blockHash: BlockHash.fromString(json.blockHash),
  blockNumber: Number(json.blockNumber),
  checkpointNumber: Number(json.checkpointNumber),
  slot: BigInt(json.slot),
  epoch: BigInt(json.epoch),
});

const parseLookupInputs = ({ payload, context, messages }: LookupInputsCase): LookupInputs => ({
  payload: parsePayload(payload),
  context: {
    relayRequestId: Fr.fromHexString(context.relayRequestId),
    app: AztecAddress.fromFieldUnsafe(Fr.fromHexString(context.app)),
    salt: Fr.fromHexString(context.salt),
    deadline: BigInt(context.deadline),
    maxArgsLen: Number(context.maxArgsLen),
    l1ChainId: BigInt(context.l1ChainId),
    rollup: EthAddress.fromString(context.rollup),
    rollupVersion: Number(context.rollupVersion),
    executor: EthAddress.fromString(context.executor),
    requestTx: parseTxRef(context.requestTx),
  },
  messages: messages.map(({ sourceTx, messageIndexInTx, witness }) => ({
    sourceTx: parseTxRef(sourceTx),
    messageIndexInTx: Number(messageIndexInTx),
    witness: parseWitness(witness),
  })),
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

/** Builds a request as an app does, from the call that it wants instead of the payload. */
function buildFromCase({ deployment, request: { app, salt, terms: termsJson, payload: json } }: RequestCase) {
  const terms = parseTerms(termsJson);
  const deadlines = [terms.deadline, terms.latencyDeadline].filter(deadline => deadline > 0n).map(Number);
  const context: RelayRequestContext = {
    deployment: parseDeployment(deployment),
    app: parseApp(app),
    salt: parseField(salt),
    anchorTimestamp: BigInt(Math.min(...deadlines) - 1),
  };
  if (!json) {
    return buildProofRequest(context, terms);
  }
  const { payloadType, target, flags, fixedArgs, messages, handlerData } = parsePayload(json);
  const nothing = { witnesses: [], relayerResolvedArgs: Buffer.alloc(0) };
  const args = assembleTargetArgs(flags, fixedArgs, nothing, terms.maxArgsLen);
  const call = {
    target,
    calldata: concat([json.selector, bufferToHex(args)]),
    messages,
    exposeContext: hasFlag(flags, RelayFlag.EXPOSE_CONTEXT),
    requireProven: hasFlag(flags, RelayFlag.REQUIRE_PROVEN),
  };
  const builders: Record<number, () => BuiltRelayRequest> = {
    [RelayPayloadType.VANILLA]: () => buildVanillaRequest(context, call, terms),
    [RelayPayloadType.L1_RESOLVER]: () =>
      buildResolverRequest(context, { ...call, resolver: new EthAddress(handlerData) }, terms),
    [RelayPayloadType.PLAIN_HTTP]: () => buildHttpRequest(context, { ...call, url: handlerData.toString() }, terms),
    [RelayPayloadType.OXIDE_WITHDRAWAL]: () => buildOxideFromPayload(context, parsePayload(json), terms),
  };
  return builders[payloadType]();
}

/** Builds the request of a payload from its withdrawal, if it is for the adapter. The older vectors have another target. */
function buildOxideFromPayload(
  context: RelayRequestContext,
  payload: ExecutionPayload,
  terms: RelayTerms,
): BuiltRelayRequest {
  if (!payload.target.equals(OXIDE_WITHDRAWAL_ADAPTER_ADDRESS)) {
    return buildExecutionRequest(context, payload, terms);
  }
  const { messages, handlerData } = payload;
  const withdrawal = decodeOxideWithdrawal(payload);
  return buildOxideRequest(context, { withdrawal, message: messages[0], fleetUrl: handlerData.toString() }, terms);
}

function computeWithdrawal({ deployment: deploymentJson, withdrawal }: WithdrawalCase) {
  const deployment = parseDeployment(deploymentJson);
  const withdrawalId = computeWithdrawalId(parseWithdrawal(withdrawal), deployment);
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

const isServerCase = ({ payload }: LookupInputsCase) => payload.payloadType === '0x00030001';

function computeLookupInputs(testCase: LookupInputsCase) {
  const inputs = parseLookupInputs(testCase);
  return isServerCase(testCase)
    ? { serverRequest: encodeServerRequest(inputs) }
    : { resolverCalldata: encodeResolverCalldata(inputs) };
}

function computeOffchainLookup({ lookup, response }: OffchainLookupCase) {
  const { sender, urls, callData, callbackFunction, extraData } = lookup;
  const revertData = encodeErrorResult({
    abi: OFFCHAIN_LOOKUP_ABI,
    args: [getAddress(sender), urls, callData, callbackFunction, extraData],
  });
  const decoded = decodeOffchainLookup(hexToBuffer(revertData), urls.length)!;
  return {
    revertData,
    requests: urls.map(url => buildGatewayRequest(url, decoded, 4096)!),
    callbackCalldata: encodeLookupCallback(decoded, hexToBuffer(response)),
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
    updateFixtures('lookups', {
      ...lookups,
      inputs: update(lookups.inputs, computeLookupInputs),
      offchainLookups: update(lookups.offchainLookups, computeOffchainLookup),
    });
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

  describe('builders', () => {
    const cases = [...specVectors.requests, ...requests.requests];
    const rejections = new Map([
      // The initial executor could need more gas than what these pay for.
      ['l1_resolver', 'total_gas_limit_too_low'],
      ['plain_http', 'total_gas_limit_too_low'],
      ['oxide', 'total_gas_limit_too_low'],
      ['oxide_other_url', 'total_gas_limit_too_low'],
      // It has no URL.
      ['oxide_hash_only', 'invalid_handler_data'],
    ]);

    it.each(cases.filter(({ name }) => !rejections.has(name)))('build $name', testCase => {
      const { id, core, terms, messageHash, payload, payloadFields } = buildFromCase(testCase);
      const { requestId, leaf } = testCase.expected;
      expect({ id: id.toString(), messageHash: messageHash.toString() }).toEqual({ id: requestId, messageHash: leaf });
      expect({ core, payload }).toEqual(parseRequest(testCase.request));
      expect(terms).toEqual(parseTerms(testCase.request.terms));
      expect(decodeRequestPayload(core, payloadFields)).toEqual(payload);
      expect([...relayCoreToFields(core), ...payloadFields]).toEqual(
        encodeDebitArgs(core, payload).filter((_, i) => i !== 1),
      );
    });

    it.each(cases.filter(({ name }) => rejections.has(name)))('reject $name', testCase => {
      expect(rejectionReason(() => buildFromCase(testCase))).toBe(rejections.get(testCase.name));
    });

    it('build the call that finalizes the withdrawal of the vectors', () => {
      const { deployment, withdrawal } = specVectors.withdrawals[0];
      const { request, expected } = requests.requests.find(({ name }) => name === 'finalize_withdrawal')!;
      const context: RelayRequestContext = {
        deployment: parseDeployment(deployment),
        app: parseApp(request.app),
        salt: parseField(request.salt),
        anchorTimestamp: BigInt(request.terms.latencyDeadline) - 1n,
      };
      const built = buildFinalizeWithdrawalRequest(context, parseWithdrawal(withdrawal), parseTerms(request.terms));
      expect(built.id.toString()).toBe(expected.requestId);
    });

    it('build a request again from its payload', () => {
      const testCase = requests.requests.find(({ name }) => name === 'executable_oxide')!;
      const { id, core, payload, terms } = buildFromCase(testCase);
      const context = { deployment: parseDeployment(testCase.deployment), app: core.app, salt: core.salt };
      const anchorTimestamp = terms.latencyDeadline - 1n;
      expect(buildExecutionRequest({ ...context, anchorTimestamp }, payload!, terms).id).toEqual(id);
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

  describe('lookups', () => {
    const serverCases = lookups.inputs.filter(isServerCase);

    it.each(lookups.inputs)('encodes $name', testCase => {
      expect(computeLookupInputs(testCase)).toEqual(testCase.expected);
    });

    it.each(serverCases)('give the values of $name to the server', ({ payload, context, messages, expected }) => {
      const body = JSON.parse(expected.serverRequest!);
      const toText = (value: object) =>
        JSON.parse(JSON.stringify(value), (_, item) => (typeof item === 'number' ? item.toString() : item));
      const { messages: references, handlerData, ...fixed } = payload;
      expect(body.version).toBe(1);
      expect(body.payload).toEqual({
        ...fixed,
        messageHashes: references.map(({ hash }) => hash),
        handlerData: hexToBuffer(handlerData).toString(),
      });
      expect(toText(body.context)).toEqual(context);
      expect(toText(body.messages)).toEqual(messages);
      // Only the integers above 40 bits are text.
      expect(typeof body.context.deadline).toBe('number');
      expect(typeof body.context.l1ChainId).toBe('string');
      expect(typeof body.context.requestTx.slot).toBe('string');
      expect(typeof body.context.requestTx.blockNumber).toBe('number');
    });

    it.each(lookups.offchainLookups)('reads $name', testCase => {
      const { lookup, expected } = testCase;
      expect(computeOffchainLookup(testCase)).toEqual(expected);
      const decoded = decodeOffchainLookup(hexToBuffer(expected.revertData), lookup.urls.length)!;
      expect(decoded).toEqual({
        sender: EthAddress.fromString(lookup.sender),
        urls: lookup.urls,
        callData: hexToBuffer(lookup.callData),
        callbackFunction: lookup.callbackFunction,
        extraData: hexToBuffer(lookup.extraData),
      });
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
      decodeLookupResponse: ({ body }: { body: Hex }) => decodeLookupResponse(hexToBuffer(body)),
      decodeResolverResult: ({ returnData }: { returnData: Hex }) => decodeResolverResult(hexToBuffer(returnData)),
      decodeOffchainLookup: ({ revertData }: { revertData: Hex }) => decodeOffchainLookup(hexToBuffer(revertData), 8),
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
