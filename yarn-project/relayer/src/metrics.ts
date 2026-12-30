import type { IPublisherManagerMetrics, PublisherBalanceSnapshot } from '@aztec-labs/ethereum/publisher-manager';
import { getKeys } from '@aztec-labs/foundation/collection';
import type { DateProvider } from '@aztec-labs/foundation/timer';
import type { StoreSize } from '@aztec-labs/kv-store';
import {
  ProofRecordingStatuses,
  type PublishedProofCounter,
  type RelayerState,
  RelayerStates,
  type RelayerVault,
} from '@aztec-labs/stdlib/interfaces/server';
import {
  Attributes,
  type BatchObservableResult,
  type Histogram,
  LmdbMetrics,
  Metrics,
  type ObservableGauge,
  type ObservableResult,
  type TelemetryClient,
  TelemetryClientWithAttributes,
  type UpDownCounter,
  createUpDownCounterWithDefault,
} from '@aztec-labs/telemetry-client';
import { formatEther, formatUnits } from 'viem';

import {
  ACCOUNTING_WINDOWS,
  EARNED_COMPONENTS,
  FEE_STATUSES,
  FEE_TYPES,
  type FeeRoute,
  type FeeType,
} from './accounting-ledger.js';
import type { AccountingSnapshot } from './accounting-tracker.js';
import type { NodeDeployment } from './deployment.js';
import { RELEASE_REASONS, type ReleaseReason } from './in-flight-ledger.js';
import type { CanonicalL1State } from './l1-state.js';
import { OUTBOUND_ERROR_REASONS, type OutboundErrorReason } from './outbound-error.js';
import { RELAY_REJECTION_CODES, type RelayRejectionCode } from './rejection.js';
import { computeRelayerId } from './relayer-identity.js';
import type { RelayerMode } from './relayer-mode.js';
import type { RelayerSettings } from './settings.js';
import { VAULT_ACTIONS, type VaultAction } from './work-keys.js';

/** Wraps the telemetry client of the node so every relayer metric carries the name of this relayer. */
export function createRelayerTelemetry(
  client: TelemetryClient,
  settings: Pick<RelayerSettings, 'id' | 'payee' | 'settlement'>,
  vault: Pick<RelayerVault, 'address'>,
  node: Pick<NodeDeployment, 'l1ChainId' | 'rollupAddress'>,
): { id: string; telemetry: TelemetryClient } {
  const id =
    settings.id ??
    computeRelayerId(node, {
      vault: vault.address,
      payee: settings.payee,
      proverIds: settings.settlement.proverIds,
    });
  return { id, telemetry: new TelemetryClientWithAttributes(client, { [Attributes.RELAYER_ID]: id }) };
}

/** Counts the proofs of the node that L1 accepted, by whether the relay vault got them. */
export function createPublishedProofCounter(client: TelemetryClient): PublishedProofCounter {
  const publishedProofs = createUpDownCounterWithDefault(
    client.getMeter('Relayer'),
    Metrics.RELAYER_PROOF_RECORDING_COUNT,
    { [Attributes.STATUS]: [...ProofRecordingStatuses] },
  );
  return { countPublished: status => publishedProofs.add(1, { [Attributes.STATUS]: status }) };
}

/** Telemetry of the relayer. Reads the state when metrics are exported. */
export class RelayerMetrics {
  constructor(
    client: TelemetryClient,
    private readonly getState: () => RelayerState,
  ) {
    client.getMeter('Relayer').createObservableGauge(Metrics.RELAYER_STATE).addCallback(this.observe);
  }

  private observe = (observer: ObservableResult): void => {
    const current = this.getState();
    for (const state of RelayerStates) {
      observer.observe(state === current ? 1 : 0, { [Attributes.STATUS]: state });
    }
  };
}

/** What does not change while a relayer runs. */
export type RelayerInfo = {
  mode: RelayerMode;
  rollupVersion: number;
  /** Most that it pays per gas to settle and collect, in wei. */
  maxSettlementGasPrice: bigint;
};

/** The L1 prices that the relayer goes by. Each is unset while it is not known, or is old. */
export type L1Prices = {
  /** The last L1 block. */
  head?: Pick<CanonicalL1State, 'nextBlock' | 'ethPerFeeAsset'>;
  /** Base fee that only the cheapest blocks were below, in wei. */
  lowBaseFee?: bigint;
};

