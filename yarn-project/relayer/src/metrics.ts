import type { IPublisherManagerMetrics, PublisherBalanceSnapshot } from '@aztec-labs/ethereum/publisher-manager';
import type { StoreSize } from '@aztec-labs/kv-store';
import { type RelayerState, RelayerStates } from '@aztec-labs/stdlib/interfaces/server';
import {
  Attributes,
  type BatchObservableResult,
  LmdbMetrics,
  Metrics,
  type ObservableGauge,
  type ObservableResult,
  type TelemetryClient,
  type UpDownCounter,
  createUpDownCounterWithDefault,
} from '@aztec-labs/telemetry-client';
import { formatEther } from 'viem';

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

/** What the store of requests takes. */
export type RequestStoreSize = { requests: number; payloadBytes: number; database: StoreSize };

/** Telemetry of the requests that the relayer finds and keeps. */
export class RequestTrackerMetrics {
  private readonly found: UpDownCounter;
  private readonly withoutPayload: UpDownCounter;
  private readonly rejected: UpDownCounter;
  private readonly storedRequests: ObservableGauge;
  private readonly storedPayloads: ObservableGauge;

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
    meter.addBatchObservableCallback(this.observeSize, [this.storedRequests, this.storedPayloads]);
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
    }
  };
}

/** Telemetry of the requests that the relayer tries to execute. */
export class RelayWorkerMetrics {
  private readonly rejected: UpDownCounter;

  constructor(client: TelemetryClient, getQueueSize: () => number) {
    const meter = client.getMeter('Relayer');
    this.rejected = createUpDownCounterWithDefault(meter, Metrics.RELAYER_EXECUTION_REJECTED_COUNT, []);
    meter
      .createObservableGauge(Metrics.RELAYER_EXECUTION_QUEUE_COUNT)
      .addCallback(observer => observer.observe(getQueueSize()));
  }

  /** @param code - Why the request could not be executed. */
  public recordRejected(code: string): void {
    this.rejected.add(1, { [Attributes.ERROR_TYPE]: code });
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
    meter.addBatchObservableCallback(
      observer => {
        const accounts = getAccounts();
        if (accounts) {
          observer.observe(freeAccounts, accounts.freeAccounts);
          observer.observe(unresolvedAge, accounts.unresolvedAge);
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
      [freeAccounts, unresolvedAge, balance, sendsAffordable],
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

function toEth(wei: bigint): number {
  return parseFloat(formatEther(wei));
}
