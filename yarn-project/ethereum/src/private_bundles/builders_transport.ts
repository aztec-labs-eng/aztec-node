import { unique } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { Buffer } from 'buffer';
import { type Hex, numberToHex } from 'viem';

import { hashEndpointRequest } from '../private_endpoint.js';
import type { L1Builder, L1BuilderUse } from './builder_settings.js';
import { BuilderNetClient, type BundleRequestBody } from './buildernet_client.js';
import { type PrivateOffer, type RecordedOffer, canBeLeftOut } from './offer.js';
import {
  type EndpointDelivery,
  type IL1BuilderMetrics,
  type OfferDelivery,
  type OfferShape,
  type PrivateTransport,
  alreadyOffered,
  getSendProblem,
  notSent,
  toOfferDelivery,
} from './transport.js';

/** Longest wait for an answer. Does not end with the target block, since that could stop a request before it leaves. */
const REQUEST_TIMEOUT_MS = 3000;
/** Far above what a proof and its exits take, and below the limit of any endpoint. */
const MAX_REQUEST_BYTES = 1024 * 1024;
/** With blobs, up to what BuilderNet takes. */
const MAX_REQUEST_BYTES_WITH_BLOBS = 10 * 1024 * 1024;
/** More than a request has around the calldata of its transactions. */
const REQUEST_OVERHEAD_BYTES = 16 * 1024;

/** What the settings of a builder say about it, and the client that sends its requests. */
type Builder = { settings: L1Builder; client: BuilderNetClient };

/** A request as it is sent, and the hash of it that its sender signs. */
type PreparedRequest = { body: BundleRequestBody; text: string; hash: Hex };

export type BuildersTransportOptions = {
  /**
   * Who gets the refunds of the builders that take `refundIdentity`. The others never know. By default, the address of the
   * key that signs the requests to the builder.
   */
  refundRecipient?: EthAddress;
  dateProvider?: DateProvider;
  metrics?: IL1BuilderMetrics;
  log?: Logger;
  timeoutMs?: number;
};

/**
 * Offers the same bundle to several builders at the same time with `eth_sendBundle`, as BuilderNet documents it. An endpoint
 * that is slow or fails does not matter to the others, nor to the caller once another one accepts.
 */
export class BuildersTransport implements PrivateTransport {
  private readonly builders: Map<string, Builder>;
  private readonly refundRecipient: EthAddress | undefined;
  private readonly dateProvider: DateProvider;
  private readonly metrics: IL1BuilderMetrics | undefined;
  private readonly log: Logger;
  private readonly timeoutMs: number;
  private requestCount = 0;

  constructor(builders: L1Builder[], opts: BuildersTransportOptions = {}) {
    this.refundRecipient = opts.refundRecipient;
    this.dateProvider = opts.dateProvider ?? new DateProvider();
    this.metrics = opts.metrics;
    this.log = opts.log ?? createLogger('ethereum:private-bundles');
    this.timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
    this.builders = new Map(
      builders.map(settings => [settings.id, { settings, client: new BuilderNetClient(settings) }]),
    );
  }

  public getEndpointsFor(shape: OfferShape): string[] {
    // Each byte is two digits in the request.
    if (2 * shape.dataBytes + REQUEST_OVERHEAD_BYTES > getMaxRequestBytes(shape)) {
      return [];
    }
    return [...this.builders.values()]
      .filter(({ settings }) => canTake(settings, shape))
      .map(({ settings }) => settings.id);
  }