/** Telemetry of what the relayer is, and of the L1 prices that it goes by. */
export class RelayerInfoMetrics {
  constructor(
    client: TelemetryClient,
    { mode, rollupVersion, maxSettlementGasPrice }: RelayerInfo,
    getPrices: () => L1Prices,
    dateProvider: DateProvider,
  ) {
    const meter = client.getMeter('Relayer');
    const info = meter.createObservableGauge(Metrics.RELAYER_INFO);
    const exportedAt = meter.createObservableGauge(Metrics.RELAYER_EXPORTED_AT);
    const ethPerAztec = meter.createObservableGauge(Metrics.RELAYER_ETH_PER_AZTEC);
    const nextBaseFee = meter.createObservableGauge(Metrics.RELAYER_NEXT_BASE_FEE);
    const lowBaseFee = meter.createObservableGauge(Metrics.RELAYER_LOW_BASE_FEE);
    const maxGasPrice = meter.createObservableGauge(Metrics.RELAYER_SETTLEMENT_MAX_GAS_PRICE);
    const isValid = meter.createObservableGauge(Metrics.RELAYER_SNAPSHOT_VALID);
    meter.addBatchObservableCallback(
      observer => {
        const { head, lowBaseFee: low } = getPrices();
        observer.observe(info, 1, { [Attributes.ROLE]: mode, [Attributes.AZTEC_ROLLUP_VERSION]: rollupVersion });
        observer.observe(exportedAt, dateProvider.now() / 1000);
        observer.observe(maxGasPrice, Number(maxSettlementGasPrice));
        // A gauge that is not observed goes on with its last value, so these have to say when the others are not known.
        observer.observe(isValid, head ? 1 : 0, { [Attributes.SOURCE]: 'head' });
        observer.observe(isValid, low === undefined ? 0 : 1, { [Attributes.SOURCE]: 'history' });
        if (head) {
          observer.observe(ethPerAztec, parseFloat(formatUnits(head.ethPerFeeAsset, 12)));
          observer.observe(nextBaseFee, Number(head.nextBlock.baseFee));
        }
        if (low !== undefined) {
          observer.observe(lowBaseFee, Number(low));
        }
      },
      [info, exportedAt, ethPerAztec, nextBaseFee, lowBaseFee, maxGasPrice, isValid],
    );
  }
}

/** How the relayer and the prover send each kind of transaction. The fees of any of them are there from the start, as 0. */
const ROUTES_BY_FEE_TYPE: Record<FeeType, FeeRoute[]> = {
  ['execution']: ['ordinary', 'private', 'bundle'],
  ['settle']: ['ordinary'],
  ['collect']: ['ordinary'],
  ['discretionary_proof']: ['ordinary', 'private', 'bundle'],
  ['mandatory_proof']: ['ordinary', 'private', 'bundle'],
};

/** Telemetry of what the operator earned and paid. Only a relayer that does the accounting has it. */
export class AccountingMetrics {
  /** @param getSnapshot - Returns undefined while nothing is known. */
  constructor(client: TelemetryClient, getSnapshot: () => AccountingSnapshot | undefined) {
    const meter = client.getMeter('Relayer');
    const asOf = meter.createObservableGauge(Metrics.RELAYER_ACCOUNTING_AS_OF);
    const complete = meter.createObservableGauge(Metrics.RELAYER_WINDOW_COMPLETE);
    const earnedAztec = meter.createObservableGauge(Metrics.RELAYER_WINDOW_EARNED_AZTEC);
    const earnedEth = meter.createObservableGauge(Metrics.RELAYER_WINDOW_EARNED_ETH);
    const collectedAztec = meter.createObservableGauge(Metrics.RELAYER_WINDOW_COLLECTED_AZTEC);
    const collectedEth = meter.createObservableGauge(Metrics.RELAYER_WINDOW_COLLECTED_ETH);
    const fees = meter.createObservableGauge(Metrics.RELAYER_WINDOW_FEES);
    const unpaid = meter.createObservableGauge(Metrics.RELAYER_WINDOW_UNPAID);
    const unpaidCount = meter.createObservableGauge(Metrics.RELAYER_WINDOW_UNPAID_COUNT);
    meter.addBatchObservableCallback(
      observer => {
        const snapshot = getSnapshot();
        if (!snapshot) {
          // A gauge that is not observed goes on with its last value, so this has to say that the others are not known.
          getKeys(ACCOUNTING_WINDOWS).forEach(window => observer.observe(complete, 0, { [Attributes.WINDOW]: window }));
          return;
        }
        observer.observe(asOf, Number(snapshot.asOf));
        for (const { window, isComplete, totals } of snapshot.windows) {
          const attributes = { [Attributes.WINDOW]: window };
          observer.observe(complete, isComplete ? 1 : 0, attributes);
          for (const component of EARNED_COMPONENTS) {
            const { aztec, wei } = totals.earned[component];
            observer.observe(earnedAztec, toAztec(aztec), { ...attributes, [Attributes.COMPONENT]: component });
            observer.observe(earnedEth, toEth(wei), { ...attributes, [Attributes.COMPONENT]: component });
          }
          observer.observe(collectedAztec, toAztec(totals.collected.aztec), attributes);
          observer.observe(collectedEth, toEth(totals.collected.wei), attributes);
          for (const type of FEE_TYPES) {
            for (const route of ROUTES_BY_FEE_TYPE[type]) {
              for (const status of FEE_STATUSES) {
                observer.observe(fees, toEth(totals.getFees(type, route, status)), {
                  ...attributes,
                  [Attributes.L1_TX_TYPE]: type,
                  [Attributes.ROUTE]: route,
                  [Attributes.STATUS]: status,
                });
              }
            }
          }
          observer.observe(unpaid, toEth(totals.unpaid.cost), attributes);
          observer.observe(unpaidCount, totals.unpaid.count, attributes);
        }
      },
      [asOf, complete, earnedAztec, earnedEth, collectedAztec, collectedEth, fees, unpaid, unpaidCount],
    );
  }
}

