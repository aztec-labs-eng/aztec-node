import { times } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { sleep } from '@aztec-labs/foundation/sleep';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import { jest } from '@jest/globals';

import { type FeesPerGas, GAS_PER_BLOB, L1TxUtils, TxUtilsState } from './l1_tx_utils/index.js';
import {
  type IPublisherManagerMetrics,
  NoAffordablePublisherError,
  Publisher,
  type PublisherBalanceSnapshot,
  PublisherLeaseError,
  PublisherManager,
  SharedL1Sender,
} from './publisher_manager.js';

/** Encode the expected aggregate3Value calldata for the given addresses and funding amount. */
function expectedFundingData(addresses: EthAddress[], fundingAmount: bigint): Hex {
  return encodeFunctionData({
    abi: aggregate3ValueAbi,
    functionName: 'aggregate3Value',
    args: [
      addresses.map(addr => ({
        target: addr.toString() as `0x${string}`,
        allowFailure: false,
        value: fundingAmount,
        callData: '0x' as Hex,
      })),
    ],
  });
}

function withFunder(publishers: L1TxUtils[], sender?: L1TxUtils): Publisher<L1TxUtils>[] {
  const funder = sender ? new SharedL1Sender(sender) : undefined;
  return publishers.map(pub => new Publisher(pub, funder));
}