  public async submit(
    recorded: RecordedOffer,
    opts: { targetTimeMs: number; signal?: AbortSignal },
  ): Promise<OfferDelivery> {
    const { offer } = recorded;
    if (recorded.wasOffered) {
      return alreadyOffered();
    }
    // Builders can take a bundle without a block number, or with 0, as valid for any block.
    if (!(offer.targetBlockNumber > 0n)) {
      return notSent('it has no target block');
    }
    const earlyProblem = getSendProblem(opts, this.dateProvider.now());
    if (earlyProblem) {
      return notSent(earlyProblem);
    }

    const skipped: EndpointDelivery[] = [];
    const builders: Builder[] = [];
    for (const endpointId of offer.endpointIds) {
      const problem = this.getProblem(endpointId, offer);
      if (problem) {
        skipped.push({ endpointId, status: 'skipped', reason: `not sent, since ${problem}` });
      } else {
        builders.push(this.builders.get(endpointId)!);
      }
    }
    if (builders.length === 0) {
      return notSent('none of its endpoints can take it', skipped);
    }

    const requests = this.prepareRequests(recorded, builders);
    const maxBytes = getMaxRequestBytes(toShape(offer));
    if (requests.some(({ text }) => Buffer.byteLength(text) > maxBytes)) {
      return notSent(`it is larger than ${maxBytes} bytes`, skipped, 'taken-not-sent');
    }
    let headers: Record<string, string>[];
    try {
      headers = await Promise.all(builders.map(({ client }, i) => client.sign(requests[i].hash)));
    } catch {
      // Without the error, which could have the signed bytes.
      return notSent('the requests could not be signed', skipped, 'taken-not-sent');
    }
    const sentAtMs = this.dateProvider.now();
    const lateProblem = getSendProblem(opts, sentAtMs);
    if (lateProblem) {
      return notSent(lateProblem, skipped, 'taken-not-sent');
    }

    const deliveries: EndpointDelivery[] = builders.map(({ client }) => ({
      endpointId: client.id,
      status: 'unknown',
      reason: 'it has not answered yet',
      sentAtMs,
    }));
    const accepted = promiseWithResolvers<void>();
    const send = async ({ client }: Builder, i: number) => {
      const answer = await client.send(requests[i].body, headers[i], {
        timeoutMs: this.timeoutMs,
        signal: opts.signal,
      });
      deliveries[i] = { endpointId: client.id, ...answer, sentAtMs, answeredAtMs: this.dateProvider.now() };
      this.metrics?.recordAnswer(client.id, answer.status, answer.cause);
      this.log.info(`Offered ${offer.id} to builder ${client.id}: ${answer.status}`, {
        offerId: offer.id,
        ...deliveries[i],
      });
      if (answer.status === 'accepted') {
        accepted.resolve();
      }
    };
    await Promise.race([accepted.promise, Promise.all(builders.map(send))]);
    return toOfferDelivery([...deliveries, ...skipped]);
  }

  /** Returns why an endpoint cannot have an offer, or undefined if it can. */
  private getProblem(endpointId: string, offer: PrivateOffer): string | undefined {
    const builder = this.builders.get(endpointId);
    if (!builder) {
      return 'it is not in the settings';
    }
    if (!canTake(builder.settings, toShape(offer))) {
      return 'its settings do not allow it';
    }
    return offer.transactions.some(({ sender }) => sender.equals(builder.client.authAddress))
      ? 'the key that signs its requests is the one of an account in it'
      : undefined;
  }

  /**
   * Takes the signed bytes, and returns the request for each builder. They are the same but for who gets the refunds, and
   * each different one is only built once.
   */
  private prepareRequests(recorded: RecordedOffer, builders: Builder[]): PreparedRequest[] {
    const { offer } = recorded;
    // Leaves out what fails. Never `revertingTxHashes`, which would include it, at the expense of its account.
    const droppingTxHashes = offer.transactions.filter(tx => canBeLeftOut(offer, tx)).map(({ hash }) => hash);
    const bundle = {
      txs: recorded.takeSignedTransactions(),
      blockNumber: numberToHex(offer.targetBlockNumber),
      ...(droppingTxHashes.length > 0 ? { droppingTxHashes } : {}),
    };
    const prepare = (refundRecipient?: EthAddress): PreparedRequest => {
      const params = { ...bundle, ...(refundRecipient ? { refundIdentity: refundRecipient.toChecksumString() } : {}) };
      const body: BundleRequestBody = {
        jsonrpc: '2.0',
        id: ++this.requestCount,
        method: 'eth_sendBundle',
        params: [params],
      };
      // `postJson` turns the body into the same text.
      const text = JSON.stringify(body);
      return { body, text, hash: hashEndpointRequest(text) };
    };
    const recipients = builders.map(({ settings }) => (settings.refundIdentity ? this.refundRecipient : undefined));
    const requests = new Map(unique(recipients).map(recipient => [recipient, prepare(recipient)]));
    return recipients.map(recipient => requests.get(recipient)!);
  }
}

function toShape({ type, transactions }: PrivateOffer): Omit<OfferShape, 'dataBytes'> {
  return {
    type,
    hasExits: type === 'proof' && transactions.some(({ role }) => role === 'exit'),
    hasProposal: transactions.some(({ role }) => role === 'proposal'),
    isGuarded: transactions.some(({ role }) => role === 'check'),
  };
}

function getMaxRequestBytes({ hasProposal }: Pick<OfferShape, 'hasProposal'>): number {
  return hasProposal ? MAX_REQUEST_BYTES_WITH_BLOBS : MAX_REQUEST_BYTES;
}

/** Returns whether the operator lets a builder have an offer, and says that it supports what the offer needs. */
function canTake(
  builder: L1Builder,
  { type, hasExits, hasProposal, isGuarded }: Omit<OfferShape, 'dataBytes'>,
): boolean {
  const main: L1BuilderUse = type === 'exit' ? 'exit' : isGuarded ? 'guarded' : hasExits ? 'joint' : 'proof';
  const canLeaveOut = builder.droppingTxHashes || !(hasExits || hasProposal);
  const canHaveProposal = !hasProposal || (builder.blobs && builder.uses.includes('proposal'));
  return builder.uses.includes(main) && canLeaveOut && canHaveProposal;
}