/** What the store of requests takes. */
export type RequestStoreSize = {
  requests: number;
  payloadBytes: number;
  /** Share of the store that has requests to settle. */
  retainedRatio: number;
  database: StoreSize;
};

/** Telemetry of the requests that the relayer finds and keeps. */
export class RequestTrackerMetrics {
  private readonly found: UpDownCounter;
  private readonly withoutPayload: UpDownCounter;
  private readonly rejected: UpDownCounter;
  private readonly storedRequests: ObservableGauge;
  private readonly storedPayloads: ObservableGauge;
  private readonly retainedRatio: ObservableGauge;

  /** @param getSize - Returns undefined while the store is closed. */
  constructor(
    client: TelemetryClient,
    private readonly getSize: () => Promise<RequestStoreSize | undefined>,
  ) {
    const meter = client.getMeter('Relayer');
    this.found = createUpDownCounterWithDefault(meter, Metrics.RELAYER_REQUEST_FOUND_COUNT);
    this.withoutPayload = createUpDownCounterWithDefault(meter, Metrics.RELAYER_REQUEST_WITHOUT_PAYLOAD_COUNT, []);
    this.rejected = createUpDownCounterWithDefault(meter, Metrics.RELAYER_REQUEST_REJECTED_COUNT, []);
    this.storedRequests = meter.createObservableGauge(Metrics.RELAYER_REQUEST_STORE_COUNT);
    this.storedPayloads = meter.createObservableGauge(Metrics.RELAYER_REQUEST_STORE_PAYLOAD_SIZE);
    this.retainedRatio = meter.createObservableGauge(Metrics.RELAYER_REQUEST_STORE_RETAINED_RATIO);
    meter.addBatchObservableCallback(this.observeSize, [this.storedRequests, this.storedPayloads, this.retainedRatio]);
    new LmdbMetrics(meter, { [Attributes.DB_DATA_TYPE]: 'relay-requests' }, async () => {
      const size = await this.getSize();
      return size?.database ?? { mappingSize: 0, physicalFileSize: 0, actualSize: 0, numItems: 0 };
    });
  }

  public recordFound(count: number): void {
    this.found.add(count);
  }

  /** @param reason - Why the relayer will not have a payload for the requests. */
  public recordWithoutPayload(reason: string, count = 1): void {
    this.withoutPayload.add(count, { [Attributes.ERROR_TYPE]: reason });
  }

  /** @param reason - Why an event of the ledger is not a request. */
  public recordRejected(reason: string): void {
    this.rejected.add(1, { [Attributes.ERROR_TYPE]: reason });
  }

  private observeSize = async (observer: BatchObservableResult): Promise<void> => {
    const size = await this.getSize();
    if (size) {
      observer.observe(this.storedRequests, size.requests);
      observer.observe(this.storedPayloads, size.payloadBytes);
      observer.observe(this.retainedRatio, size.retainedRatio);
    }
  };
}

const EARLY_LOOKUP_STATUSES = ['ready', 'running', 'missing'] as const;

/** How the early lookup of a request is: it found the arguments, it still can, or neither. */
export type EarlyLookupStatus = (typeof EARLY_LOOKUP_STATUSES)[number];

/** Telemetry of the requests that the relayer tries to execute. */
export class RelayWorkerMetrics {
  private readonly rejected: UpDownCounter;
  private readonly lookupsAtProof: UpDownCounter;

  constructor(client: TelemetryClient, getQueueSize: () => number) {
    const meter = client.getMeter('Relayer');
    this.rejected = createUpDownCounterWithDefault(meter, Metrics.RELAYER_EXECUTION_REJECTED_COUNT, {
      [Attributes.ERROR_TYPE]: [...RELAY_REJECTION_CODES],
    });
    this.lookupsAtProof = createUpDownCounterWithDefault(meter, Metrics.RELAYER_LOOKUP_AT_PROOF_COUNT, {
      [Attributes.STATUS]: [...EARLY_LOOKUP_STATUSES],
    });
    meter
      .createObservableGauge(Metrics.RELAYER_EXECUTION_QUEUE_COUNT)
      .addCallback(observer => observer.observe(getQueueSize()));
  }

