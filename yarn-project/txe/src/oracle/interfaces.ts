import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { ChangeSetId, MessagingSecretStrategy } from '@aztec-labs/pxe/server';
import type { IUtilityExecutionOracle, Option, PostQuantumPublicKeyData } from '@aztec-labs/pxe/simulator';
import type { EventSelector, FunctionSelector } from '@aztec-labs/stdlib/abi';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { CompleteAddress } from '@aztec-labs/stdlib/contract';
import type { GasSettings } from '@aztec-labs/stdlib/gas';
import type { UInt64 } from '@aztec-labs/stdlib/types';

import type { TxEffectsData } from './noir-structs/tx_effects_data.js';

// These interfaces complement the ones defined in PXE, and combined with those contain the full list of oracles used by
// aztec-nr. In particular, these include the ones needed to run Brillig code associated to #[external("public")] functions that has
// not been transpiled (e.g. in the context of a Noir test) as well as the ones associated with managing the state of
// such a Noir test (deploying contracts, manipulating block time, making calls, etc) - the so called 'top level test
// context'.

/**
 * Oracle methods associated with the execution of an Aztec #[external("public")] function.
 *
 * Note that real contracts have their Brillig calls to these be transpiled into opcodes, the oracles are only executed
 * as such when running the original Brillig code, e.g. when invoking functions that interact with a PublicContext
 * directly in a Noir test.
 */
export interface IAvmExecutionOracle {
  isAvm: true;

  address(): Promise<AztecAddress>;
  sender(): Promise<AztecAddress>;
  blockNumber(): Promise<BlockNumber>;
  timestamp(): Promise<bigint>;
  isStaticCall(): Promise<boolean>;
  chainId(): Promise<Fr>;
  version(): Promise<Fr>;
  emitNullifier(nullifier: Fr): Promise<void>;
  emitNoteHash(noteHash: Fr): Promise<void>;
  nullifierExists(siloedNullifier: Fr): Promise<boolean>;
  storageWrite(slot: Fr, value: Fr): Promise<void>;
  storageRead(slot: Fr, contractAddress: AztecAddress): Promise<Fr>;
  getContractInstanceDeployer(address: AztecAddress): Promise<{ member: Fr; exists: boolean }[]>;
  getContractInstanceClassId(address: AztecAddress): Promise<{ member: Fr; exists: boolean }[]>;
  getContractInstanceInitializationHash(address: AztecAddress): Promise<{ member: Fr; exists: boolean }[]>;
  getContractInstanceImmutablesHash(address: AztecAddress): Promise<{ member: Fr; exists: boolean }[]>;
  returndataSize(): Promise<number>;
  returndataCopy(rdOffset: number, copySize: number): Promise<Fr[]>;
  call(l2Gas: number, daGas: number, address: AztecAddress, argsLength: number, args: Fr[]): Promise<void>;
  staticCall(l2Gas: number, daGas: number, address: AztecAddress, argsLength: number, args: Fr[]): Promise<void>;
  successCopy(): Promise<boolean>;
}

/**
 * Oracle methods associated with the execution of an Aztec Noir test.
 *
 * These include the ephemeral array oracles, so that a test can read the ephemeral arrays TXE oracles return.
 */
export interface ITxeExecutionOracle
  extends Pick<
    IUtilityExecutionOracle,
    | 'pushEphemeral'
    | 'popEphemeral'
    | 'getEphemeral'
    | 'setEphemeral'
    | 'getEphemeralLen'
    | 'removeEphemeral'
    | 'clearEphemeral'
  > {
  isTxe: true;

  getDefaultAddress(): AztecAddress;
  getNextBlockNumber(): Promise<BlockNumber>;
  getNextBlockTimestamp(): Promise<UInt64>;
  advanceBlocksBy(blocks: number): Promise<void>;
  advanceTimestampBy(duration: UInt64): void;
  deploy(
    contractPath: string,
    initializer: string,
    args: Fr[],
    secret: Fr,
    salt: Fr,
    deployer: AztecAddress,
    immutablesHash: Fr,
  ): Promise<Fr[]>;
  createAccount(secret: Fr, partialAddress: Fr): Promise<CompleteAddress>;
  addAccount(secret: Fr): Promise<CompleteAddress>;
  /** Derives the post-quantum public key of an account whose keys the test environment holds. */
  derivePostQuantumPublicKey(account: AztecAddress): Promise<PostQuantumPublicKeyData>;
  addAuthWitness(address: AztecAddress, messageHash: Fr): Promise<void>;
  sendL1ToL2Message(
    publicContentHash: Fr,
    privateContentHash: Fr,
    sender: EthAddress,
    recipient: AztecAddress,
  ): Promise<Fr>;
  /**
   * Configures the messaging secret strategy the test's simulated wallet resolves for each delivery mode. A `none`
   * clears that mode, so it falls back to the default strategy (or, when both modes end up unset, to no hook at all).
   */
  setMessagingSecretStrategies(
    unconstrainedStrategy: Option<MessagingSecretStrategy>,
    constrainedStrategy: Option<MessagingSecretStrategy>,
  ): void;
  /**
   * Configures whether the test's simulated wallet authorizes every cross-contract utility call target.
   */
  setAuthorizeAllUtilityCallTargets(authorizeAll: boolean): void;
  /**
   * Configures whether the test's simulated wallet signs interactive handshakes for their recipients.
   */
  setSignInteractiveHandshakes(sign: boolean): void;
  getLastBlockTimestamp(): Promise<bigint>;
  getLastTxEffects(): Promise<TxEffectsData>;
  getPrivateEvents(
    selector: EventSelector,
    contractAddress: AztecAddress,
    scope: AztecAddress,
    changeSetId: ChangeSetId,
  ): Promise<Fr[][]>;
  privateCallNewFlow(
    from: AztecAddress | undefined,
    targetContractAddress: AztecAddress,
    functionSelector: FunctionSelector,
    args: Fr[],
    argsHash: Fr,
    isStaticCall: boolean,
    additionalScopes: AztecAddress[],
    changeSetId: ChangeSetId,
    authorizedUtilityCallTargets: AztecAddress[],
    gasSettings: GasSettings,
  ): Promise<{ returnValues: Fr[]; offchainEffects: Fr[][] }>;
  executeUtilityFunction(
    from: AztecAddress | undefined,
    targetContractAddress: AztecAddress,
    functionSelector: FunctionSelector,
    args: Fr[],
    scopes: AztecAddress[],
    changeSetId: ChangeSetId,
    authorizedUtilityCallTargets: AztecAddress[],
  ): Promise<Fr[]>;
  publicCallNewFlow(
    from: AztecAddress | undefined,
    targetContractAddress: AztecAddress,
    calldata: Fr[],
    isStaticCall: boolean,
    gasSettings: GasSettings,
  ): Promise<Fr[]>;
  // TODO(F-335): Drop this from here as it's not a real oracle handler - it's only called from
  // RPCTranslator::txeGetPrivateEvents and never from Noir.
  syncContractNonOracleMethod(
    contractAddress: AztecAddress,
    scope: AztecAddress,
    changeSetId: ChangeSetId,
  ): Promise<void>;
}