describe('PublisherManager', () => {
  let mockPublishers: (TestL1TxUtils & L1TxUtils)[];
  let publisherManager: PublisherManager<L1TxUtils>;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(async () => {
    await publisherManager?.stop();
  });

  describe('constructor', () => {
    it('should initialize with publishers', () => {
      mockPublishers = createMockPublishers(3);

      expect(() => new PublisherManager(mockPublishers, {})).not.toThrow();
    });
  });

  describe('get available publisher', () => {
    let addresses: EthAddress[];
    beforeEach(() => {
      addresses = times(3, () => EthAddress.random());
      mockPublishers = createMockPublishers(3, addresses);
      publisherManager = new PublisherManager(mockPublishers, {});
    });

    it('should throw error when no valid publishers found', async () => {
      // No publishers are valid
      const filter = () => false;

      await expect(publisherManager.getAvailablePublisher(filter)).rejects.toThrow(
        'Failed to find an available publisher.',
      );
    });

    it('should throw error when all publishers are in invalid states', async () => {
      mockPublishers[0].state = TxUtilsState.SENT;
      mockPublishers[1].state = TxUtilsState.CANCELLED;
      mockPublishers[2].state = TxUtilsState.NOT_MINED;

      await expect(publisherManager.getAvailablePublisher()).rejects.toThrow('Failed to find an available publisher.');
    });

    it('should return a publisher in invalid state if allowed', async () => {
      mockPublishers[0].state = TxUtilsState.SENT;
      mockPublishers[1].state = TxUtilsState.CANCELLED;
      mockPublishers[2].state = TxUtilsState.NOT_MINED;

      publisherManager = new PublisherManager(mockPublishers, { publisherAllowInvalidStates: true });
      await expect(publisherManager.getAvailablePublisher(p => p.state === TxUtilsState.CANCELLED)).resolves.toBe(
        mockPublishers[1],
      );
    });

    it('should rank IDLE and MINED equally and pick the highest balance among them', async () => {
      mockPublishers[0].state = TxUtilsState.MINED;
      mockPublishers[1].state = TxUtilsState.IDLE;
      mockPublishers[2].state = TxUtilsState.MINED;

      mockPublishers[0].balance = 1000n;
      mockPublishers[1].balance = 500n;
      mockPublishers[2].balance = 1500n;

      const result = await publisherManager.getAvailablePublisher();

      expect(result).toBe(mockPublishers[2]);
    });

    it('should prefer a lower balance publisher in a better state', async () => {
      mockPublishers[0].state = TxUtilsState.CANCELLED;
      mockPublishers[1].state = TxUtilsState.SENT;
      mockPublishers[2].state = TxUtilsState.MINED;

      mockPublishers[0].balance = 3000n;
      mockPublishers[1].balance = 2000n;
      mockPublishers[2].balance = 1000n;

      publisherManager = new PublisherManager(mockPublishers, { publisherAllowInvalidStates: true });
      await expect(publisherManager.getAvailablePublisher()).resolves.toBe(mockPublishers[2]);
      mockPublishers[2].state = TxUtilsState.NOT_MINED;
      await expect(publisherManager.getAvailablePublisher()).resolves.toBe(mockPublishers[1]);
    });

    it('should sort by balance when states are equal', async () => {
      mockPublishers[0].state = TxUtilsState.MINED;
      mockPublishers[1].state = TxUtilsState.MINED;
      mockPublishers[2].state = TxUtilsState.MINED;

      mockPublishers[0].balance = 1000n;
      mockPublishers[1].balance = 2000n;
      mockPublishers[2].balance = 500n;

      const result = await publisherManager.getAvailablePublisher();

      expect(result).toBe(mockPublishers[1]); // Highest balance
    });

    it('should sort by lastMinedAtBlockNumber when state and balance comparison are equal', async () => {
      mockPublishers[0].state = TxUtilsState.MINED;
      mockPublishers[1].state = TxUtilsState.MINED;
      mockPublishers[2].state = TxUtilsState.MINED;

      mockPublishers[0].balance = 1000n;
      mockPublishers[1].balance = 1000n;
      mockPublishers[2].balance = 1000n;

      mockPublishers[0].lastMinedAtBlockNumber = 100n;
      mockPublishers[1].lastMinedAtBlockNumber = 50n;
      mockPublishers[2].lastMinedAtBlockNumber = undefined;

      const result = await publisherManager.getAvailablePublisher();

      expect(result).toBe(mockPublishers[2]); // undefined (0n) is lowest
    });

    it('should not select a publisher with zero balance', async () => {
      // Publisher 1 is IDLE (best state) but unfunded; a funded publisher should win instead.
      mockPublishers[0].state = TxUtilsState.MINED;
      mockPublishers[0].balance = 1000n;

      mockPublishers[1].state = TxUtilsState.IDLE;
      mockPublishers[1].balance = 0n;

      mockPublishers[2].state = TxUtilsState.MINED;
      mockPublishers[2].balance = 1000n;

      const result = await publisherManager.getAvailablePublisher();

      expect(result).not.toBe(mockPublishers[1]);
    });

    it('prefers a funded MINED publisher over a dust IDLE one', async () => {
      // A dust publisher never leaves IDLE since its sends fail, so state alone must not let it win.
      mockPublishers = createMockPublishers(2, addresses);
      publisherManager = new PublisherManager(mockPublishers, {});
      mockPublishers[0].state = TxUtilsState.MINED;
      mockPublishers[0].balance = 10n ** 17n;
      mockPublishers[1].state = TxUtilsState.IDLE;
      mockPublishers[1].balance = 1000n;

      const result = await publisherManager.getAvailablePublisher();

      expect(result).toBe(mockPublishers[0]);
    });

    it('falls back to zero-balance publishers when none are funded', async () => {
      mockPublishers.forEach(p => (p.balance = 0n));

      const result = await publisherManager.getAvailablePublisher();

      expect(result).toBeDefined();
    });

    it('should apply filter correctly', async () => {
      mockPublishers[0].state = TxUtilsState.IDLE;
      mockPublishers[1].state = TxUtilsState.MINED;
      mockPublishers[2].state = TxUtilsState.MINED;

      mockPublishers[0].balance = 1000n;
      mockPublishers[1].balance = 1000n;
      mockPublishers[2].balance = 1000n;

      // The first publisher would normally be selected as it is idle but we filter it out
      mockPublishers[0].senderAddress = addresses[0];
      mockPublishers[1].senderAddress = addresses[1];
      mockPublishers[2].senderAddress = addresses[2];

      const filter = (publisher: L1TxUtils) => {
        return !publisher.getSenderAddress().equals(addresses[0]); // Filter out the first publisher
      };

      const result = await publisherManager.getAvailablePublisher(filter);
      expect(result).toBe(mockPublishers[1]); // First valid after filtering
    });

    it('should prioritise same state publishers based on balance and then least recently used', async () => {
      const ethAddresses = times(5, () => EthAddress.random());
      mockPublishers = createMockPublishers(5, ethAddresses);
      publisherManager = new PublisherManager(mockPublishers, {});

      const filter = (utils: L1TxUtils) => utils.getSenderAddress() !== mockPublishers[2].getSenderAddress(); // Filter out publisher in index 2

      // Set up different states, balances, and block numbers
      mockPublishers[0].state = TxUtilsState.MINED;
      mockPublishers[0].balance = 500n;
      mockPublishers[0].lastMinedAtBlockNumber = 200n;

      mockPublishers[1].state = TxUtilsState.IDLE;
      mockPublishers[1].balance = 300n;
      mockPublishers[1].lastMinedAtBlockNumber = undefined;

      // The best candidate in terms of state and balance, but it's filtered out
      mockPublishers[2].state = TxUtilsState.IDLE;
      mockPublishers[2].balance = 10000000000n;
      mockPublishers[2].lastMinedAtBlockNumber = 0n;

      mockPublishers[3].state = TxUtilsState.MINED;
      mockPublishers[3].balance = 800n;
      mockPublishers[3].lastMinedAtBlockNumber = 100n;

      // The best candidate based on state and balance
      mockPublishers[4].state = TxUtilsState.IDLE;
      mockPublishers[4].balance = 600n;
      mockPublishers[4].lastMinedAtBlockNumber = 50n;

      const result = await publisherManager.getAvailablePublisher(filter);

      // IDLE and MINED rank equally, so the highest balance among them wins
      expect(result).toBeDefined();
      expect(result!.getSenderAddress()).toEqual(mockPublishers[3].getSenderAddress());

      // Set this publisher to have the same balance as publisher index 4
      mockPublishers[3].balance = 600n;

      // Priority should now go to the one that is least recently used, index 4
      const result2 = await publisherManager.getAvailablePublisher(filter);
      expect(result2).toBeDefined();
      expect(result2!.getSenderAddress()).toEqual(mockPublishers[4].getSenderAddress());
    });
  });

  describe('affordability', () => {
    const gwei = 10n ** 9n;
    const requirement = { gasLimit: 1_000_000n, blobCount: 2 };
    // 1M gas at 2 gwei plus 2 blobs at 1 gwei per blob gas
    const required = 1_000_000n * 2n * gwei + 2n * GAS_PER_BLOB * gwei;
    let metrics: FakePublisherManagerMetrics;

    beforeEach(() => {
      metrics = new FakePublisherManagerMetrics();
      mockPublishers = createMockPublishers(3);
      mockPublishers.forEach(
        p => (p.fees = { maxFeePerGas: 2n * gwei, maxPriorityFeePerGas: gwei, maxFeePerBlobGas: gwei }),
      );
      publisherManager = new PublisherManager(mockPublishers, {}, { metrics });
    });

    it('selects a funded MINED publisher over a dust IDLE one', async () => {
      mockPublishers[0].state = TxUtilsState.MINED;
      mockPublishers[0].balance = required;
      mockPublishers[1].state = TxUtilsState.IDLE;
      mockPublishers[1].balance = required - 1n;
      mockPublishers[2].state = TxUtilsState.IDLE;
      mockPublishers[2].balance = 0n;

      await expect(publisherManager.getAvailablePublisher(undefined, { requirement })).resolves.toBe(mockPublishers[0]);
    });

    it('throws a NoAffordablePublisherError with balances when no publisher can afford the send', async () => {
      mockPublishers.forEach((p, i) => (p.balance = BigInt(i)));
      mockPublishers[1].state = TxUtilsState.MINED;

      const err = await publisherManager.getAvailablePublisher(undefined, { requirement }).catch(e => e);

      expect(err).toBeInstanceOf(NoAffordablePublisherError);
      expect(err).toMatchObject({
        required,
        requirement,
        publishers: mockPublishers.map((p, i) => ({
          address: p.getSenderAddress().toString(),
          balance: BigInt(i),
          state: TxUtilsState[p.state],
        })),
      });
    });

    it('only considers publishers that pass the filter', async () => {
      mockPublishers[0].balance = 10n * required;
      mockPublishers[1].balance = 0n;
      mockPublishers[2].balance = 0n;
      const notFirst = (p: L1TxUtils) => !p.getSenderAddress().equals(mockPublishers[0].getSenderAddress());

      await expect(publisherManager.getAvailablePublisher(notFirst, { requirement })).rejects.toThrow(
        NoAffordablePublisherError,
      );
    });

    it('considers a busy affordable publisher over an idle unaffordable one when invalid states are allowed', async () => {
      publisherManager = new PublisherManager(mockPublishers, { publisherAllowInvalidStates: true }, { metrics });
      mockPublishers[0].state = TxUtilsState.IDLE;
      mockPublishers[0].balance = 1n;
      mockPublishers[1].state = TxUtilsState.SENT;
      mockPublishers[1].balance = required;
      mockPublishers[2].state = TxUtilsState.IDLE;
      mockPublishers[2].balance = 0n;

      await expect(publisherManager.getAvailablePublisher(undefined, { requirement })).resolves.toBe(mockPublishers[1]);
    });

    it('skips a publisher backed off for insufficient funds until its balance increases', async () => {
      mockPublishers[0].balance = 10n * required;
      mockPublishers[0].backoffBalance = 10n * required;
      mockPublishers[1].balance = 2n * required;
      mockPublishers[2].balance = 0n;

      await expect(publisherManager.getAvailablePublisher(undefined, { requirement })).resolves.toBe(mockPublishers[1]);
      await expect(publisherManager.getAvailablePublisher()).resolves.toBe(mockPublishers[1]);

      mockPublishers[0].balance = 10n * required + 1n;

      await expect(publisherManager.getAvailablePublisher(undefined, { requirement })).resolves.toBe(mockPublishers[0]);
    });

    it('still returns a backed off publisher in lenient mode when it is the only candidate', async () => {
      mockPublishers = createMockPublishers(1);
      publisherManager = new PublisherManager(mockPublishers, {});
      mockPublishers[0].backoffBalance = mockPublishers[0].balance;

      await expect(publisherManager.getAvailablePublisher()).resolves.toBe(mockPublishers[0]);
    });

    it('does not record metrics when selecting a publisher', async () => {
      mockPublishers.forEach(p => (p.balance = 10n * required));

      await expect(publisherManager.getAvailablePublisher(undefined, { requirement })).resolves.toBeDefined();
      await expect(publisherManager.getAvailablePublisher()).resolves.toBeDefined();
      expect(metrics.snapshot).toBeUndefined();
    });

    it('reports the shortfall of the best funded publisher that is not backed off', async () => {
      mockPublishers[0].balance = required - 1n;
      mockPublishers[0].backoffBalance = required - 1n;
      mockPublishers[1].balance = required - 10n;
      mockPublishers[2].balance = 0n;

      const err = await publisherManager.getAvailablePublisher(undefined, { requirement }).catch(e => e);

      expect(err).toBeInstanceOf(NoAffordablePublisherError);
      expect((err as NoAffordablePublisherError).shortfall()).toEqual(10n);
      expect((err as NoAffordablePublisherError).publishers[0].insufficientFundsAtBalance).toEqual(required - 1n);
    });

    it('reports no shortfall when every publisher is backed off', async () => {
      mockPublishers.forEach(p => {
        p.balance = required - 1n;
        p.backoffBalance = required - 1n;
      });

      const err = await publisherManager.getAvailablePublisher(undefined, { requirement }).catch(e => e);

      expect(err).toBeInstanceOf(NoAffordablePublisherError);
      expect((err as NoAffordablePublisherError).shortfall()).toBeUndefined();
    });
  });

  describe('leases', () => {
    const requirement = { gasLimit: 100n, blobCount: 0 };
    const required = 100n;
    const expiresInMs = 5_000;
    let dateProvider: ManualDateProvider;

    beforeEach(() => {
      dateProvider = new ManualDateProvider();
      setPublishers(3);
    });

    const setPublishers = (count: number, config: { publisherAllowInvalidStates?: boolean } = {}) => {
      mockPublishers = createMockPublishers(count);
      publisherManager = new PublisherManager(mockPublishers, config, { dateProvider });
    };

    const acquire = (filter?: (utils: L1TxUtils) => boolean) =>
      publisherManager.tryAcquireLease({ requirement, expiresInMs, filter });

    const acquireOrFail = async (filter?: (utils: L1TxUtils) => boolean) => {
      const lease = await acquire(filter);
      if (!lease) {
        throw new Error('Expected a lease');
      }
      return lease;
    };

    /** Holds the next balance read of a publisher until the returned function is called. */
    const holdBalanceRead = (publisher: TestL1TxUtils) => {
      const { promise, resolve } = promiseWithResolvers<void>();
      const readBalance = publisher.getSenderBalance.bind(publisher);
      publisher.getSenderBalance = () => {
        publisher.getSenderBalance = readBalance;
        return promise.then(readBalance);
      };
      return resolve;
    };

    it('gives a different publisher to each concurrent acquisition, and nothing once exhausted', async () => {
      const leases = await Promise.all(times(5, () => acquire()));

      const addresses = leases.flatMap(lease => (lease ? [lease.address] : []));
      expect(addresses).toHaveLength(3);
      expect(new Set(addresses)).toEqual(new Set(mockPublishers.map(p => p.senderAddress)));
    });

    it('returns undefined without reading L1 when every publisher is leased', async () => {
      await Promise.all(times(3, () => acquireOrFail()));
      const readsBefore = mockPublishers.map(p => p.balanceReads);

      await expect(acquire()).resolves.toBeUndefined();

      expect(mockPublishers.map(p => p.balanceReads)).toEqual(readsBefore);
    });

    it('says which publishers can be leased', async () => {
      const getLeasable = () => mockPublishers.filter(p => publisherManager.isLeasable(p));
      mockPublishers[0].state = TxUtilsState.SENT;
      expect(getLeasable()).toEqual(mockPublishers.slice(1));
      const lease = await acquireOrFail();
      expect(getLeasable()).toHaveLength(1);
      lease.release();
      expect(getLeasable()).toEqual(mockPublishers.slice(1));
    });

    it('rotates through publishers by least recent lease, regardless of balance and release order', async () => {
      mockPublishers[0].balance = 5000n;
      const first = await acquireOrFail();
      const second = await acquireOrFail();
      const third = await acquireOrFail();
      const expectedOrder = [first.address, second.address, third.address];
      expect(new Set(expectedOrder)).toEqual(new Set(mockPublishers.map(p => p.senderAddress)));

      third.release();
      second.release();
      first.release();

      const order: EthAddress[] = [];
      for (let i = 0; i < 3; i++) {
        const lease = await acquireOrFail();
        order.push(lease.address);
        lease.release();
      }
      expect(order).toEqual(expectedOrder);
    });

    it('only leases idle publishers, even when invalid states are allowed', async () => {
      setPublishers(5, { publisherAllowInvalidStates: true });
      mockPublishers[0].state = TxUtilsState.SENT;
      mockPublishers[1].state = TxUtilsState.SPEED_UP;
      mockPublishers[2].state = TxUtilsState.CANCELLED;
      mockPublishers[3].state = TxUtilsState.NOT_MINED;
      mockPublishers[4].state = TxUtilsState.MINED;

      expect((await acquireOrFail()).address).toEqual(mockPublishers[4].senderAddress);
      await expect(acquire()).resolves.toBeUndefined();
    });

    it('only leases publishers that pass the filter and can afford the send', async () => {
      mockPublishers[0].balance = required - 1n;
      mockPublishers[1].balance = required;
      mockPublishers[2].balance = 10n * required;
      mockPublishers[2].backoffBalance = 10n * required;

      await expect(acquire(p => p !== mockPublishers[1])).resolves.toBeUndefined();
      expect((await acquireOrFail()).address).toEqual(mockPublishers[1].senderAddress);
      await expect(acquire()).resolves.toBeUndefined();
    });

    it('reads the balances once for several leases that share them, each of another publisher', async () => {
      mockPublishers[1].balance = required - 1n;
      const reads = new SharedPublisherReads();
      const acquireShared = () => publisherManager.tryAcquireLease({ requirement, expiresInMs, reads });
      const leases = [await acquireShared(), await acquireShared(), await acquireShared()];
      const { senderAddress: first } = mockPublishers[0];
      const { senderAddress: last } = mockPublishers[2];
      expect(leases.map(lease => lease?.address)).toEqual([first, last, undefined]);
      expect(mockPublishers.map(({ balanceReads }) => balanceReads)).toEqual([1, 1, 1]);
    });

    it('reads the balance of a publisher again if it was used since, and only that one', async () => {
      const reads = new SharedPublisherReads();
      const acquireShared = () => publisherManager.tryAcquireLease({ requirement, expiresInMs, reads });
      const lease = await acquireShared();
      expect(lease?.address).toEqual(mockPublishers[0].senderAddress);
      lease?.release();
      mockPublishers[0].balance = required - 1n;
      const leases = [await acquireShared(), await acquireShared(), await acquireShared()];
      const { senderAddress: second } = mockPublishers[1];
      const { senderAddress: third } = mockPublishers[2];
      expect(leases.map(lease => lease?.address)).toEqual([second, third, undefined]);
      expect(mockPublishers.map(({ balanceReads }) => balanceReads)).toEqual([2, 1, 1]);
    });

    it.each(['failBalanceRead', 'failFeeRead'] as const)(
      'reads again what failed for an earlier lease (%s)',
      async fail => {
        setPublishers(1);
        const reads = new SharedPublisherReads();
        mockPublishers[0][fail] = true;
        await expect(publisherManager.tryAcquireLease({ requirement, expiresInMs, reads })).rejects.toThrow(
          'read failed',
        );
        mockPublishers[0][fail] = false;
        await expect(publisherManager.tryAcquireLease({ requirement, expiresInMs, reads })).resolves.toBeDefined();
      },
    );

    it('does not lease a publisher that stopped being eligible while reading balances', async () => {
      setPublishers(2);
      const excluded = new Set<L1TxUtils>();
      const releaseRead = holdBalanceRead(mockPublishers[0]);
      const acquisition = acquire(p => !excluded.has(p));

      mockPublishers[0].state = TxUtilsState.SENT;
      excluded.add(mockPublishers[1]);
      releaseRead();

      await expect(acquisition).resolves.toBeUndefined();
    });

    it.each([{ requirement }, {}])('does not select a publisher leased while reading balances (%o)', async opts => {
      mockPublishers[0].balance = 5000n;
      const releaseRead = holdBalanceRead(mockPublishers[0]);
      const selection = publisherManager.getAvailablePublisher(undefined, opts);
      const lease = await acquireOrFail(p => p === mockPublishers[0]);
      releaseRead();

      expect((await selection).getSenderAddress()).not.toEqual(lease.address);
    });

    it.each([{ requirement }, {}])('does not lease a publisher selected while reading balances (%o)', async opts => {
      const releaseRead = holdBalanceRead(mockPublishers[0]);
      const acquisition = acquireOrFail();
      const selected = await publisherManager.getAvailablePublisher(undefined, opts);
      releaseRead();

      expect(selected).toBe(mockPublishers[0]);
      expect((await acquisition).address).not.toEqual(selected.getSenderAddress());
    });

    it('falls back to busy publishers if the idle ones are leased while reading balances', async () => {
      setPublishers(2, { publisherAllowInvalidStates: true });
      mockPublishers[1].state = TxUtilsState.SENT;
      const releaseRead = holdBalanceRead(mockPublishers[0]);
      const selection = publisherManager.getAvailablePublisher();
      await acquireOrFail();
      releaseRead();

      await expect(selection).resolves.toBe(mockPublishers[1]);
    });

    it('does not select leased publishers until they are released', async () => {
      setPublishers(1, { publisherAllowInvalidStates: true });
      const lease = await acquireOrFail();
      await expect(publisherManager.getAvailablePublisher()).rejects.toThrow('Failed to find an available publisher.');

      lease.release();
      await expect(publisherManager.getAvailablePublisher()).resolves.toBe(mockPublishers[0]);
    });

    it('gives the publisher of an expired reservation to the next acquisition', async () => {
      setPublishers(1);
      const expired = await acquireOrFail();
      dateProvider.advanceTimeMs(expiresInMs - 1);
      await expect(acquire()).resolves.toBeUndefined();
      expect(expired.state).toBe('reserved');

      dateProvider.advanceTimeMs(1);
      const current = await acquireOrFail();
      expect(current.address).toEqual(mockPublishers[0].senderAddress);
      expect(current.generation).toBeGreaterThan(expired.generation);

      expect(expired.state).toBe('released');
      expect(() => expired.startSigning()).toThrow(PublisherLeaseError);
      expect(() => expired.publisher).toThrow(PublisherLeaseError);

      expired.release();
      expect(current.state).toBe('reserved');
      await expect(acquire()).resolves.toBeUndefined();
    });

    it('selects the publisher of an expired reservation', async () => {
      setPublishers(1);
      const expired = await acquireOrFail();
      dateProvider.advanceTimeMs(expiresInMs);

      await expect(publisherManager.getAvailablePublisher()).resolves.toBe(mockPublishers[0]);
      expect(() => expired.startSigning()).toThrow(PublisherLeaseError);
    });

    it('does not start signing after the expiry even if nobody took the publisher, nor if the clock moves back', async () => {
      const lease = await acquireOrFail();
      dateProvider.advanceTimeMs(expiresInMs);
      expect(() => lease.startSigning()).toThrow(PublisherLeaseError);

      dateProvider.advanceTimeMs(-expiresInMs);
      expect(() => lease.startSigning()).toThrow(PublisherLeaseError);
    });

    it('only gives access to the publisher while signing', async () => {
      const lease = await acquireOrFail();
      expect(() => lease.publisher).toThrow(PublisherLeaseError);

      lease.startSigning();
      expect(lease.publisher.getSenderAddress()).toEqual(lease.address);

      lease.release();
      expect(() => lease.publisher).toThrow(PublisherLeaseError);
    });

    it('releases a reserved lease at the end of its scope, but not a signing one', async () => {
      const reserve = async () => {
        using lease = await acquireOrFail();
        return lease;
      };
      const sign = async () => {
        using lease = await acquireOrFail();
        lease.startSigning();
        return lease;
      };

      expect((await reserve()).state).toBe('released');
      expect((await sign()).state).toBe('signing');
    });

    it.each([NaN, Infinity, 0, -1])('rejects an expiry of %s', async expiresInMs => {
      await expect(publisherManager.tryAcquireLease({ requirement, expiresInMs })).rejects.toThrow(RangeError);
    });

    it('keeps a signing lease until it is released', async () => {
      setPublishers(1);
      const lease = await acquireOrFail();
      lease.startSigning();
      dateProvider.advanceTimeMs(1000 * expiresInMs);

      await expect(acquire()).resolves.toBeUndefined();
      await expect(publisherManager.getAvailablePublisher()).rejects.toThrow('Failed to find an available publisher.');
      expect(lease.state).toBe('signing');
      expect(lease.publisher).toBe(mockPublishers[0]);
      expect(() => lease.startSigning()).toThrow(PublisherLeaseError);

      lease.release();
      expect(() => lease.startSigning()).toThrow(PublisherLeaseError);
      expect((await acquireOrFail()).address).toEqual(mockPublishers[0].senderAddress);
    });

    it('keeps leases across a restart of the manager', async () => {
      setPublishers(1);
      const lease = await acquireOrFail();
      lease.startSigning();

      await publisherManager.start();
      await publisherManager.stop();
      await publisherManager.start();

      await expect(acquire()).resolves.toBeUndefined();
    });
  });

  describe('balance check', () => {
    const gwei = 10n ** 9n;
    const requirement = { gasLimit: 1_000_000n, blobCount: 2 };
    // 1M gas at 2 gwei plus 2 blobs at 1 gwei per blob gas
    const required = 1_000_000n * 2n * gwei + 2n * GAS_PER_BLOB * gwei;
    const referenceSend = { name: 'proposal', requirement };
    let metrics: FakePublisherManagerMetrics;
    let funder: FakeFunder;
    let manager: TestPublisherManager;

    const createManager = (opts: {
      config?: ConstructorParameters<typeof PublisherManager>[1];
      funder?: TestL1TxUtils & L1TxUtils;
      referenceSend?: typeof referenceSend;
    }) => {
      manager = new TestPublisherManager(withFunder(mockPublishers, opts.funder), opts.config ?? {}, {
        metrics,
        referenceSend: opts.referenceSend,
      });
      publisherManager = manager;
      return manager;
    };

    const addresses = () => mockPublishers.map(p => p.getSenderAddress().toString());

    beforeEach(() => {
      metrics = new FakePublisherManagerMetrics();
      mockPublishers = createMockPublishers(3);
      mockPublishers.forEach(
        p => (p.fees = { maxFeePerGas: 2n * gwei, maxPriorityFeePerGas: gwei, maxFeePerBlobGas: gwei }),
      );
      funder = new FakeFunder(undefined, 5000n);
    });

    it('records the balance and affordable sends of every publisher, including ones that never sent', async () => {
      mockPublishers[0].balance = 3n * required + 1n;
      mockPublishers[1].balance = required - 1n;
      mockPublishers[2].balance = 0n;
      createManager({ referenceSend });

      await manager.checkBalances();

      expect(metrics.snapshot).toEqual({
        publishers: [
          { address: addresses()[0], balance: 3n * required + 1n, sendsAffordable: 3 },
          { address: addresses()[1], balance: required - 1n, sendsAffordable: 0 },
          { address: addresses()[2], balance: 0n, sendsAffordable: 0 },
        ],
        funders: [],
        required,
      });
    });

    it('reports a publisher backed off for insufficient funds as affording no sends, without lifting the backoff', async () => {
      mockPublishers.forEach(p => (p.balance = 2n * required));
      mockPublishers[1].backoffBalance = 2n * required;
      createManager({ referenceSend });

      await manager.checkBalances();

      expect(metrics.snapshot?.publishers.map(p => p.sendsAffordable)).toEqual([2, 0, 2]);
      expect(mockPublishers[1].backoffBalance).toEqual(2n * required);
    });

    it('does not lift an insufficient funds backoff whose balance has since increased', async () => {
      mockPublishers.forEach(p => (p.balance = 2n * required));
      mockPublishers[1].backoffBalance = required;
      createManager({ referenceSend });

      await manager.checkBalances();

      expect(metrics.snapshot?.publishers.map(p => p.sendsAffordable)).toEqual([2, 2, 2]);
      expect(mockPublishers[1].backoffBalance).toEqual(required);
    });

    it('records the funder balance only when a funder is configured', async () => {
      createManager({ referenceSend, funder });
      await manager.checkBalances();
      expect(metrics.snapshot?.funders).toEqual([{ address: funder.getSenderAddress().toString(), balance: 5000n }]);

      createManager({ referenceSend });
      await manager.checkBalances();
      expect(metrics.snapshot?.funders).toEqual([]);
    });

    it('records balances but not affordability when fees cannot be read', async () => {
      mockPublishers.forEach(p => (p.balance = 2n * required));
      mockPublishers[0].failFeeRead = true;
      createManager({ referenceSend });

      await manager.checkBalances();

      expect(metrics.snapshot).toEqual({
        publishers: addresses().map(address => ({ address, balance: 2n * required, sendsAffordable: undefined })),
        funders: [],
        required: undefined,
      });
    });

    it('records balances but not affordability without a reference send', async () => {
      mockPublishers.forEach(p => (p.balance = 0n));
      createManager({});

      await manager.checkBalances();

      expect(metrics.snapshot).toEqual({
        publishers: addresses().map(address => ({ address, balance: 0n, sendsAffordable: undefined })),
        funders: [],
        required: undefined,
      });
    });

    it('records the other publishers when one balance cannot be read', async () => {
      mockPublishers.forEach(p => (p.balance = required));
      mockPublishers[1].failBalanceRead = true;
      createManager({ referenceSend });

      await manager.checkBalances();

      expect(metrics.snapshot?.publishers).toEqual([
        { address: addresses()[0], balance: required, sendsAffordable: 1 },
        { address: addresses()[2], balance: required, sendsAffordable: 1 },
      ]);
    });

    it('tops up publishers below the funding threshold using the balances read in the same check', async () => {
      mockPublishers[0].balance = 50n;
      mockPublishers[1].balance = 200n;
      mockPublishers[2].balance = 30n;
      createManager({
        referenceSend,
        funder,
        config: { publisherFundingThreshold: 100n, publisherFundingAmount: 50n },
      });

      await manager.start();
      await manager.stop();

      expect(funder.sendAndMonitorTransaction).toHaveBeenCalledWith({
        to: MULTI_CALL_3_ADDRESS,
        data: expectedFundingData([mockPublishers[0].getSenderAddress(), mockPublishers[2].getSenderAddress()], 50n),
        value: 100n,
      });
      expect(mockPublishers.map(p => p.balanceReads)).toEqual([1, 1, 1]);
      expect(funder.balanceReads).toEqual(1);
    });

    it('does not repeat the no affordable publisher error after a check that could not tell', async () => {
      mockPublishers.forEach(p => (p.balance = 0n));
      createManager({ referenceSend });
      const errorSpy = jest.spyOn(manager.getLogger(), 'error');

      await manager.checkBalances();
      mockPublishers[0].failFeeRead = true;
      await manager.checkBalances();
      mockPublishers[0].failFeeRead = false;
      await manager.checkBalances();

      expect(errorSpy.mock.calls.filter(([msg]) => msg.startsWith('No publisher can afford'))).toHaveLength(1);
    });

    it('logs the no affordable publisher error again after a publisher became affordable', async () => {
      mockPublishers.forEach(p => (p.balance = 0n));
      createManager({ referenceSend });
      const errorSpy = jest.spyOn(manager.getLogger(), 'error');

      await manager.checkBalances();
      mockPublishers[0].balance = required;
      await manager.checkBalances();
      mockPublishers[0].balance = 0n;
      await manager.checkBalances();

      expect(errorSpy.mock.calls.filter(([msg]) => msg.startsWith('No publisher can afford'))).toHaveLength(2);
    });

    it('runs right after start and clears the recorded balances on stop', async () => {
      mockPublishers.forEach(p => (p.balance = required));
      createManager({ referenceSend });

      await manager.start();
      await retryUntilDefined(() => metrics.snapshot);
      expect(metrics.snapshot?.required).toEqual(required);

      await manager.stop();
      expect(metrics.snapshot).toBeUndefined();
    });
  });

  describe('publisher funding', () => {
    let funder: TestL1TxUtils & L1TxUtils;
    const threshold = 100n;
    const fundingAmount = 50n;

    const createFundedManager = (
      publishers: (TestL1TxUtils & L1TxUtils)[],
      funderInstance?: TestL1TxUtils & L1TxUtils,
      config?: { publisherFundingThreshold?: bigint; publisherFundingAmount?: bigint },
    ) => {
      return new PublisherManager(withFunder(publishers, funderInstance), {
        publisherFundingThreshold: threshold,
        publisherFundingAmount: fundingAmount,
        ...config,
      });
    };

    /** Start the manager and trigger one funding cycle via the RunningPromise. */
    const triggerFunding = async (manager: PublisherManager<L1TxUtils>) => {
      await manager.start();
      // RunningPromise calls the fn immediately on start, so we just need to wait for it to settle
      await sleep(10);
      await manager.stop();
    };

    beforeEach(() => {
      mockPublishers = createMockPublishers(4);
      [99n, 100n, 101n, 0n].forEach((balance, i) => (mockPublishers[i].balance = balance));
    });

    it('asks for a top-up of the publishers below the threshold, also of busy ones', async () => {
      const funder = new FakeFunder(100n);
      mockPublishers[3].state = TxUtilsState.SENT;
      const manager = new TestPublisherManager(mockPublishers, {}, { funder });
      await manager.checkBalances();
      expect(funder.requested).toEqual([getAddresses(0, 3)]);
    });

    it('does not ask for those that may not get one, or whose balance it cannot read', async () => {
      const funder = new FakeFunder(101n);
      const canFund = (address: EthAddress) => !address.equals(mockPublishers[3].getSenderAddress());
      mockPublishers[1].failBalanceRead = true;
      const manager = new TestPublisherManager(mockPublishers, {}, { funder, canFund });
      await manager.checkBalances();
      expect(funder.requested).toEqual([getAddresses(0)]);
    });

    it('reads shared balances again after a top-up', async () => {
      const funder = new FakeFunder(100n);
      const [publisher] = mockPublishers;
      const manager = new PublisherManager([publisher], {}, { funder });
      const reads = new SharedPublisherReads();
      const acquire = () =>
        manager.tryAcquireLease({ requirement: { gasLimit: 100n, blobCount: 0 }, expiresInMs: 5000, reads });
      await expect(acquire()).resolves.toBeUndefined();
      publisher.balance = 1000n;
      await expect(acquire()).resolves.toBeUndefined();
      funder.sendCount++;
      await expect(acquire()).resolves.toBeDefined();
    });

    it('asks for nothing if the funder has no threshold', async () => {
      const funder = new FakeFunder(undefined);
      await new TestPublisherManager(mockPublishers, {}, { funder }).checkBalances();
      expect(funder.requested).toEqual([]);
    });

    it('asks again at each check after a restart, without starting or stopping the funder', async () => {
      const funder = new FakeFunder(100n);
      publisherManager = new PublisherManager(mockPublishers, {}, { funder });
      for (const checks of [1, 2]) {
        await publisherManager.start();
        await retryUntilDefined(() => (funder.requested.length === checks ? true : undefined));
        await publisherManager.stop();
      }
      expect(funder.requested).toEqual([getAddresses(0, 3), getAddresses(0, 3)]);
    });

    it('no funding triggered when no funder configured', async () => {
      mockPublishers = createMockPublishers(1);
      mockPublishers[0].balance = 50n;
      publisherManager = new PublisherManager(mockPublishers, {
        publisherFundingThreshold: threshold,
        publisherFundingAmount: fundingAmount,
      });

      await triggerFunding(publisherManager);

      expect(funder.sendAndMonitorTransaction).not.toHaveBeenCalled();
    });

    it('no funding triggered when config threshold/amount not set', async () => {
      mockPublishers = createMockPublishers(1);
      mockPublishers[0].balance = 50n;
      publisherManager = createFundedManager(mockPublishers, funder, {
        publisherFundingThreshold: undefined,
        publisherFundingAmount: undefined,
      });

      await triggerFunding(publisherManager);

      expect(funder.sendAndMonitorTransaction).not.toHaveBeenCalled();
    });

    it('does not fund when funder balance is less than fundingAmount', async () => {
      mockPublishers = createMockPublishers(1);
      mockPublishers[0].balance = 50n;
      funder.balance = 30n; // less than fundingAmount (50n)
      publisherManager = createFundedManager(mockPublishers, funder);

      await triggerFunding(publisherManager);

      expect(funder.sendAndMonitorTransaction).not.toHaveBeenCalled();
    });

    it('caps funding to affordable number of publishers', async () => {
      mockPublishers = createMockPublishers(3);
      mockPublishers[0].balance = 10n;
      mockPublishers[1].balance = 10n;
      mockPublishers[2].balance = 10n;
      funder.balance = 2n * fundingAmount; // enough for 2, not 3
      publisherManager = createFundedManager(mockPublishers, funder);

      await triggerFunding(publisherManager);

      expect(funder.sendAndMonitorTransaction).toHaveBeenCalledTimes(1);
      expect(funder.sendAndMonitorTransaction).toHaveBeenCalledWith({
        to: MULTI_CALL_3_ADDRESS,
        data: expectedFundingData(
          [mockPublishers[0].getSenderAddress(), mockPublishers[1].getSenderAddress()],
          fundingAmount,
        ),
        value: 2n * fundingAmount,
      });
    });

    it('disables funding when funder address matches a publisher', async () => {
      const sharedAddress = EthAddress.random();
      mockPublishers = createMockPublishers(2, [sharedAddress]);
      mockPublishers[0].balance = 50n; // same address as funder
      mockPublishers[1].balance = 50n; // different address, also below threshold
      funder = new TestL1TxUtils(sharedAddress) as TestL1TxUtils & L1TxUtils;
      funder.balance = 5000n;
      publisherManager = createFundedManager(mockPublishers, funder);

      await triggerFunding(publisherManager);

      // Funding is fully disabled because funder overlaps with a publisher
      expect(funder.sendAndMonitorTransaction).not.toHaveBeenCalled();
    });

    it('batches top-ups independently per funder object identity', async () => {
      mockPublishers = createMockPublishers(3);
      mockPublishers.forEach(p => (p.balance = 10n));
      const funderA = new TestL1TxUtils(EthAddress.random()) as TestL1TxUtils & L1TxUtils;
      const funderB = new TestL1TxUtils(EthAddress.random()) as TestL1TxUtils & L1TxUtils;
      funderA.balance = 5000n;
      funderB.balance = 5000n;
      const sharedFunderA = new SharedL1Sender(funderA);
      const sharedFunderB = new SharedL1Sender(funderB);

      publisherManager = new PublisherManager(
        [
          new Publisher(mockPublishers[0], sharedFunderA),
          new Publisher(mockPublishers[1], sharedFunderB),
          new Publisher(mockPublishers[2], sharedFunderA),
        ],
        { publisherFundingThreshold: threshold, publisherFundingAmount: fundingAmount },
      );

      await triggerFunding(publisherManager);

      expect(funderA.sendAndMonitorTransaction).toHaveBeenCalledTimes(1);
      expect(funderA.sendAndMonitorTransaction).toHaveBeenCalledWith({
        to: MULTI_CALL_3_ADDRESS,
        data: expectedFundingData(
          [mockPublishers[0].getSenderAddress(), mockPublishers[2].getSenderAddress()],
          fundingAmount,
        ),
        value: 2n * fundingAmount,
      });
      expect(funderB.sendAndMonitorTransaction).toHaveBeenCalledTimes(1);
      expect(funderB.sendAndMonitorTransaction).toHaveBeenCalledWith({
        to: MULTI_CALL_3_ADDRESS,
        data: expectedFundingData([mockPublishers[1].getSenderAddress()], fundingAmount),
        value: fundingAmount,
      });
    });

    it('funds publishers in busy states', async () => {
      mockPublishers = createMockPublishers(2);
      mockPublishers[0].balance = 50n;
      mockPublishers[0].state = TxUtilsState.IDLE;
      mockPublishers[1].balance = 50n;
      mockPublishers[1].state = TxUtilsState.SENT; // busy
      publisherManager = createFundedManager(mockPublishers, funder);

      await triggerFunding(publisherManager);

      // Single multicall funds both, even the busy one
      expect(funder.sendAndMonitorTransaction).toHaveBeenCalledTimes(1);
      expect(funder.sendAndMonitorTransaction).toHaveBeenCalledWith({
        to: MULTI_CALL_3_ADDRESS,
        data: expectedFundingData(
          [mockPublishers[0].getSenderAddress(), mockPublishers[1].getSenderAddress()],
          fundingAmount,
        ),
        value: 2n * fundingAmount,
      });
    });
  });

  describe('lifecycle', () => {
    let funder: TestL1TxUtils & L1TxUtils;

    beforeEach(() => {
      funder = new TestL1TxUtils(EthAddress.random()) as TestL1TxUtils & L1TxUtils;
      funder.balance = 5000n;
    });

    it('keeps shared publisher and funder monitoring active until the last publisher manager stops', async () => {
      const [sharedPub] = createMockPublishers(1);
      const sharedSender = new SharedL1Sender(sharedPub);
      const sharedFunder = new SharedL1Sender(funder);
      const first = new PublisherManager([new Publisher(sharedSender, sharedFunder)], {});
      const second = new PublisherManager([new Publisher(sharedSender, sharedFunder)], {});

      await Promise.all([first.start(), second.start()]);
      expect(sharedPub.loadCount).toBe(1);
      expect(funder.loadCount).toBe(1);
      expect(first.isSharedSender(sharedPub)).toBe(true);
      expect(second.isSharedSender(sharedPub)).toBe(true);

      await first.stop();
      expect(sharedPub.interrupted).toBe(false);
      expect(funder.interrupted).toBe(false);
      expect(second.isSharedSender(sharedPub)).toBe(false);

      await second.stop();
      expect(sharedPub.interrupted).toBe(true);
      expect(funder.interrupted).toBe(true);
    });

    it('rolls back partial start failure without interrupting senders held by another active manager', async () => {
      const [sharedPub, failingPub] = createMockPublishers(2);
      const sharedSender = new SharedL1Sender(sharedPub);
      const active = new PublisherManager([new Publisher(sharedSender)], {});
      const failing = new PublisherManager([new Publisher(sharedSender), new Publisher(failingPub)], {});

      await active.start();
      failingPub.failNextLoad = true;
      await expect(failing.start()).rejects.toThrow('load failed');

      // Active manager still owns sharedPub undisturbed.
      expect(sharedPub.interrupted).toBe(false);
      expect(active.isSharedSender(sharedPub)).toBe(false);

      // Retrying succeeds once the failure clears.
      await failing.start();
      expect(active.isSharedSender(sharedPub)).toBe(true);

      await failing.stop();
      await active.stop();
      expect(sharedPub.interrupted).toBe(true);
    });

    it('determines ownership before reading balances so handoff cannot spend against a stale balance', async () => {
      const [sharedPub] = createMockPublishers(1);
      sharedPub.balance = 10n;
      const sharedSender = new SharedL1Sender(sharedPub);
      const sharedFunder = new SharedL1Sender(funder);
      const config = { publisherFundingThreshold: 100n, publisherFundingAmount: 50n };

      const owner = new TestPublisherManager([new Publisher(sharedSender, sharedFunder)], config);
      const standby = new TestPublisherManager([new Publisher(sharedSender, sharedFunder)], config);

      await owner.start();
      await standby.start();
      await sleep(10);
      funder.sendAndMonitorTransaction.mockClear();

      // Pause standby's balance read right after it checks ownership (when owner still holds ownership).
      const readGate = promiseWithResolvers<void>();
      const readStarted = promiseWithResolvers<void>();
      const origGetBalance = sharedPub.getSenderBalance.bind(sharedPub);
      sharedPub.getSenderBalance = async () => {
        readStarted.resolve();
        await readGate.promise;
        return origGetBalance();
      };

      const standbyCheck = standby.checkBalances();
      await readStarted.promise;

      // Owner stops and releases ownership while standby is mid-check on a stale balance.
      sharedPub.getSenderBalance = origGetBalance;
      await owner.stop();
      readGate.resolve();
      await standbyCheck;

      // Standby must NOT fund on the stale check; a subsequent fresh check DOES fund.
      expect(funder.sendAndMonitorTransaction).not.toHaveBeenCalled();

      await standby.checkBalances();
      expect(funder.sendAndMonitorTransaction).toHaveBeenCalledTimes(1);

      await standby.stop();
    });

    it('never allows an unfunded manager to spend even after the funded manager stops', async () => {
      const [sharedPub] = createMockPublishers(1);
      sharedPub.balance = 10n;
      const sharedSender = new SharedL1Sender(sharedPub);
      const sharedFunder = new SharedL1Sender(funder);
      const config = { publisherFundingThreshold: 100n, publisherFundingAmount: 50n };

      const unfundedSequencer = new TestPublisherManager([new Publisher(sharedSender)], config);
      const fundedProver = new TestPublisherManager([new Publisher(sharedSender, sharedFunder)], config);

      await unfundedSequencer.start();
      await fundedProver.start();
      await sleep(10);
      expect(funder.sendAndMonitorTransaction).toHaveBeenCalledTimes(1);
      funder.sendAndMonitorTransaction.mockClear();

      await fundedProver.stop();
      expect(sharedPub.interrupted).toBe(false);
      await unfundedSequencer.checkBalances();
      expect(funder.sendAndMonitorTransaction).not.toHaveBeenCalled();

      await unfundedSequencer.stop();
      expect(sharedPub.interrupted).toBe(true);
    });

    it('stop interrupts all publishers and the funder', async () => {
      mockPublishers = createMockPublishers(3);
      publisherManager = new PublisherManager(withFunder(mockPublishers, funder), {});

      await publisherManager.start();
      await publisherManager.stop();

      expect(mockPublishers.every(p => p.interrupted)).toBe(true);
    });

    it('start after stop clears the interrupted flag so publishing works again', async () => {
      mockPublishers = createMockPublishers(3);
      publisherManager = new PublisherManager(withFunder(mockPublishers, funder), {});

      await publisherManager.start();
      await publisherManager.stop();
      expect(mockPublishers.every(p => p.interrupted)).toBe(true);

      // Restart: interrupted must be cleared, otherwise sendTransaction would throw InterruptError.
      await publisherManager.start();

      expect(mockPublishers.every(p => !p.interrupted)).toBe(true);
    });

    it('a second start does not reload state, which would duplicate background monitors', async () => {
      mockPublishers = createMockPublishers(1);
      publisherManager = new PublisherManager(mockPublishers, {});

      await publisherManager.start();
      await publisherManager.start();

      expect(mockPublishers[0].loadCount).toBe(1);
    });

    it('a start after a stop reloads state so in-flight txs resume monitoring', async () => {
      mockPublishers = createMockPublishers(1);
      publisherManager = new PublisherManager(mockPublishers, {});

      await publisherManager.start();
      await publisherManager.stop();
      await publisherManager.start();

      expect(mockPublishers[0].loadCount).toBe(2);
    });

    it('a failed start can be retried', async () => {
      mockPublishers = createMockPublishers(1);
      publisherManager = new PublisherManager(mockPublishers, {});

      mockPublishers[0].failNextLoad = true;
      await expect(publisherManager.start()).rejects.toThrow('load failed');

      await publisherManager.start();
      expect(mockPublishers[0].loadCount).toBe(1);
    });

    it('is idempotent on double stop', async () => {
      mockPublishers = createMockPublishers(2);
      publisherManager = new PublisherManager(mockPublishers, {});

      await publisherManager.start();
      await publisherManager.stop();
      await expect(publisherManager.stop()).resolves.not.toThrow();

      expect(mockPublishers.every(p => p.interrupted)).toBe(true);
    });

    it('resumes periodic funding checks after a restart', async () => {
      mockPublishers = createMockPublishers(1);
      mockPublishers[0].balance = 50n; // stays below threshold, so every funding check funds it
      publisherManager = new PublisherManager(withFunder(mockPublishers, funder), {
        publisherFundingThreshold: 100n,
        publisherFundingAmount: 50n,
      });

      await publisherManager.start();
      await sleep(10);
      await publisherManager.stop();
      expect(funder.sendAndMonitorTransaction).toHaveBeenCalledTimes(1);

      // The funding loop must be re-armed by the restart, triggering another immediate check.
      await publisherManager.start();
      await sleep(10);
      await publisherManager.stop();
      expect(funder.sendAndMonitorTransaction).toHaveBeenCalledTimes(2);
    });
  });

  async function retryUntilDefined<T>(fn: () => T | undefined): Promise<T> {
    for (let i = 0; i < 100; i++) {
      const value = fn();
      if (value !== undefined) {
        return value;
      }
      await sleep(10);
    }
    throw new Error('Timed out waiting for value');
  }

  function createMockPublishers(count: number, addresses: EthAddress[] = []): (TestL1TxUtils & L1TxUtils)[] {
    const tempAddress = [...addresses];
    return times(
      count,
      () => new TestL1TxUtils(tempAddress.shift() || EthAddress.random()) as TestL1TxUtils & L1TxUtils,
    );
  }
});

