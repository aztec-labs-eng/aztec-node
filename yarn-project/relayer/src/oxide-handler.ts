import { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { LruMap } from '@aztec-labs/foundation/collection';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { RunningPromise } from '@aztec-labs/foundation/running-promise';
import { DateProvider } from '@aztec-labs/foundation/timer';
import {
  type ChainDataSource,
  EnclaveRejected,
  type EnclaveRequest,
  EnclaveUnavailable,
  type L1Call,
  PermanentError,
  type PortalDomain,
  PortalError,
  type PortalFreeze,
  ROUTER_ERROR_HEADER,
  type RegisteredEnclave,
  type VerifiedWithdrawal,
  type WithdrawalFinalizationInput,
  type WithdrawalFinalizationOutput,
  buildAttestationRequest,
  buildWithdrawalFinalizationInput,
  computeWithdrawalId,
  decodeAttestationResponse,
  getStepAfterFailure,
  isWithdrawalSpent,
  readPortalState,
  sealWithdrawalFinalization,
  toK1NoteSignature,
  verifyEnclaveKeys,
  verifyWithdrawalFinalization,
  verifyWithdrawalInTx,
} from '@aztec-labs/oxide-relay';
import {
  type LookupInputs,
  OXIDE_RESOLVED_ARGS_LENGTH,
  type OxideWithdrawal,
  decodeOxideWithdrawal,
  encodeOxideResolvedArgs,
} from '@aztec-labs/relay-lib';
import { Buffer } from 'buffer';

import {
  type ArgsHandler,
  type ArgsHandlerLimits,
  type ArgsLookup,
  type FoundArgs,
  assertArgsFit,
  toLookupContext,
  toLookupRejection,
} from './args-handler.js';
import type { ExpectedProof } from './expected-proofs.js';
import type { CanonicalL1State } from './l1-state.js';
import type { OutboundClient, OutboundProfile } from './outbound-client.js';
import { OutboundError, type OutboundErrorReason } from './outbound-error.js';
import { OutboundLimiter } from './outbound-limiter.js';
import type { OxideLookupConfig } from './oxide-config.js';
import { RelayRejectedError } from './rejection.js';

/** Most requests to fleets at a time, among those of all the servers of apps. */
const MAX_CONCURRENT = 8;
const MAX_CONCURRENT_PER_APP = 2;
const MAX_CONCURRENT_PER_FLEET = 2;

/** Each withdrawal needs two exchanges, for the keys of an enclave and for its signature. */
const RESERVED_ATTEMPTS = 2;

/** Several times what the transaction with the most effects needs, which the tests measure. */
const MAX_REQUEST_BYTES = 1024 * 1024;

/** Time for what a lookup reads from L1 and from the node. */
const LOCAL_TIME_MS = 30_000;

/** A signature has no deadline, and each use checks that the portal still takes it. This only frees its memory. */
const MAX_ARGS_AGE_MS = 3600_000;

/** Gas for each call to a portal or a registry, which only read a few values. */
const CALL_GAS_LIMIT = 1_000_000n;

/** How long to use the keys of an enclave without asking its fleet again. */
const PIN_LIFETIME_MS = 5 * 60_000;
const MAX_PINS = 256;

/** Least time to wait for a fleet without enclaves, or for another enclave after one that does not work. */
const FLEET_RETRY_MS = 60_000;

/** Wait after an answer that neither a fleet nor its router gives, such as while its server is replaced. */
const UNEXPECTED_ANSWER_RETRY_MS = 10 * 60_000;

/** How often to look if L1 still has the archive that an enclave is signing. */
const ARCHIVE_CHECK_INTERVAL_MS = 12_000;

/** Failures of the relayer itself, after which nothing is known about the enclave. */
const LOCAL_FAILURES: readonly OutboundErrorReason[] = [
  'busy',
  'preempted',
  'no-attempts-left',
  'invalid-url',
  'host-not-allowed',
  'request-too-large',
];

export type OxideHandlerDeps = {
  client: Pick<OutboundClient, 'send'>;
  /** The L2 chain of the node. */
  chain: ChainDataSource;
  /** The Outbox of the rollup of the node. */
  outbox: EthAddress;
  /** Takes the state of the last L1 block. */
  getL1State: () => Promise<Pick<CanonicalL1State, 'getArchiveRoot'>>;
  config: OxideLookupConfig;
  archiveCheckIntervalMs?: number;
  dateProvider?: DateProvider;
};

/** The archive that an enclave signs, after the last block of a checkpoint that is proven, or that will be. */
type Anchor = { checkpoint: CheckpointNumber; archiveRoot: Fr };

/** An enclave whose keys were in the registry of a portal. */
type Pin = { enclave: RegisteredEnclave; endsAt: number; /** Whether its last request failed. */ hasFailed: boolean };

/**
 * Gets the signature that finalizes a withdrawal from Oxide, from the fleet at the URL in the payload. The portal, its
 * registry and the fleet are of strangers, and there is no list of them. So before it sends the withdrawal to an enclave,
 * it checks on L1 that the portal is of the rollup of the node and that its registry has the keys of the enclave, and on L2
 * that the transaction made that withdrawal. Then it verifies what the enclave signs.
 *
 * Each lookup makes at most one request for the keys and one for the signature. The worker decides if there is another.
 *
 * An enclave signs any archive, and leaves it to the portal to check that it is proven. So a signature can be asked for
 * while the proof is made, but only used after it.
 */
export class OxideHandler implements ArgsHandler {
  public readonly limits: ArgsHandlerLimits;
  public readonly earlyTiming = 'on-l1';
  private readonly attestationProfile: OutboundProfile;
  private readonly finalizationProfile: OutboundProfile;
  private readonly pins = new LruMap<string, Pin>(MAX_PINS);
  private readonly dateProvider: DateProvider;
  private readonly log = createLogger('relayer:oxide');

  constructor(private readonly deps: OxideHandlerDeps) {
    const { attestationTimeoutMs, finalizationTimeoutMs } = deps.config;
    this.dateProvider = deps.dateProvider ?? new DateProvider();
    this.limits = {
      timeoutMs: attestationTimeoutMs + finalizationTimeoutMs + LOCAL_TIME_MS,
      maxArgsAgeMs: MAX_ARGS_AGE_MS,
      maxRunning: MAX_CONCURRENT,
    };
    const limiter = new OutboundLimiter(
      {
        maxConcurrent: MAX_CONCURRENT,
        maxConcurrentPerApp: MAX_CONCURRENT_PER_APP,
        maxConcurrentPerDestination: MAX_CONCURRENT_PER_FLEET,
        // The rate is the one that all the servers of apps have.
        destinationIntervalMs: 0,
        destinationBurst: 1,
      },
      this.dateProvider,
    );
    const profile = { maxRequestBytes: MAX_REQUEST_BYTES, reservedAttempts: RESERVED_ATTEMPTS, limiter };
    this.attestationProfile = { ...profile, timeoutMs: attestationTimeoutMs };
    this.finalizationProfile = { ...profile, timeoutMs: finalizationTimeoutMs };
  }

  public async lookUp(lookup: ArgsLookup): Promise<FoundArgs> {
    const { inputs, state } = lookup;
    const request = decodeOxideWithdrawal(inputs.payload);
    assertArgsFit(Buffer.alloc(OXIDE_RESOLVED_ARGS_LENGTH), inputs);
    try {
      const { domain, freeze } = await this.checkPortal(request.portal, inputs, state);
      const withdrawal = await this.checkWithdrawal(request, domain, inputs);
      if (await isWithdrawalSpent(toL1Call(state), domain.l1Portal, computeId(withdrawal))) {
        throw new RelayRejectedError('lookup-failed', 'new-state', 'The portal has already paid the withdrawal');
      }
      const anchor = await getAnchor(state, freeze, lookup.early?.proof);
      // Before anything is sent, since the node may not have what it takes.
      const input = await buildWithdrawalFinalizationInput(this.deps.chain, withdrawal, anchor.archiveRoot);
      // Nothing until here notices the signal.
      lookup.signal.throwIfAborted();
      const { enclave, output } = await this.requestSignature(lookup, withdrawal, anchor, input);
      const { r, s, v } = output.signature;
      const args = encodeOxideResolvedArgs({
        checkpointNumber: BigInt(anchor.checkpoint),
        withdrawalId: output.withdrawalId,
        signature: { r, s, yParity: v - 27 },
      });
      return { args, isValidOn: (later, proof) => isSignatureValid(later, domain, anchor, enclave, proof) };
    } catch (err) {
      throw toOxideRejection(err);
    }
  }

  /** Checks that a portal is of the rollup of the node, and that it can still pay the message of a request. */
  private async checkPortal(
    portal: EthAddress,
    { context, messages }: LookupInputs,
    state: CanonicalL1State,
  ): Promise<{ domain: PortalDomain; freeze: PortalFreeze | undefined }> {
    const { rollup, rollupVersion, outbox, l2Token, teeRegistry, freeze } = await readPortalState(
      toL1Call(state),
      portal,
    );
    const isOfNode =
      rollup.equals(context.rollup) &&
      rollupVersion === BigInt(context.rollupVersion) &&
      outbox.equals(this.deps.outbox);
    if (!isOfNode) {
      throw new RelayRejectedError('lookup-failed', 'never', `Portal ${portal} is not of the rollup of this node`);
    }
    if (freeze && !messages.every(({ witness }) => isBeforeFreeze(witness, freeze))) {
      throw new RelayRejectedError('lookup-failed', 'new-state', `Portal ${portal} was frozen before the withdrawal`);
    }
    const domain = { l1ChainId: context.l1ChainId, rollupVersion, l1Portal: portal, l2Token, teeRegistry };
    return { domain, freeze };
  }

  /** Checks that the message of a request is the one that the L2 token sent for a withdrawal. */
  private async checkWithdrawal(
    { signature, ...withdrawal }: OxideWithdrawal,
    domain: PortalDomain,
    { payload, messages }: LookupInputs,
  ): Promise<VerifiedWithdrawal> {
    if (messages.length !== 1) {
      throw new RelayRejectedError('lookup-failed', 'never', 'A withdrawal has to have exactly one message');
    }
    const { txHash, blockHash } = messages[0].sourceTx;
    const effect = await this.deps.chain.getTxEffect(txHash);
    if (!effect?.l2BlockHash.equals(blockHash)) {
      throw new RelayRejectedError('stale', 'new-state', `Transaction ${txHash} is no longer in the same block`);
    }
    const finalizationData = { ...withdrawal, withdrawalSignature: toK1NoteSignature(signature) };
    const verified = await verifyWithdrawalInTx(domain, { txHash, finalizationData }, effect);
    if (!verified.messageHash.equals(payload.messages[0].hash)) {
      throw new RelayRejectedError('lookup-failed', 'never', 'The message of the request is not of its withdrawal');
    }
    return verified;
  }

  /** Has an enclave sign a withdrawal, unless L1 replaces the archive in the meantime. */
  private async requestSignature(
    lookup: ArgsLookup,
    withdrawal: VerifiedWithdrawal,
    { checkpoint, archiveRoot }: Anchor,
    input: WithdrawalFinalizationInput,
  ): Promise<{ enclave: RegisteredEnclave; output: WithdrawalFinalizationOutput }> {
    const replaced = new AbortController();
    const checkArchive = async () => {
      const state = await this.deps.getL1State();
      if (!(await state.getArchiveRoot(checkpoint)).equals(archiveRoot)) {
        const message = `L1 replaced the archive of checkpoint ${checkpoint}`;
        replaced.abort(new RelayRejectedError('lookup-failed', 'after-error', message));
      }
    };
    const intervalMs = this.deps.archiveCheckIntervalMs ?? ARCHIVE_CHECK_INTERVAL_MS;
    const watcher = new RunningPromise(checkArchive, this.log, intervalMs, () => {
      // If L1 does not work, whoever uses the signature finds out.
    });
    watcher.start();
    try {
      const signal = AbortSignal.any([lookup.signal, replaced.signal]);
      const output = await this.askFleet({ ...lookup, signal }, withdrawal, archiveRoot, input);
      signal.throwIfAborted();
      return output;
    } finally {
      void watcher.stop();
    }
  }

  private async askFleet(
    lookup: ArgsLookup,
    withdrawal: VerifiedWithdrawal,
    archiveRoot: Fr,
    input: WithdrawalFinalizationInput,
  ): Promise<{ enclave: RegisteredEnclave; output: WithdrawalFinalizationOutput }> {
    const { domain } = withdrawal;
    const url = lookup.inputs.payload.handlerData.toString('utf8');
    const pinKey = `${domain.l1Portal}:${domain.teeRegistry}:${url}`;
    const pin = await this.pinEnclave(lookup, domain, url, pinKey);
    const { enclave } = pin;
    try {
      const sealed = await sealWithdrawalFinalization(enclave, domain, input);
      const output = await sealed.openResponse(await this.post(lookup, url, sealed, this.finalizationProfile));
      verifyWithdrawalFinalization(withdrawal, archiveRoot, enclave.address, output);
      pin.hasFailed = false;
      return { enclave, output };
    } catch (err) {
      if (saysSomethingOfEnclave(err)) {
        const isBroken = err instanceof EnclaveRejected || err instanceof PortalError;
        const canStay = !isBroken && getNextStep(err, pin.hasFailed) === 'resend';
        pin.hasFailed = true;
        if (!canStay && this.pins.get(pinKey) === pin) {
          this.pins.delete(pinKey);
        }
      }
      throw err;
    }
  }

  /** Returns an enclave of a fleet whose keys are in the registry of the portal. */
  private async pinEnclave(lookup: ArgsLookup, domain: PortalDomain, url: string, pinKey: string): Promise<Pin> {
    const call = toL1Call(lookup.state);
    const pinned = this.pins.get(pinKey);
    if (pinned && this.dateProvider.now() < pinned.endsAt && (await isRegistered(call, domain, pinned.enclave))) {
      return pinned;
    }
    this.pins.delete(pinKey);
    const response = await this.post(lookup, url, buildAttestationRequest(), this.attestationProfile);
    const enclave = await verifyEnclaveKeys(call, domain, decodeAttestationResponse(response));
    const pin = { enclave, endsAt: this.dateProvider.now() + PIN_LIFETIME_MS, hasFailed: false };
    this.pins.set(pinKey, pin);
    return pin;
  }

  private async post(
    lookup: ArgsLookup,
    url: string,
    { headers, body }: EnclaveRequest,
    profile: OutboundProfile,
  ): Promise<Buffer> {
    const { signal } = lookup;
    const context = { ...toLookupContext(lookup), profile };
    const response = await this.deps.client.send(context, { url, method: 'POST', headers, body, signal });
    return response.body;
  }
}

/**
 * Returns the last archive that a portal takes, or that it will take after a proof. It is always one that the rollup has.
 * @param expected - The proof that the withdrawal waits for, if any.
 */
async function getAnchor(
  state: CanonicalL1State,
  freeze: PortalFreeze | undefined,
  expected: ExpectedProof | undefined,
): Promise<Anchor> {
  const last = expected?.toCheckpoint ?? (await state.getProvenCheckpoint());
  if (freeze && freeze.checkpointNumber > BigInt(last)) {
    throw new PortalError('The portal was frozen at a checkpoint that is not proven');
  }
  if (expected && !(await state.getArchiveRoot(last)).equals(expected.endArchiveRoot)) {
    throw new RelayRejectedError('stale', 'new-state', `L1 has another archive for checkpoint ${last}`);
  }
  const checkpoint = freeze ? CheckpointNumber.fromBigInt(freeze.checkpointNumber) : last;
  const archiveRoot = await state.getArchiveRoot(checkpoint);
  if (freeze && !freeze.archiveRoot.equals(archiveRoot)) {
    throw new PortalError('The portal was frozen with an archive that the rollup does not have');
  }
  return { checkpoint, archiveRoot };
}

/**
 * Returns whether a portal takes a signature on some L1 state, as far as the archive and the enclave are concerned.
 * @param proof - One that will be mined right before the call, if any.
 */
async function isSignatureValid(
  state: CanonicalL1State,
  domain: PortalDomain,
  { checkpoint, archiveRoot }: Anchor,
  enclave: RegisteredEnclave,
  proof?: ExpectedProof,
): Promise<boolean> {
  // It may have been signed before the proof, and an L1 reorg can undo that proof.
  if (checkpoint > (proof?.toCheckpoint ?? (await state.getProvenCheckpoint()))) {
    return false;
  }
  if (!(await state.getArchiveRoot(checkpoint)).equals(archiveRoot)) {
    return false;
  }
  const call = toL1Call(state);
  try {
    const { freeze } = await readPortalState(call, domain.l1Portal);
    return (!freeze || BigInt(checkpoint) <= freeze.checkpointNumber) && (await isRegistered(call, domain, enclave));
  } catch (err) {
    if (err instanceof PortalError) {
      return false;
    }
    throw err;
  }
}

async function isRegistered(call: L1Call, domain: PortalDomain, { keys }: RegisteredEnclave): Promise<boolean> {
  try {
    await verifyEnclaveKeys(call, domain, keys);
    return true;
  } catch (err) {
    if (err instanceof PortalError) {
      return false;
    }
    throw err;
  }
}

/** Returns whether a frozen portal can consume the message of a witness. */
function isBeforeFreeze(
  { epoch, numCheckpointsInEpoch }: { epoch: bigint; numCheckpointsInEpoch: bigint },
  { epochNumber, checkpointCount }: PortalFreeze,
): boolean {
  return epoch < epochNumber || (epoch === epochNumber && numCheckpointsInEpoch <= checkpointCount);
}

function computeId({ txHash, messageHash }: VerifiedWithdrawal) {
  return computeWithdrawalId(txHash, messageHash);
}

function toL1Call(state: Pick<CanonicalL1State, 'call'>): L1Call {
  return async (to, data) => {
    const result = await state.call({ to: to.toString(), data, gasLimit: CALL_GAS_LIMIT });
    return result.status === 'success' ? result.data : undefined;
  };
}

function saysSomethingOfEnclave(err: unknown): boolean {
  return err instanceof OutboundError
    ? !LOCAL_FAILURES.includes(err.reason)
    : err instanceof EnclaveRejected || err instanceof EnclaveUnavailable || err instanceof PortalError;
}

function getNextStep(err: unknown, isResent: boolean): ReturnType<typeof getStepAfterFailure> {
  return getStepAfterFailure(getRouterError(err), isResent);
}

function getRouterError(err: unknown): string | null {
  return err instanceof OutboundError ? (err.response?.headers.get(ROUTER_ERROR_HEADER) ?? null) : null;
}

/** Decides when to try again. What fails in L1 or in the node is thrown as it is. */
function toOxideRejection(err: unknown): unknown {
  if (err instanceof OutboundError) {
    if (LOCAL_FAILURES.includes(err.reason)) {
      return toLookupRejection(err);
    }
    // Any other answer can be of something in front of the fleet, for a while. The attempts of the request are the limit.
    const isOfRouter = getRouterError(err) !== null;
    const retryAfterMs = err.retryAfterMs ?? (isOfRouter ? 0 : UNEXPECTED_ANSWER_RETRY_MS);
    const minDelayMs = getNextStep(err, false) === 'stop' ? FLEET_RETRY_MS : 0;
    return retryAfter(Math.max(retryAfterMs, minDelayMs), err.message);
  }
  if (err instanceof EnclaveUnavailable) {
    return retryAfter(FLEET_RETRY_MS, 'The fleet did not return a valid response');
  }
  if (err instanceof EnclaveRejected) {
    // Of what it checks, only the signature with which the withdrawal was authorized on L2 was not checked before.
    return retryAfter(FLEET_RETRY_MS, toPrintable(err.message));
  }
  if (err instanceof PermanentError) {
    return new RelayRejectedError('lookup-failed', 'never', err.message);
  }
  return err instanceof PortalError ? new RelayRejectedError('lookup-failed', 'new-state', err.message) : err;
}

function retryAfter(retryAfterMs: number, message: string): RelayRejectedError {
  return new RelayRejectedError('lookup-failed', 'after-error', message, { retryAfterMs });
}

/** Takes away what could change the lines of a log, since strangers choose the text. */
function toPrintable(text: string): string {
  return text.replace(/[^\x20-\x7e]/g, '?');
}