  /** @param status - How the lookup of a request was when its proof landed. */
  public recordLookupAtProof(status: EarlyLookupStatus): void {
    this.lookupsAtProof.add(1, { [Attributes.STATUS]: status });
  }

  /** @param code - Why the request could not be executed. */
  public recordRejected(code: RelayRejectionCode): void {
    this.rejected.add(1, { [Attributes.ERROR_TYPE]: code });
  }
}

const EXIT_PLAN_RESULTS = ['signed', 'none', 'failed'] as const;
const SIMULATED_EXIT_RESULTS = ['passed', 'dropped'] as const;

/** Telemetry of the exits that the relayer prepares to go in the same block as a proof. */
export class ExitPlannerMetrics {
  private readonly plans: UpDownCounter;
  private readonly simulated: UpDownCounter;
  private readonly freePlaces: UpDownCounter;
  private readonly forgoneProfit: UpDownCounter;
  private readonly timeLeft: Histogram;

  constructor(client: TelemetryClient) {
    const meter = client.getMeter('Relayer');
    this.plans = createUpDownCounterWithDefault(meter, Metrics.RELAYER_EXIT_PLAN_COUNT, {
      [Attributes.STATUS]: [...EXIT_PLAN_RESULTS],
    });
    this.simulated = createUpDownCounterWithDefault(meter, Metrics.RELAYER_EXIT_PLAN_SIMULATED_COUNT, {
      [Attributes.STATUS]: [...SIMULATED_EXIT_RESULTS],
    });
    this.freePlaces = createUpDownCounterWithDefault(meter, Metrics.RELAYER_EXIT_PLAN_FREE_PLACE_COUNT);
    this.forgoneProfit = createUpDownCounterWithDefault(meter, Metrics.RELAYER_EXIT_PLAN_FORGONE_PROFIT);
    this.timeLeft = meter.createHistogram(Metrics.RELAYER_EXIT_PLAN_TIME_LEFT);
  }

  /** Counts the exits of a bundle that its last simulation kept and left out. */
  public recordSimulated(passed: number, dropped: number): void {
    this.simulated.add(passed, { [Attributes.STATUS]: 'passed' });
    this.simulated.add(dropped, { [Attributes.STATUS]: 'dropped' });
  }

  /**
   * Counts a plan whose simulation left exits out, while others had no room or no account.
   * @param profit - What those that could have taken their places would have earned, in wei.
   */
  public recordFreePlaces(profit: bigint): void {
    this.freePlaces.add(1);
    this.forgoneProfit.add(toEth(profit));
  }

  /** @param timeLeftMs - Time until the slot of the L1 block of a plan with candidates, when it starts. */
  public recordTimeLeft(timeLeftMs: number): void {
    this.timeLeft.record(Math.max(0, timeLeftMs));
  }

  /** @param result - Whether there was an exit for a proof, or an error that is not of any request. */
  public recordPlan(result: (typeof EXIT_PLAN_RESULTS)[number]): void {
    this.plans.add(1, { [Attributes.STATUS]: result });
  }
}

/** Bounds for the L1 blocks that something takes, from the same block to several epochs. */
const BLOCK_COUNT_BUCKETS = [0, 1, 2, 3, 5, 10, 20, 50, 100, 200, 500];

/** Telemetry of the time between a checkpoint, its proof and the executions that needed it. */
export class ProofLatencyMetrics {
  private readonly proofWait: Histogram;
  private readonly executionDelay: Histogram;

  constructor(client: TelemetryClient) {
    const meter = client.getMeter('Relayer');
    const options = { advice: { explicitBucketBoundaries: BLOCK_COUNT_BUCKETS } };
    this.proofWait = meter.createHistogram(Metrics.RELAYER_PROOF_WAIT, options);
    this.executionDelay = meter.createHistogram(Metrics.RELAYER_EXECUTION_PROOF_DELAY, options);
  }

  /**
   * Records an execution, with both times in L1 blocks.
   * @param proofWait - From the checkpoint to its proof.
   * @param executionDelay - From the proof to the execution.
   */
  public record(proofWait: number, executionDelay: number): void {
    this.proofWait.record(proofWait);
    this.executionDelay.record(executionDelay);
  }
}

/** Telemetry of the requests to the servers of apps. Has nothing that an app chooses. */
export class OutboundMetrics {
  private readonly requests: UpDownCounter;

  constructor(client: TelemetryClient) {
    this.requests = createUpDownCounterWithDefault(client.getMeter('Relayer'), Metrics.RELAYER_OUTBOUND_REQUEST_COUNT, {
      [Attributes.STATUS]: ['ok', ...OUTBOUND_ERROR_REASONS],
    });
  }