/** Remembers what it is asked for, and sends nothing. */
class FakeFunder {
  public sendCount = 0;
  public readonly requested: EthAddress[][] = [];
  private readonly address = EthAddress.random();

  constructor(
    public readonly threshold: bigint | undefined,
    private readonly balance = 0n,
  ) {}

  public getSenderAddress() {
    return this.address;
  }

  public getSenderBalance() {
    return Promise.resolve(this.balance);
  }

  public request(accounts: EthAddress[]) {
    this.requested.push(accounts);
  }
}

/** Exposes the balance check so tests can run it without waiting for the loop. */
class TestPublisherManager extends PublisherManager<L1TxUtils> {
  public override checkBalances(): Promise<void> {
    return super.checkBalances();
  }

  public getLogger() {
    return this.log;
  }
}

/** Keeps the last balance snapshot recorded by the manager, as the metrics exporter would observe it. */
class FakePublisherManagerMetrics implements IPublisherManagerMetrics {
  public snapshot: PublisherBalanceSnapshot | undefined;

  public recordBalanceSnapshot(snapshot: PublisherBalanceSnapshot | undefined): void {
    this.snapshot = snapshot;
  }
}

class TestL1TxUtils {
  public state: TxUtilsState = TxUtilsState.IDLE;
  public lastMinedAtBlockNumber: bigint | undefined = undefined;
  public balance: bigint = 1000n;
  public fees: FeesPerGas = { maxFeePerGas: 1n, maxPriorityFeePerGas: 1n };
  /** Mirrors L1TxUtils' insufficient funds backoff mark. */
  public backoffBalance: bigint | undefined = undefined;
  /** Mirrors the real ReadOnlyL1TxUtils.interrupted flag so tests can assert publishing is re-enabled. */
  public interrupted = false;
  public loadCount = 0;
  public failNextLoad = false;
  public balanceReads = 0;
  public failBalanceRead = false;
  public failFeeRead = false;

