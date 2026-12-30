import { BlockNumber, CheckpointNumber, IndexWithinCheckpoint } from '@aztec-labs/foundation/branded-types';
import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { hexToBuffer } from '@aztec-labs/foundation/string';
import {
  type ExecutionPayload,
  OXIDE_WITHDRAWAL_ADAPTER_ADDRESS,
  type OxideWithdrawal,
  type RelayCore,
  type RelayDeployment,
  RelayFlag,
  RelayPayloadType,
  type RelayTerms,
  computeLedgerMessageLeaf,
  computePayloadHash,
  computeRelayRequestId,
  encodeExecutionPayload,
  encodeOxideWithdrawal,
  packRelayTerms,
  splitTargetCalldata,
} from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { TxHash } from '@aztec-labs/stdlib/tx';
import { Buffer } from 'buffer';

import type { CapturedRequest } from '../request-store.js';
import type { IncludedRelayRequest } from '../request.js';

/** Returns a vanilla call with fixed arguments of the given length. */
export function makeExecutionPayload(fixedArgsLength = 32): ExecutionPayload {
  return {
    payloadType: RelayPayloadType.VANILLA,
    target: EthAddress.random(),
    selector: 0x11223344,
    flags: 0,
    fixedArgs: Buffer.alloc(fixedArgsLength, 7),
    messages: [],
    handlerData: Buffer.alloc(0),
  };
}

/** Returns a withdrawal from Oxide with a signature that nobody made. */
export function makeOxideWithdrawal(overrides: Partial<OxideWithdrawal> = {}): OxideWithdrawal {
  return {
    portal: EthAddress.random(),
    executor: EthAddress.random(),
    amount: 1000n,
    proverTip: 10n,
    randomness: Fr.random(),
    signature: { r: Buffer32.random(), s: Buffer32.random() },
    userPayload: Buffer.from('user payload'),
    relayerPayload: Buffer.from('relayer payload'),
    ...overrides,
  };
}

/** Returns the payload of a request that finalizes a withdrawal from Oxide. */
export function makeOxidePayload(withdrawal: OxideWithdrawal, messageHash: Fr, fleetUrl: string): ExecutionPayload {
  const flags = RelayFlag.WITNESSES | RelayFlag.RESOLVED_ARGS;
  return {
    payloadType: RelayPayloadType.OXIDE_WITHDRAWAL,
    target: OXIDE_WITHDRAWAL_ADAPTER_ADDRESS,
    ...splitTargetCalldata(flags, hexToBuffer(encodeOxideWithdrawal(withdrawal))),
    flags,
    messages: [{ hash: messageHash }],
    handlerData: Buffer.from(fleetUrl),
  };
}

/** Returns a core with a random salt. Without a payload, it only rewards a fast proof. */
export function makeRelayCore(payload: ExecutionPayload | undefined, terms: Partial<RelayTerms> = {}): RelayCore {
  const executionTerms = {
    maxTotalGasLimit: 300_000,
    maxArgsLen: 65_536,
    maxAztecPerGas: 100n,
    maxPriorityAztecPerGas: 10n,
    relayTip: 200n,
    deadline: 5000n,
    latencyTip: 0n,
    latencyDeadline: 0n,
  };
  const proofOnlyTerms = {
    maxTotalGasLimit: 0,
    maxArgsLen: 0,
    maxAztecPerGas: 0n,
    maxPriorityAztecPerGas: 0n,
    relayTip: 0n,
    deadline: 0n,
    latencyTip: 300n,
    latencyDeadline: 5000n,
  };
  return {
    app: AztecAddress.fromNumberUnsafe(4),
    salt: Fr.random(),
    payloadHash: payload ? computePayloadHash(payload) : Fr.ZERO,
    ...packRelayTerms({ executionAuthorityId: 0, ...(payload ? executionTerms : proofOnlyTerms), ...terms }),
  };
}

/** Returns a request as it is captured from a full transaction. */
export function makeCapturedRequest(
  deployment: RelayDeployment,
  {
    payload = makeExecutionPayload(),
    terms,
    app,
    ...overrides
  }: { payload?: ExecutionPayload; terms?: Partial<RelayTerms>; app?: AztecAddress } & Partial<
    Omit<CapturedRequest, 'payload'>
  > = {},
): CapturedRequest {
  const core = overrides.core ?? { ...makeRelayCore(payload, terms), ...(app && { app }) };
  const id = computeRelayRequestId(core, deployment);
  return {
    id,
    core,
    messageHash: computeLedgerMessageLeaf(id, deployment),
    txHash: TxHash.random(),
    anchorTimestamp: 900n,
    txIndexInBlock: 0,
    messageIndexInTx: 0,
    payload: { status: 'available', fields: encodeExecutionPayload(payload) },
    ...overrides,
  };
}

/** Returns a request that the store has in an L2 block. */
export function makeIncludedRequest(
  deployment: RelayDeployment,
  {
    terms,
    app,
    blockNumber = 1,
    timestamp = 1000n,
  }: { terms?: Partial<RelayTerms>; app?: AztecAddress; blockNumber?: number; timestamp?: bigint } = {},
): IncludedRelayRequest {
  const { id, core, txHash, messageHash } = makeCapturedRequest(deployment, { terms, app });
  return {
    id,
    core,
    messageHash,
    txHash,
    inclusion: {
      blockNumber: BlockNumber(blockNumber),
      blockHash: TxHash.random().toString(),
      blockTimestamp: timestamp,
      checkpointNumber: CheckpointNumber.fromBlockNumber(BlockNumber(blockNumber)),
      indexWithinCheckpoint: IndexWithinCheckpoint(0),
      txIndexInBlock: 0,
      messageIndexInTx: 0,
    },
    payload: { status: 'available', size: 1 },
    attempted: false,
    isTipSelected: false,
    expired: false,
  };
}