  public recordRequest(result: 'ok' | OutboundErrorReason): void {
    this.requests.add(1, { [Attributes.STATUS]: result });
  }
}

const DELIVERY_STATUSES = ['accepted', 'refused', 'unknown'] as const;
const EXECUTION_OUTCOMES = ['included', 'reverted', 'lost', 'missed'] as const;

/**
 * What became of a transaction that executes a request, once it is final:
 * - `included`: it executed the request.
 * - `reverted`: it was mined and failed, and nobody else had executed the request.
 * - `lost`: someone else executed the request. It may have been mined and failed, or not mined.
 * - `missed`: another transaction used its nonce.
 */
export type ExecutionOutcome = (typeof EXECUTION_OUTCOMES)[number];

/** How the L1 accounts of the relayer are doing. */
export type AccountUsage = {
  /** Accounts that can sign now. */
  freeAccounts: number;
  /** L1 blocks since the target of the oldest transaction whose nonce is unused, or 0 if there is none. */
  unresolvedAge: number;
};

/** Telemetry of the executions that the relayer sends, and of the accounts that send them. */
export class RelaySenderMetrics implements IPublisherManagerMetrics {
  private readonly sent: UpDownCounter;
  private readonly outcomes: UpDownCounter;
  private readonly cost: UpDownCounter;
  private readonly income: UpDownCounter;
  private balances: PublisherBalanceSnapshot | undefined;

  /** @param getAccounts - Returns undefined while the accounts are not in use. */
  constructor(client: TelemetryClient, getAccounts: () => { freeAccounts: number; unresolvedAge: number } | undefined) {
    const meter = client.getMeter('Relayer');
    this.sent = createUpDownCounterWithDefault(meter, Metrics.RELAYER_EXECUTION_SENT_COUNT, {
      [Attributes.STATUS]: [...DELIVERY_STATUSES],
    });
    const outcomes = { [Attributes.STATUS]: [...EXECUTION_OUTCOMES] };
    this.outcomes = createUpDownCounterWithDefault(meter, Metrics.RELAYER_EXECUTION_OUTCOME_COUNT, outcomes);
    this.cost = createUpDownCounterWithDefault(meter, Metrics.RELAYER_EXECUTION_COST, outcomes);
    this.income = createUpDownCounterWithDefault(meter, Metrics.RELAYER_EXECUTION_INCOME);

    const freeAccounts = meter.createObservableGauge(Metrics.RELAYER_ACCOUNT_FREE_COUNT);
    const unresolvedAge = meter.createObservableGauge(Metrics.RELAYER_ACCOUNT_UNRESOLVED_AGE);
    const balance = meter.createObservableGauge(Metrics.L1_PUBLISHER_BALANCE);
    const sendsAffordable = meter.createObservableGauge(Metrics.L1_PUBLISHER_SENDS_AFFORDABLE);
    const requiredBalance = meter.createObservableGauge(Metrics.L1_PUBLISHER_REQUIRED_BALANCE);
    const funderBalance = meter.createObservableGauge(Metrics.L1_FUNDER_BALANCE);
    meter.addBatchObservableCallback(
      observer => {
        const accounts = getAccounts();
        if (accounts) {
          observer.observe(freeAccounts, accounts.freeAccounts);
          observer.observe(unresolvedAge, accounts.unresolvedAge);
        }
        if (this.balances?.required !== undefined) {
          observer.observe(requiredBalance, toEth(this.balances.required), { [Attributes.L1_TX_SCOPE]: 'relayer' });
        }
        for (const funder of this.balances?.funders ?? []) {
          observer.observe(funderBalance, toEth(funder.balance), {
            [Attributes.SENDER_ADDRESS]: funder.address,
            [Attributes.L1_TX_SCOPE]: 'relayer',
          });
        }
        for (const publisher of this.balances?.publishers ?? []) {
          const attributes = {
            [Attributes.SENDER_ADDRESS]: publisher.address,
            [Attributes.L1_TX_SCOPE]: 'relayer',
          };
          observer.observe(balance, toEth(publisher.balance), attributes);
          if (publisher.sendsAffordable !== undefined) {
            observer.observe(sendsAffordable, publisher.sendsAffordable, attributes);
          }
        }
      },
      [freeAccounts, unresolvedAge, balance, sendsAffordable, requiredBalance, funderBalance],
    );
  }

  /** @param status - What the endpoint said. */
  public recordSent(status: (typeof DELIVERY_STATUSES)[number]): void {
    this.sent.add(1, { [Attributes.STATUS]: status });
  }

  /**
   * Records a final outcome.
   * @param cost - Fees that the transaction paid, in wei.
   * @param income - What the vault owes for it, in wei.
   */
  public recordOutcome(outcome: ExecutionOutcome, { cost = 0n, income = 0n } = {}): void {
    const attributes = { [Attributes.STATUS]: outcome };
    this.outcomes.add(1, attributes);
    this.cost.add(toEth(cost), attributes);
    this.income.add(toEth(income));
  }

