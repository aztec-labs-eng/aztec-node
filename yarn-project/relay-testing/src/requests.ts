import { sha256ToField } from '@aztec-labs/foundation/crypto/sha256';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { hexToBuffer } from '@aztec-labs/foundation/string';
import { RelayTestAnswersAbi, RelayTestPortalAbi, RelayTestSweepAbi } from '@aztec-labs/l1-contracts.js';
import {
  type BuiltRelayRequest,
  type ExecutionTerms,
  type RelayDeployment,
  type RelayRequestContext,
  type RelayTerms,
  buildFinalizeWithdrawalRequest,
  buildHttpRequest,
  buildResolverRequest,
  buildVanillaRequest,
} from '@aztec-labs/relay-lib';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { computeL2ToL1MessageHash } from '@aztec-labs/stdlib/hash';
import { type Hex, encodeFunctionData, stringToHex, toFunctionSelector } from 'viem';

import { type ServerScenario, encodeServerScenario, getServerUrlPrefix } from './scenarios.js';

// Enough before and after Amsterdam. The tests of the L1 contracts measure them.
const SWEEP_GAS = 350_000;
const EXIT_GAS = 400_000;
const ANSWER_GAS = 50_000;
// The call to the vault consumes a message and sends tokens, as an exit does.
const WITHDRAWAL_GAS = EXIT_GAS;

/** Length of the arguments of a call with an answer: the three words of its head, and the length and the answer. */
const ANSWER_ARGS_LENGTH = 5 * 32;

/** What a test offers for an execution. The gas and the length of the arguments depend on the call. */
export type TestTerms = Pick<ExecutionTerms, 'maxAztecPerGas' | 'maxPriorityAztecPerGas' | 'relayTip' | 'deadline'> &
  Partial<Pick<RelayTerms, 'latencyTip' | 'latencyDeadline'>>;

// Each of these builds what a function of the app on L2 requests, to know its ID, terms and cost before the transaction,
// and to be able to settle it after. The function takes the salt and `relayTermsToNoir(request.terms)`.

/** Builds what `request_sweep` requests. */
export function buildSweepRequest(
  context: RelayRequestContext,
  { sweep, runId, minimum }: { sweep: EthAddress; runId: Fr; minimum: bigint },
  terms: TestTerms,
): BuiltRelayRequest {
  assertAmount(minimum, 0n);
  const calldata = encodeFunctionData({
    abi: RelayTestSweepAbi,
    functionName: 'sweep',
    args: [runId.toString(), minimum],
  });
  return buildVanillaRequest(context, { target: sweep, calldata }, { ...terms, targetGas: SWEEP_GAS });
}

/** A question to resolve, and how the server behaves with it. */
export type QuestionParams = { answers: EthAddress; question: Fr; scenario: ServerScenario };

/** Builds what `request_answer_from_server` requests. */
export function buildServerAnswerRequest(
  context: RelayRequestContext,
  { serverHost, ...question }: QuestionParams & { serverHost: string },
  terms: TestTerms,
): BuiltRelayRequest {
  const url = `${getServerUrlPrefix(serverHost)}${encodeServerScenario(question.scenario)}`;
  return buildHttpRequest(context, { ...encodeAnswerCall(question), url }, toAnswerTerms(terms));
}

/** Builds what `request_answer_from_resolver` requests. */
export function buildResolverAnswerRequest(
  context: RelayRequestContext,
  { resolver, ...question }: QuestionParams & { resolver: EthAddress },
  terms: TestTerms,
): BuiltRelayRequest {
  return buildResolverRequest(context, { ...encodeAnswerCall(question), resolver }, toAnswerTerms(terms));
}

/** An exit of tokens. Its ID is the salt of its request, and also the nonce of the authorization to burn the tokens. */
export type ExitParams = { portal: EthAddress; bridge: AztecAddress; amount: bigint };

/** Builds what `exit` requests. */
export function buildExitRequest(
  context: RelayRequestContext,
  { portal, bridge, amount }: ExitParams,
  terms: TestTerms,
): BuiltRelayRequest {
  assertAmount(amount, 1n);
  const { salt, deployment } = context;
  const calldata = encodeFunctionData({
    abi: RelayTestPortalAbi,
    functionName: 'exit',
    args: [salt.toString(), amount, []],
  });
  const messages = [{ hash: computeExitMessage({ portal, bridge, amount }, salt, deployment) }];
  return buildVanillaRequest(context, { target: portal, calldata, messages }, { ...terms, targetGas: EXIT_GAS });
}

/** Builds what `withdraw_and_request_relay` requests. The withdrawal has the salt of its request. */
export function buildWithdrawalRequest(
  context: RelayRequestContext,
  { recovery, amount }: { recovery: EthAddress; amount: bigint },
  terms: TestTerms,
): BuiltRelayRequest {
  const { app, salt } = context;
  const withdrawal = { app, salt, amount, recipient: recovery };
  return buildFinalizeWithdrawalRequest(context, withdrawal, { ...terms, targetGas: WITHDRAWAL_GAS });
}

/** Computes the hash of the message with which the bridge tells the portal about an exit. */
export function computeExitMessage(
  { portal, bridge, amount }: ExitParams,
  exitId: Fr,
  { l1ChainId, rollupVersion }: Pick<RelayDeployment, 'l1ChainId' | 'rollupVersion'>,
): Fr {
  const selector = hexToBuffer(toFunctionSelector('exit(bytes32,uint256)'));
  return computeL2ToL1MessageHash({
    l2Sender: bridge,
    l1Recipient: portal,
    content: sha256ToField([selector, exitId, new Fr(amount)]),
    rollupVersion: new Fr(rollupVersion),
    chainId: new Fr(l1ChainId),
  });
}

/** Rejects what does not fit in the arguments of the app on L2, or what the bridge does not take. */
function assertAmount(amount: bigint, lowest: bigint): void {
  if (amount < lowest || amount >= 1n << 128n) {
    throw new Error(`Amount ${amount} is out of range`);
  }
}

function encodeAnswerCall({ answers, question, scenario }: QuestionParams): { target: EthAddress; calldata: Hex } {
  const calldata = encodeFunctionData({
    abi: RelayTestAnswersAbi,
    functionName: 'answer',
    args: [question.toString(), stringToHex(encodeServerScenario(scenario)), '0x'],
  });
  return { target: answers, calldata };
}

function toAnswerTerms(terms: TestTerms) {
  return { ...terms, targetGas: ANSWER_GAS, maxArgsLen: ANSWER_ARGS_LENGTH };
}
