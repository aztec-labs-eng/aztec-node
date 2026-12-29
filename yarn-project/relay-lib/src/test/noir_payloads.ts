import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { computeL2ToL1MessageHash } from '@aztec-labs/stdlib/hash';
import { TxHash } from '@aztec-labs/stdlib/tx';
import { encodeFunctionData, parseAbi, toFunctionSelector } from 'viem';

import {
  type BuiltRelayRequest,
  type RelayRequestContext,
  buildFinalizeWithdrawalRequest,
  buildHttpRequest,
  buildResolverRequest,
  buildVanillaRequest,
} from '../builders.js';

const SWEEP = 'function sweep(bytes32 runId, uint256 minimum)';
const EXIT = 'function exit(bytes32 content, OutboxWitness[] witnesses)';
const ANSWER = 'function answer(bytes32 question, bytes answer)';
const ANSWER_EXIT = 'function answerExit(bytes32 content, RelayInputs inputs)';
const ABI = parseAbi([
  'struct OutboxWitness { uint256 epoch; uint256 numCheckpointsInEpoch; uint256 leafIndex; bytes32[] path; }',
  'struct RelayInputs { OutboxWitness[] witnesses; bytes relayerResolvedArgs; }',
  SWEEP,
  EXIT,
  ANSWER,
  ANSWER_EXIT,
]);
const [SWEEP_ABI, EXIT_ABI, ANSWER_ABI, ANSWER_EXIT_ABI] = ABI;

const NOW = 1_900_000_000n;
const DEPLOYMENT = {
  l1ChainId: 11_155_111,
  rollupVersion: 4_000_000_001,
  ledger: AztecAddress.fromNumberUnsafe(0x1111),
  vault: EthAddress.fromNumber(0x2222),
};
const CONTEXT: RelayRequestContext = {
  deployment: DEPLOYMENT,
  app: AztecAddress.fromNumberUnsafe(0x3333),
  salt: new Fr(0x4444),
  anchorTimestamp: NOW,
};
const TERMS = {
  targetGas: 200_000,
  maxArgsLen: 8192,
  maxAztecPerGas: 1_000_000_007n,
  maxPriorityAztecPerGas: 1_000_003n,
  relayTip: 12_345_678_901_234_567n,
  deadline: NOW + 3600n,
  latencyTip: 7_654_321n,
  latencyDeadline: NOW + 1800n,
};

const TARGET = EthAddress.fromNumber(0x5678);
const RESOLVER = EthAddress.fromNumber(0x9abc);
const SENDER = AztecAddress.fromNumberUnsafe(0x4321);
const URL = 'https://answers.example/v1?kind=quote';
const WORD = new Fr(0x1234567890n);
const MINIMUM = 1n << 100n;
const EARLIER_TX = new TxHash(new Fr(0xabcdef));
const CONTENTS = [new Fr(77), new Fr(78)];
const WITHDRAWAL = {
  app: CONTEXT.app,
  salt: new Fr(99),
  amount: 5_000_000_000_000_000_001n,
  recipient: EthAddress.fromNumber(0xbeef),
};

const [FIRST_HASH, SECOND_HASH] = CONTENTS.map(content =>
  computeL2ToL1MessageHash({
    l2Sender: SENDER,
    l1Recipient: TARGET,
    content,
    rollupVersion: new Fr(DEPLOYMENT.rollupVersion),
    chainId: new Fr(DEPLOYMENT.l1ChainId),
  }),
);
const [FIRST_MESSAGE, SECOND_MESSAGE] = CONTENTS.map(
  content =>
    `MessageReference::from_message(AztecAddress::from_field(${SENDER}), EthAddress::from_field(${TARGET}), ${content}, ` +
    `${DEPLOYMENT.rollupVersion}, ${DEPLOYMENT.l1ChainId})`,
);

const word = WORD.toString();
const wordBytes = `(${word} as Field).to_be_bytes::<32>()`;
const sweepBytes = `${wordBytes}.concat((${MINIMUM} as Field).to_be_bytes::<32>())`;
const noirCall = (abi: (typeof ABI)[number]) => `EthAddress::from_field(${TARGET}), ${toFunctionSelector(abi)}`;