  public recordBalanceSnapshot(snapshot: PublisherBalanceSnapshot | undefined): void {
    this.balances = snapshot;
  }
}

/** What the relayer has committed to executions and partial proofs. */
export type InFlightStatus = {
  /** Whether it was compared with the last L1 block a short time ago. */
  isValid: boolean;
  /** In wei. Unset while it is not known, before the relayer runs. */
  committed?: bigint;
  /** In wei. Unset if there is none. */
  limit?: bigint;
  /** What is left of the limit, in wei. */
  available?: bigint;
  /** Seconds since the oldest reservation that counts, or 0 if there is none. */
  oldestAge?: number;
};

/** Telemetry of what is committed to executions whose requests are not proven, and to partial proofs. */
export class InFlightMetrics {
  private readonly blocked: UpDownCounter;
  private readonly released: UpDownCounter;

  constructor(client: TelemetryClient, getStatus: () => InFlightStatus) {
    const meter = client.getMeter('Relayer');
    this.blocked = createUpDownCounterWithDefault(meter, Metrics.RELAYER_IN_FLIGHT_BLOCKED_COUNT);
    this.released = createUpDownCounterWithDefault(meter, Metrics.RELAYER_IN_FLIGHT_RELEASED_COUNT, {
      [Attributes.REASON]: [...RELEASE_REASONS],
    });
    const isEnabled = meter.createObservableGauge(Metrics.RELAYER_IN_FLIGHT_ENABLED);
    const committed = meter.createObservableGauge(Metrics.RELAYER_IN_FLIGHT_COMMITTED);
    const limit = meter.createObservableGauge(Metrics.RELAYER_IN_FLIGHT_LIMIT);
    const available = meter.createObservableGauge(Metrics.RELAYER_IN_FLIGHT_AVAILABLE);
    const oldestAge = meter.createObservableGauge(Metrics.RELAYER_IN_FLIGHT_OLDEST_AGE);
    const isValid = meter.createObservableGauge(Metrics.RELAYER_SNAPSHOT_VALID);
    meter.addBatchObservableCallback(
      observer => {
        const status = getStatus();
        observer.observe(isEnabled, status.limit === undefined ? 0 : 1);
        // A gauge that is not observed goes on with its last value, so this one has to say when the others are not known.
        observer.observe(isValid, status.isValid ? 1 : 0, { [Attributes.SOURCE]: 'in_flight' });
        if (status.committed !== undefined) {
          observer.observe(committed, toEth(status.committed));
        }
        if (status.limit !== undefined) {
          observer.observe(limit, toEth(status.limit));
        }
        if (status.available !== undefined) {
          observer.observe(available, toEth(status.available));
        }
        if (status.oldestAge !== undefined) {
          observer.observe(oldestAge, status.oldestAge);
        }
      },
      [isEnabled, committed, limit, available, oldestAge, isValid],
    );
  }

  /** Records an execution that did not fit in the limit. */
  public recordBlocked(): void {
    this.blocked.add(1);
  }

  /** Records a reservation that does not count any more. */
  public recordReleased(reason: ReleaseReason): void {
    this.released.add(1, { [Attributes.REASON]: reason });
  }
}

const VAULT_OUTCOMES = ['included', 'reverted', 'missed'] as const;

/** What became of a transaction to the vault, once it is final. `missed` if another transaction used its nonce. */
export type VaultTransactionOutcome = (typeof VAULT_OUTCOMES)[number];

/** What the vault owes to the operator. */
export type OwedSummary = {
  /** Requests that may still owe something, whether or not they can be settled now. */
  openRequests: number;
  /** Those of them that can be settled now. */
  readyRequests: number;
  /** What the vault owes for the requests that can be settled now, and as balances, in wei. */
  amount: bigint;
  /** Seconds since the L2 block of the oldest open request, or 0 if there is none. */
  oldestAge: number;
  /** Whether nothing is owed, and no L1 reorg can change that. */
  isDone: boolean;
  /** Whether the relayer could check all that it knows about. */
  isComplete: boolean;
  /** What the vault pays to the operator for the requests that can be settled now, at any cost, in AZTEC base units. */
  ready: bigint;
  /** The balances of the operator in the vault, in AZTEC base units. */
  claimable: bigint;
  /** Seconds since the vault has the oldest of those balances, or 0 if there is none. */
  collectibleAge: number;
  /** Latency tips that a prover of the operator may win, and that no final L1 block has decided. They are in no amount. */
  undecidedTips: number;
};

const DEFERRAL_REASONS = ['not-low', 'expensive', 'busy'] as const;

/**
 * Why a transaction to the vault cannot be sent now: the base fee is not as low as in the cheapest blocks, gas costs more
 * than the limit, or it waits for an account or for its last transaction.
 */
