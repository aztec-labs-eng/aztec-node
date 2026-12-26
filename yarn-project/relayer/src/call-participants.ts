import { times } from '@aztec-labs/foundation/collection';
import { type Hex, isAddress, isHex, size, slice, toEventSelector } from 'viem';

/** A log as L1 nodes return it. The contract that emitted it chose its topics and its data. */
export type RawLog = { address: Hex; topics: readonly Hex[]; data: Hex };

/**
 * Addresses that clients put in the logs that they make up for transfers of ETH: the one of `traceTransfers`, and the
 * system address of EIP-7708. They have no contract.
 */
const ETH_TRANSFER_EMITTERS: ReadonlySet<string> = new Set([
  '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
  '0xfffffffffffffffffffffffffffffffffffffffe',
]);

/** By the first topic of each event of a transfer: which other topics have the sender and the recipient. */
const TRANSFER_EVENTS: ReadonlyMap<string, readonly [number, number]> = new Map([
  // ERC-20, ERC-721 and transfers of ETH.
  [toEventSelector('Transfer(address,address,uint256)'), [1, 2]],
  // ERC-1155. Topic 1 has the operator, which neither sends nor receives.
  [toEventSelector('TransferSingle(address,address,address,uint256,uint256)'), [2, 3]],
  [toEventSelector('TransferBatch(address,address,address,uint256[],uint256[])'), [2, 3]],
]);

/** Distinct addresses that take part in a call, in lower case. Stops growing once there are more than the limit. */
export class CallParticipants {
  private readonly addresses = new Set<Hex>();

  constructor(private readonly max: number) {}

  public get isOverLimit(): boolean {
    return this.addresses.size > this.max;
  }

  public has(address: Hex): boolean {
    return this.addresses.has(toLowerCase(address));
  }

  public toArray(): Hex[] {
    return [...this.addresses];
  }

  /** @throws If it is not an address, since a node that returns something else cannot be trusted with the rest. */
  public add(address: unknown): void {
    if (typeof address !== 'string' || !isAddress(address, { strict: false })) {
      throw new Error('The L1 RPC returned something that is not an address');
    }
    if (!this.isOverLimit) {
      this.addresses.add(toLowerCase(address));
    }
  }

  /**
   * Adds the contract that emitted a log and, if it looks like a transfer, who sends and who receives. A contract can
   * emit whatever it wants, so this can add addresses that take no part, but it never leaves out those of another log.
   * @throws If it does not have the shape of a log, which no contract can cause.
   */
  public addLog(log: RawLog): void {
    if (!isRawLog(log)) {
      throw new Error('The L1 RPC returned something that is not a log');
    }
    const { address, topics, data } = log;
    if (!ETH_TRANSFER_EMITTERS.has(address.toLowerCase())) {
      this.add(address);
    }
    getTransferWords(topics, data).forEach(word => this.add(slice(word, 12)));
  }
}

/** Returns the words that have the sender and the recipient of a transfer. The first 12 bytes of each are ignored. */
function getTransferWords(topics: readonly Hex[], data: Hex): Hex[] {
  const participantTopics = topics.length > 0 ? TRANSFER_EVENTS.get(topics[0].toLowerCase()) : undefined;
  if (!participantTopics) {
    return [];
  }
  const [, addressCount] = participantTopics;
  if (topics.length > addressCount) {
    return participantTopics.map(i => topics[i]);
  }
  // Some old tokens do not index the addresses. Which one is where cannot be known, so this takes all the candidates.
  const words = times(Math.min(addressCount, Math.floor(size(data) / 32)), i => slice(data, i * 32, (i + 1) * 32));
  return [...topics.slice(1), ...words];
}

function isRawLog({ address, topics, data }: RawLog): boolean {
  return (
    isHex(address) &&
    size(address) === 20 &&
    Array.isArray(topics) &&
    topics.length <= 4 &&
    topics.every(topic => isHex(topic) && topic.length === 66) &&
    isHex(data) &&
    data.length % 2 === 0
  );
}

function toLowerCase(address: Hex): Hex {
  return `0x${address.slice(2).toLowerCase()}`;
}