const sweepCall = { target: TARGET, calldata: encodeFunctionData({ abi: [SWEEP_ABI], args: [word, MINIMUM] }) };
const exitCall = { target: TARGET, calldata: encodeFunctionData({ abi: [EXIT_ABI], args: [word, []] }) };
const answerCall = { target: TARGET, calldata: encodeFunctionData({ abi: [ANSWER_ABI], args: [word, '0x'] }) };
const answerExitCall = {
  target: TARGET,
  calldata: encodeFunctionData({ abi: [ANSWER_EXIT_ABI], args: [word, { witnesses: [], relayerResolvedArgs: '0x' }] }),
  messages: [{ hash: FIRST_HASH }],
};

/** Requests from the builders, each with a Noir expression that has to create the same payload in `relay_request_lib`. */
export const NOIR_PAYLOADS: { name: string; request: BuiltRelayRequest; expression: string }[] = [
  {
    name: 'vanilla',
    request: buildVanillaRequest(CONTEXT, sweepCall, TERMS),
    expression: `RelayPayload::vanilla(${noirCall(SWEEP_ABI)}, ${sweepBytes})`,
  },
  {
    name: 'proven_call_with_context',
    request: buildVanillaRequest(CONTEXT, { ...sweepCall, requireProven: true, exposeContext: true }, TERMS),
    expression:
      `{ let mut payload = RelayPayload::vanilla(${noirCall(SWEEP_ABI)}, ${sweepBytes}); ` +
      `payload.flags |= REQUIRE_PROVEN_FLAG | EXPOSE_CONTEXT_FLAG; payload }`,
  },
  {
    name: 'exit',
    request: buildVanillaRequest(CONTEXT, { ...exitCall, messages: [{ hash: FIRST_HASH }] }, TERMS),
    expression: `RelayPayload::exit(${noirCall(EXIT_ABI)}, ${wordBytes}, [${FIRST_MESSAGE}])`,
  },
  {
    name: 'exit_of_an_earlier_transaction',
    request: buildVanillaRequest(
      CONTEXT,
      { ...exitCall, messages: [{ hash: FIRST_HASH, txHash: EARLIER_TX, index: 3 }, { hash: SECOND_HASH }] },
      TERMS,
    ),
    expression: `RelayPayload::exit(${noirCall(EXIT_ABI)}, ${wordBytes}, [${FIRST_MESSAGE}.in_tx(${EARLIER_TX}).at_index(3), ${SECOND_MESSAGE}])`,
  },
  {
    name: 'call_with_a_resolver',
    request: buildResolverRequest(CONTEXT, { ...answerCall, resolver: RESOLVER }, TERMS),
    expression: `RelayPayload::with_resolver(${noirCall(ANSWER_ABI)}, ${wordBytes}, [], EthAddress::from_field(${RESOLVER}))`,
  },
  {
    name: 'call_with_a_server',
    request: buildHttpRequest(CONTEXT, { ...answerCall, url: URL }, TERMS),
    expression: `RelayPayload::with_server(${noirCall(ANSWER_ABI)}, ${wordBytes}, [], "${URL}".as_bytes())`,
  },
  {
    name: 'exit_with_a_server',
    request: buildHttpRequest(CONTEXT, { ...answerExitCall, url: URL }, TERMS),
    expression: `RelayPayload::with_server(${noirCall(ANSWER_EXIT_ABI)}, ${wordBytes}, [${FIRST_MESSAGE}], "${URL}".as_bytes())`,
  },
  {
    name: 'finalize_withdrawal',
    request: buildFinalizeWithdrawalRequest(CONTEXT, WITHDRAWAL, TERMS),
    expression:
      `RelayWithdrawal { app: AztecAddress::from_field(${WITHDRAWAL.app}), salt: ${WITHDRAWAL.salt}, ` +
      `amount: ${WITHDRAWAL.amount}, recipient: EthAddress::from_field(${WITHDRAWAL.recipient}) }` +
      `.finalization_payload(RelayDeployment { l1_chain_id: ${DEPLOYMENT.l1ChainId}, rollup_version: ${DEPLOYMENT.rollupVersion}, ` +
      `ledger: AztecAddress::from_field(${DEPLOYMENT.ledger}), vault: EthAddress::from_field(${DEPLOYMENT.vault}) })`,
  },
];

/** The deployment of all of {@link NOIR_PAYLOADS}. */
export const NOIR_PAYLOADS_DEPLOYMENT = DEPLOYMENT;
