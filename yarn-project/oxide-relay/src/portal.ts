// Modified from yarn-project/oxide-client/src/fleet_signer.ts
// and yarn-project/l1-contracts/src/oxide_portal.ts of Oxide. See NOTICE.md.
import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import {
  type AbiParameter,
  type DecodeAbiParametersReturnType,
  type Hex,
  concat,
  decodeAbiParameters,
  padHex,
  parseAbiParameters,
  toFunctionSelector,
} from 'viem';

import { PortalError } from './errors.js';
import { computeEnclaveAddress } from './hash.js';
import type { EnclaveKeys, PortalDomain } from './types.js';

const ADDRESS = parseAbiParameters('address');
const BOOL = parseAbiParameters('bool');
const BYTES32 = parseAbiParameters('bytes32');
const UINT256 = parseAbiParameters('uint256');
const TEE_KEYS = parseAbiParameters('bytes32 pubKeyX, bytes32 pubKeyY, bytes32 encPubKeyX, bytes32 encPubKeyY');
const REGISTRATION_MESSAGE = parseAbiParameters('bytes32 key, uint256 index');

/**
 * Calls a contract on L1 without a transaction, and returns the data that it returns, or undefined if it reverts. All
 * the calls for a request should be on the same block.
 */
export type L1Call = (to: EthAddress, data: Hex) => Promise<Hex | undefined>;

/** The last state of the chain that a portal accepts, after its rollup was replaced. */
export type PortalFreeze = {
  readonly archiveRoot: Fr;
  readonly checkpointNumber: bigint;
  readonly epochNumber: bigint;
  /** Checkpoints of that epoch that were proven. */
  readonly checkpointCount: bigint;
};

/** What a portal says about itself. **Anyone can deploy a contract that says anything.** */
export type PortalState = {
  readonly rollup: EthAddress;
  readonly rollupVersion: bigint;
  readonly outbox: EthAddress;
  readonly l2Token: AztecAddress;
  readonly teeRegistry: EthAddress;
  readonly freeze?: PortalFreeze;
};

/** An enclave with its keys, as they are in the registry of a portal. */
export type RegisteredEnclave = {
  readonly address: EthAddress;
  readonly keys: EnclaveKeys;
};

/**
 * Reads what a portal is for.
 * @throws PortalError if it does not have the functions of one, or if its values are out of range.
 */
export async function readPortalState(call: L1Call, portal: EthAddress): Promise<PortalState> {
  const [[rollup], [rollupVersion], [outbox], [l2Token], [teeRegistry], [isFrozen]] = await Promise.all([
    read(call, portal, 'ROLLUP()', ADDRESS),
    read(call, portal, 'ROLLUP_VERSION()', UINT256),
    read(call, portal, 'OUTBOX()', ADDRESS),
    read(call, portal, 'L2_TOKEN()', BYTES32),
    read(call, portal, 'TEE_REGISTRY()', ADDRESS),
    read(call, portal, '$frozen()', BOOL),
  ]);
  return {
    rollup: EthAddress.fromString(rollup),
    rollupVersion,
    outbox: EthAddress.fromString(outbox),
    l2Token: AztecAddress.fromFieldUnsafe(toFr(l2Token)),
    teeRegistry: EthAddress.fromString(teeRegistry),
    freeze: isFrozen ? await readFreeze(call, portal) : undefined,
  };
}

/** Returns whether a portal has paid a withdrawal. */
export async function isWithdrawalSpent(call: L1Call, portal: EthAddress, withdrawalId: Buffer32): Promise<boolean> {
  const [isSpent] = await read(call, portal, '$isWithdrawalSpent(bytes32)', BOOL, withdrawalId.toString());
  return isSpent;
}

/**
 * Checks that the registry of a portal has the keys that a fleet says to have. The registry only has the ones of
 * enclaves that run its code, so there is no need to trust the fleet, nor the server at its URL.
 * @throws PortalError if it has others, or none.
 */
export async function verifyEnclaveKeys(
  call: L1Call,
  { teeRegistry }: Pick<PortalDomain, 'teeRegistry'>,
  keys: EnclaveKeys,
): Promise<RegisteredEnclave> {
  const address = computeEnclaveAddress({ x: keys.publicKeyX, y: keys.publicKeyY });
  const [[messageKey], registered] = await Promise.all([
    read(call, teeRegistry, '$registrationMessages(address)', REGISTRATION_MESSAGE, padHex(address.toString())),
    read(call, teeRegistry, '$teeKeys(address)', TEE_KEYS, padHex(address.toString())),
  ]);
  const claimed = [keys.publicKeyX, keys.publicKeyY, keys.encPubKeyX, keys.encPubKeyY];
  if (BigInt(messageKey) === 0n || !claimed.every((key, i) => key.equals(Buffer32.fromString(registered[i])))) {
    throw new PortalError(`Registry ${teeRegistry} does not have the keys of enclave ${address}`);
  }
  return { address, keys };
}

async function readFreeze(call: L1Call, portal: EthAddress): Promise<PortalFreeze> {
  const [[archiveRoot], [checkpointNumber], [epochNumber], [checkpointCount]] = await Promise.all([
    read(call, portal, '$freezeArchive()', BYTES32),
    read(call, portal, '$freezeCheckpointNumber()', UINT256),
    read(call, portal, '$freezeEpochNumber()', UINT256),
    read(call, portal, '$freezeCheckpointCount()', UINT256),
  ]);
  return { archiveRoot: toFr(archiveRoot), checkpointNumber, epochNumber, checkpointCount };
}

async function read<const TOutputs extends readonly AbiParameter[]>(
  call: L1Call,
  contract: EthAddress,
  signature: string,
  outputs: TOutputs,
  args: Hex = '0x',
): Promise<DecodeAbiParametersReturnType<TOutputs>> {
  const data = await call(contract, concat([toFunctionSelector(signature), args]));
  try {
    if (data !== undefined) {
      return decodeAbiParameters(outputs, data);
    }
  } catch {
    // Any contract can return anything.
  }
  throw new PortalError(`Contract ${contract} did not return a valid value for ${signature}`);
}

function toFr(value: Hex): Fr {
  const number = BigInt(value);
  if (number >= Fr.MODULUS) {
    throw new PortalError(`${value} is not a field element`);
  }
  return new Fr(number);
}