export type DeferralReason = (typeof DEFERRAL_REASONS)[number];

/** Telemetry of how the relayer gets paid. */
export class SettlementMetrics {
  private readonly outcomes: UpDownCounter;
  private readonly cost: UpDownCounter;
  private readonly deferrals: UpDownCounter;

  /** @param getOwed - Returns undefined while it is not known. */
  constructor(client: TelemetryClient, getOwed: () => OwedSummary | undefined) {
    const meter = client.getMeter('Relayer');
    this.outcomes = createUpDownCounterWithDefault(meter, Metrics.RELAYER_SETTLEMENT_OUTCOME_COUNT, {
      [Attributes.L1_TX_TYPE]: [...VAULT_ACTIONS],
      [Attributes.STATUS]: [...VAULT_OUTCOMES],
    });
    this.cost = createUpDownCounterWithDefault(meter, Metrics.RELAYER_SETTLEMENT_COST, {
      [Attributes.L1_TX_TYPE]: [...VAULT_ACTIONS],
    });
    this.deferrals = createUpDownCounterWithDefault(meter, Metrics.RELAYER_SETTLEMENT_DEFERRED_COUNT, {
      [Attributes.L1_TX_TYPE]: [...VAULT_ACTIONS],
      [Attributes.REASON]: [...DEFERRAL_REASONS],
    });
    const isDone = meter.createObservableGauge(Metrics.RELAYER_SETTLEMENT_IS_DONE);
    const open = meter.createObservableGauge(Metrics.RELAYER_SETTLEMENT_OPEN_COUNT);
    const pending = meter.createObservableGauge(Metrics.RELAYER_SETTLEMENT_PENDING_COUNT);
    const amount = meter.createObservableGauge(Metrics.RELAYER_SETTLEMENT_OWED);
    const oldestAge = meter.createObservableGauge(Metrics.RELAYER_SETTLEMENT_OLDEST_AGE);
    const ready = meter.createObservableGauge(Metrics.RELAYER_SETTLEMENT_READY);
    const claimable = meter.createObservableGauge(Metrics.RELAYER_SETTLEMENT_CLAIMABLE);
    const collectibleAge = meter.createObservableGauge(Metrics.RELAYER_SETTLEMENT_COLLECTIBLE_AGE);
    const tips = meter.createObservableGauge(Metrics.RELAYER_SETTLEMENT_TIP_COUNT);
    const isValid = meter.createObservableGauge(Metrics.RELAYER_SNAPSHOT_VALID);
    meter.addBatchObservableCallback(
      observer => {
        const owed = getOwed();
        // A gauge that is not observed goes on with its last value, so these have to say when it is not known.
        observer.observe(isDone, owed?.isDone ? 1 : 0);
        observer.observe(isValid, owed?.isComplete ? 1 : 0, { [Attributes.SOURCE]: 'settlement' });
        if (owed) {
          observer.observe(open, owed.openRequests);
          observer.observe(pending, owed.readyRequests);
          observer.observe(amount, toEth(owed.amount));
          observer.observe(oldestAge, owed.oldestAge);
          observer.observe(ready, toAztec(owed.ready));
          observer.observe(claimable, toAztec(owed.claimable));
          observer.observe(collectibleAge, owed.collectibleAge);
          observer.observe(tips, owed.undecidedTips, { [Attributes.STATUS]: 'awaiting_finality' });
        }
      },
      [isDone, open, pending, amount, oldestAge, ready, claimable, collectibleAge, tips, isValid],
    );
  }

  /** @param cost - Fees that the transaction paid, in wei. */
  public recordOutcome(action: VaultAction, outcome: VaultTransactionOutcome, cost: bigint): void {
    this.outcomes.add(1, { [Attributes.L1_TX_TYPE]: action, [Attributes.STATUS]: outcome });
    this.cost.add(toEth(cost), { [Attributes.L1_TX_TYPE]: action });
  }

  /** Records that a transaction to the vault has to wait. */
  public recordDeferred(action: VaultAction, reason: DeferralReason): void {
    this.deferrals.add(1, { [Attributes.L1_TX_TYPE]: action, [Attributes.REASON]: reason });
  }
}

const PARTIAL_PROOF_OUTCOMES = ['published', 'unprofitable', 'superseded', 'replaced', 'failed'] as const;

/**
 * What became of a proof of part of an epoch:
 * - `published`: the prover sent it.
 * - `unprofitable`: the relayer gave it up because it had not paid for too long.
 * - `superseded`: it was not needed, because of another proof.
 * - `replaced`: its checkpoints changed, or the prover had to prove the same ones anyway.
 * - `failed`: the prover could not make it or send it.
 */
export type PartialProofOutcome = (typeof PARTIAL_PROOF_OUTCOMES)[number];