  constructor(public senderAddress: EthAddress) {}

  public getSenderBalance() {
    this.balanceReads++;
    return this.failBalanceRead ? Promise.reject(new Error('balance read failed')) : Promise.resolve(this.balance);
  }

  public getSenderAddress() {
    return this.senderAddress;
  }

  public getFeesPerGas() {
    return this.failFeeRead ? Promise.reject(new Error('fee read failed')) : Promise.resolve(this.fees);
  }

  public getInsufficientFundsAtBalance() {
    return this.backoffBalance;
  }

  public hasActiveInsufficientFundsBackoff(currentBalance: bigint) {
    return this.backoffBalance !== undefined && currentBalance <= this.backoffBalance;
  }

  public isBackedOffForInsufficientFunds(currentBalance: bigint) {
    if (this.backoffBalance === undefined) {
      return false;
    }
    if (currentBalance > this.backoffBalance) {
      this.backoffBalance = undefined;
      return false;
    }
    return true;
  }

  public loadStateAndResumeMonitoring() {
    if (this.failNextLoad) {
      this.failNextLoad = false;
      return Promise.reject(new Error('load failed'));
    }
    this.loadCount++;
    return Promise.resolve();
  }

  public interrupt() {
    this.interrupted = true;
  }

  public restart() {
    this.interrupted = false;
  }

  public waitMonitoringStopped(_timeoutSeconds = 10) {
    return Promise.resolve();
  }
}
