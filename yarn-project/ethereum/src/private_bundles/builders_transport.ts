import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { Buffer } from 'buffer';
import { numberToHex } from 'viem';

import { hashEndpointRequest } from '../private_endpoint.js';
import type { L1Builder, L1BuilderUse } from './builder_settings.js';
import { BuilderNetClient, type BundleRequestBody } from './buildernet_client.js';
import { type PrivateOffer, type RecordedOffer, canBeLeftOut } from './offer.js';
import {
  type EndpointDelivery,
  type IL1BuilderMetrics,
  MIN_DISPATCH_LEAD_MS,
  type OfferDelivery,
  type OfferShape,
  type PrivateTransport,
  alreadyOffered,
  notSent,
  toOfferDelivery,
} from './transport.js';

/** Longest wait for an answer, if the target block is not earlier. */
const REQUEST_TIMEOUT_MS = 3000;
/** Time between the end of a request and the target block. */
const TARGET_MARGIN_MS = 500;
/** With less time than this, a request would most likely end without an answer. */
const MIN_REQUEST_MS = MIN_DISPATCH_LEAD_MS - TARGET_MARGIN_MS;
/** Far above what a proof and its exits take, and below the limit of any endpoint. */
const MAX_REQUEST_BYTES = 1024 * 1024;
/** With blobs, up to what BuilderNet takes. */
const MAX_REQUEST_BYTES_WITH_BLOBS = 10 * 1024 * 1024;
/** More than a request has around the calldata of its transactions. */
const REQUEST_OVERHEAD_BYTES = 16 * 1024;

/**
 * Offers the same bundle to several builders at the same time with `eth_sendBundle`, as BuilderNet documents it. An endpoint
 * that is slow or fails does not matter to the others, nor to the caller once another one accepts.
 */
export class BuildersTransport implements PrivateTransport {
  private readonly builders: Map<string, { settings: L1Builder; client: BuilderNetClient }>;
  private requestCount = 0;

  constructor(
    builders: L1Builder[],
    private readonly dateProvider = new DateProvider(),
    private readonly metrics?: IL1BuilderMetrics,
    private readonly log: Logger = createLogger('ethereum:private-bundles'),
  ) {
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
    { targetTimeMs, signal }: { targetTimeMs: number; signal?: AbortSignal },
  ): Promise<OfferDelivery> {
    const { offer } = recorded;
    if (recorded.wasOffered) {
      return alreadyOffered();
    }
    // Builders can take a bundle without a block number, or with 0, as valid for any block.
    if (!(offer.targetBlockNumber > 0n)) {
      return notSent('it has no target block');
    }
    if (signal?.aborted) {
      return notSent('the sender is stopping');
    }
    const getTimeout = () =>
      Math.min(REQUEST_TIMEOUT_MS, targetTimeMs - TARGET_MARGIN_MS - Math.ceil(this.dateProvider.now()));
    if (!(getTimeout() >= MIN_REQUEST_MS)) {
      return notSent('the target block is too close');
    }

    const skipped: EndpointDelivery[] = [];
    const clients: BuilderNetClient[] = [];
    for (const endpointId of offer.endpointIds) {
      const problem = this.getProblem(endpointId, offer);
      if (problem) {
        skipped.push({ endpointId, status: 'skipped', reason: `not sent, since ${problem}` });
      } else {
        clients.push(this.builders.get(endpointId)!.client);
      }
    }
    if (clients.length === 0) {
      return notSent('none of its endpoints can take it', skipped);
    }

    const body = this.buildRequest(recorded);
    // `postJson` turns the body into the same text.
    const text = JSON.stringify(body);
    const maxBytes = getMaxRequestBytes(toShape(offer));
    if (Buffer.byteLength(text) > maxBytes) {
      return notSent(`it is larger than ${maxBytes} bytes`, skipped);
    }
    const bodyHash = hashEndpointRequest(text);
    let headers: Record<string, string>[];
    try {
      headers = await Promise.all(clients.map(client => client.sign(bodyHash)));
    } catch {
      // Without the error, which could have the signed bytes.
      return notSent('the requests could not be signed', skipped);
    }
    const timeoutMs = getTimeout();
    if (signal?.aborted || timeoutMs < MIN_REQUEST_MS) {
      return notSent(signal?.aborted ? 'the sender is stopping' : 'the target block is too close', skipped);
    }

    const sentAtMs = this.dateProvider.now();
    const deliveries: EndpointDelivery[] = clients.map(({ id }) => ({
      endpointId: id,
      status: 'unknown',
      reason: 'it has not answered yet',
      sentAtMs,
    }));
    const accepted = promiseWithResolvers<void>();
    const send = async (client: BuilderNetClient, i: number) => {
      const answer = await client.send(body, headers[i], { timeoutMs, signal });
      deliveries[i] = { endpointId: client.id, ...answer, sentAtMs, answeredAtMs: this.dateProvider.now() };
      this.metrics?.recordAnswer(client.id, answer.status);
      this.log.info(`Offered ${offer.id} to builder ${client.id}: ${answer.status}`, {
        offerId: offer.id,
        ...deliveries[i],
      });
      if (answer.status === 'accepted') {
        accepted.resolve();
      }
    };
    await Promise.race([accepted.promise, Promise.all(clients.map(send))]);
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

  /** Takes the signed bytes, which are then the same for all the endpoints. */
  private buildRequest(recorded: RecordedOffer): BundleRequestBody {
    const { offer } = recorded;
    // Leaves out what fails. Never `revertingTxHashes`, which would include it, at the expense of its account.
    const droppingTxHashes = offer.transactions.filter(tx => canBeLeftOut(offer, tx)).map(({ hash }) => hash);
    const params = {
      txs: recorded.takeSignedTransactions(),
      blockNumber: numberToHex(offer.targetBlockNumber),
      ...(droppingTxHashes.length > 0 ? { droppingTxHashes } : {}),
    };
    return { jsonrpc: '2.0', id: ++this.requestCount, method: 'eth_sendBundle', params: [params] };
  }
}

function toShape({ type, transactions }: PrivateOffer): Omit<OfferShape, 'dataBytes'> {
  return {
    type,
    hasExits: type === 'proof' && transactions.some(({ role }) => role === 'exit'),
    hasProposal: transactions.some(({ role }) => role === 'proposal'),
  };
}

function getMaxRequestBytes({ hasProposal }: Pick<OfferShape, 'hasProposal'>): number {
  return hasProposal ? MAX_REQUEST_BYTES_WITH_BLOBS : MAX_REQUEST_BYTES;
}

/** Returns whether the operator lets a builder have an offer, and says that it supports what the offer needs. */
function canTake(builder: L1Builder, { type, hasExits, hasProposal }: Omit<OfferShape, 'dataBytes'>): boolean {
  const main: L1BuilderUse = type === 'exit' ? 'exit' : hasExits ? 'joint' : 'proof';
  const canLeaveOut = builder.droppingTxHashes || !(hasExits || hasProposal);
  const canHaveProposal = !hasProposal || (builder.blobs && builder.uses.includes('proposal'));
  return builder.uses.includes(main) && canLeaveOut && canHaveProposal;
}