/** Telemetry of the proofs that the relayer asks for. */
export class PartialProofMetrics {
  private readonly started: UpDownCounter;
  private readonly ended: UpDownCounter;
  private readonly expectedIncome: UpDownCounter;

  constructor(client: TelemetryClient) {
    const meter = client.getMeter('Relayer');
    const byReason = { [Attributes.REASON]: ['latency_tips', 'exits'] };
    this.started = createUpDownCounterWithDefault(meter, Metrics.RELAYER_PARTIAL_PROOF_STARTED_COUNT, byReason);
    this.ended = createUpDownCounterWithDefault(meter, Metrics.RELAYER_PARTIAL_PROOF_ENDED_COUNT, {
      ...byReason,
      [Attributes.STATUS]: [...PARTIAL_PROOF_OUTCOMES],
    });
    this.expectedIncome = createUpDownCounterWithDefault(
      meter,
      Metrics.RELAYER_PARTIAL_PROOF_EXPECTED_INCOME,
      byReason,
    );
  }

  /** @param needsExits - Whether it does not pay with latency tips alone. */
  public recordStarted(needsExits: boolean): void {
    this.started.add(1, { [Attributes.REASON]: toPayer(needsExits) });
  }

  /** @param expectedIncome - What the latency tips that it was sent for are worth, in wei. */
  public recordEnded(outcome: PartialProofOutcome, needsExits: boolean, expectedIncome = 0n): void {
    const reason = { [Attributes.REASON]: toPayer(needsExits) };
    this.ended.add(1, { ...reason, [Attributes.STATUS]: outcome });
    this.expectedIncome.add(toEth(expectedIncome), reason);
  }
}

function toPayer(needsExits: boolean): string {
  return needsExits ? 'exits' : 'latency_tips';
}

export const EXIT_SCOPES = ['all', 'would_expire'] as const;
const MEASURED_EXIT_OUTCOMES = ['earned', 'earned_less', 'others', 'expired', 'dropped', 'unknown'] as const;

/** Which exits can pay for a proof: all of them, or only those that would expire before the proof of their epoch. */
export type ExitScope = (typeof EXIT_SCOPES)[number];

/**
 * What became of an exit without the proof that would have made it possible before:
 * - `earned`: the relayer executed it later, for the same or more.
 * - `earned_less`: the relayer executed it later, for less.
 * - `others`: someone else executed it.
 * - `expired`: nobody executed it in time.
 * - `dropped`: a reorg removed its request.
 */
export type MeasuredExitOutcome = (typeof MEASURED_EXIT_OUTCOMES)[number];

/** Telemetry of the exits that a proof could have made possible. */
export class ProofExitMetrics {
  private readonly found: UpDownCounter;
  private readonly ended: UpDownCounter;
  private readonly value: UpDownCounter;
  private readonly proofs: UpDownCounter;

  constructor(client: TelemetryClient) {
    const meter = client.getMeter('Relayer');
    const byReason = { [Attributes.REASON]: ['would_expire', 'can_wait'] };
    const byOutcome = { ...byReason, [Attributes.STATUS]: [...MEASURED_EXIT_OUTCOMES] };
    this.found = createUpDownCounterWithDefault(meter, Metrics.RELAYER_PROOF_EXIT_FOUND_COUNT, byReason);
    this.ended = createUpDownCounterWithDefault(meter, Metrics.RELAYER_PROOF_EXIT_ENDED_COUNT, byOutcome);
    this.value = createUpDownCounterWithDefault(meter, Metrics.RELAYER_PROOF_EXIT_ENDED_VALUE, byOutcome);
    this.proofs = createUpDownCounterWithDefault(meter, Metrics.RELAYER_PROOF_EXIT_PROOF_COUNT, {
      [Attributes.REASON]: [...EXIT_SCOPES],
    });
  }

  public recordFound(wouldExpire: boolean): void {
    this.found.add(1, { [Attributes.REASON]: toReason(wouldExpire) });
  }

  /** @param value - What it was worth when it was found, in wei. */
  public recordEnded(outcome: MeasuredExitOutcome, wouldExpire: boolean, value: bigint): void {
    const attributes = { [Attributes.STATUS]: outcome, [Attributes.REASON]: toReason(wouldExpire) };
    this.ended.add(1, attributes);
    this.value.add(toEth(value), attributes);
  }

  /** Records a proof that would have started if the exits of a scope could pay for it. */
  public recordProof(scope: ExitScope): void {
    this.proofs.add(1, { [Attributes.REASON]: scope });
  }
}

function toReason(wouldExpire: boolean): string {
  return wouldExpire ? 'would_expire' : 'can_wait';
}

/** @param amount - In base units. */
function toAztec(amount: bigint): number {
  return parseFloat(formatUnits(amount, 18));
}

function toEth(wei: bigint): number {
  return parseFloat(formatEther(wei));
}
