import type { RollupContract } from '@aztec-labs/ethereum/contracts';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { EpochNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { times } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import type { L1RollupConstants } from '@aztec-labs/stdlib/epoch-helpers';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { type MockProxy, mock } from 'jest-mock-extended';
import { type GetBlockParameters, type GetBlockReturnType, type Hex, RpcRequestError, encodeErrorResult } from 'viem';

import type { CommitteeLookup, KnownCommitteeLookup, ProposerLookup } from './committee_lookup.js';
import { EpochCache, PROPOSER_PIPELINING_SLOT_OFFSET } from './epoch_cache.js';

class TestEpochCache extends EpochCache {
  /** Seeds the cache with a finalized entry so tests don't need to hit the mock rollup for known epochs. */
  public seedCache(epoch: EpochNumber, committeeInfo: KnownCommitteeLookup): void {
    this.cache.set(epoch, {
      kind: 'committee',
      data: committeeInfo,
      lastQueryL1BlockNumber: 0n,
      lastQueryL1BlockHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
      lastRefreshL1Timestamp: BigInt(Math.floor(Date.now() / 1000)) + 10000n,
      finalized: true,
    });
  }

  /** Seeds the cache with a fresh marker for an epoch whose seed is not fixed yet. */
  public seedUnstable(epoch: EpochNumber, l1BlockNumber: bigint): void {
    this.cache.set(epoch, {
      kind: 'unstable',
      l1BlockNumber,
      lastRefreshL1Timestamp: BigInt(Math.floor(Date.now() / 1000)) + 10000n,
    });
  }

  public setCacheSize(size: number): void {
    this.config.cacheSize = size;
  }
}

/** Returns a lookup's committee, failing the test unless it has members. */
function membersOf(lookup: CommitteeLookup): EthAddress[] {
  if (lookup.state !== 'members') {
    throw new Error(`Expected a committee with members, got ${lookup.state}`);
  }
  return lookup.committee;
}

/** Returns a lookup's proposer, failing the test unless the committee has members. */
function proposerOf(lookup: ProposerLookup): EthAddress {
  if (lookup.state !== 'members') {
    throw new Error(`Expected a proposer, got ${lookup.state}`);
  }
  return lookup.proposer;
}

/** Stubs an L1 block with the only fields the cache reads. */
function makeL1Block(fields: Pick<GetBlockReturnType, 'timestamp' | 'number' | 'hash'>): GetBlockReturnType {
  return mock<GetBlockReturnType>(fields);
}

describe('EpochCache', () => {
  let rollupContract: MockProxy<RollupContract>;
  let epochCache: TestEpochCache;
  let client: MockProxy<ViemPublicClient>;

  // Test constants
  const SLOT_DURATION = 12;
  const EPOCH_DURATION = 32; // 384 seconds
  let l1GenesisTime: bigint;

  const testCommittee = [
    EthAddress.fromString('0x0000000000000000000000000000000000000001'),
    EthAddress.fromString('0x0000000000000000000000000000000000000002'),
    EthAddress.fromString('0x0000000000000000000000000000000000000003'),
  ];

  const extraTestValidator = EthAddress.fromString('0x0000000000000000000000000000000000000004');

  // The cast is needed because viem types the block returned by `getBlock` by its type parameters.
  const mockGetBlock = (impl: (args?: GetBlockParameters) => Promise<GetBlockReturnType>) =>
    client.getBlock.mockImplementation(impl as typeof client.getBlock);

  beforeEach(() => {
    client = mock<ViemPublicClient>();
    rollupContract = mock<RollupContract>({ client });

    // Mock the getCommitteeAt method
    rollupContract.getCommitteeAt.mockResolvedValue(testCommittee);
    rollupContract.getSampleSeedAt.mockResolvedValue(Buffer32.fromBigInt(0n));
    rollupContract.getAttesters.mockResolvedValue(testCommittee);
    rollupContract.isEscapeHatchOpen.mockResolvedValue(false);

    l1GenesisTime = BigInt(Math.floor(Date.now() / 1000));

    // Mock the client.getBlock method for timestamp retrieval.
    // Return a timestamp far enough in the future to accommodate test queries.
    // lagInEpochsForRandao * epochDuration * slotDuration = 2 * 32 * 12 = 768 seconds
    // Add extra buffer for random slots in tests (e.g., 1000 slots = 12000 seconds)
    const futureTimestamp = l1GenesisTime + BigInt(768 + 12000);
    client.getBlock.mockResolvedValue(
      makeL1Block({
        timestamp: futureTimestamp,
        number: 100n,
        hash: '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef',
      }),
    );

    // Setup fake timers
    jest.useFakeTimers();

    // Initialize with test constants
    const testConstants: L1RollupConstants & { lagInEpochsForValidatorSet: number; lagInEpochsForRandao: number } = {
      l1StartBlock: 0n,
      l1GenesisTime,
      slotDuration: SLOT_DURATION,
      ethereumSlotDuration: SLOT_DURATION,
      epochDuration: EPOCH_DURATION,
      proofSubmissionEpochs: 1,
      targetCommitteeSize: 48,
      lagInEpochsForValidatorSet: 2,
      lagInEpochsForRandao: 2,
    };

    epochCache = new TestEpochCache(rollupContract, testConstants);
    // Initialize the cache with the initial epoch's committee
    epochCache.seedCache(EpochNumber(0), {
      state: 'members',
      epoch: EpochNumber(0),
      committee: testCommittee,
      seed: 0n,
      isEscapeHatchOpen: false,
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('should cache the validator set for the length of an epoch', async () => {
    // Initial call to get validators
    const initialCommittee = membersOf(await epochCache.getCommittee());
    expect(initialCommittee).toEqual(testCommittee);
    // Not called as we should cache with the initial validator set
    expect(rollupContract.getCommitteeAt).toHaveBeenCalledTimes(0);

    // Move time forward within the same epoch (less than EPOCH_DURATION) (x 1000 for milliseconds)
    jest.setSystemTime(Date.now() + (Number(EPOCH_DURATION * SLOT_DURATION) / 4) * 1000);

    // Add another validator to the set
    rollupContract.getCommitteeAt.mockResolvedValue([...testCommittee, extraTestValidator]);

    // Should use cached validators
    const midEpochCommittee = membersOf(await epochCache.getCommittee());
    expect(midEpochCommittee).toEqual(testCommittee);
    expect(rollupContract.getCommitteeAt).toHaveBeenCalledTimes(0); // Still cached

    // Move time forward to next epoch (x 1000 for milliseconds)
    jest.setSystemTime(Date.now() + Number(EPOCH_DURATION * SLOT_DURATION) * 1000);

    // Should fetch new validator
    const nextEpochCommittee = membersOf(await epochCache.getCommittee());
    expect(nextEpochCommittee).toEqual([...testCommittee, extraTestValidator]);
    expect(rollupContract.getCommitteeAt).toHaveBeenCalledTimes(1); // Called again for new epoch
  });

  it('should correctly get current validator based on slot number', async () => {
    // Set initial time to a known slot
    const initialTime = Number(l1GenesisTime) * 1000; // Convert to milliseconds
    jest.setSystemTime(initialTime);

    // The valid proposer has been calculated in advance to be [1,1,0] for the slots chosen
    // Hence the chosen values for testCommittee below

    // Get validator for slot 0
    const { currentSlot } = epochCache.getCurrentAndNextSlot();
    const currentProposer = proposerOf(await epochCache.lookupProposer(currentSlot));
    expect(currentProposer).toEqual(testCommittee[1]);

    // Move to next slot
    jest.setSystemTime(initialTime + Number(SLOT_DURATION) * 1000);
    const { currentSlot: nextSlot } = epochCache.getCurrentAndNextSlot();
    const nextProposer = proposerOf(await epochCache.lookupProposer(nextSlot));
    expect(nextProposer).toEqual(testCommittee[1]);

    // Move to slot that wraps around validator set
    jest.setSystemTime(initialTime + Number(SLOT_DURATION) * 3 * 1000);
    const { currentSlot: nextNextSlot } = epochCache.getCurrentAndNextSlot();
    const nextNextProposer = proposerOf(await epochCache.lookupProposer(nextNextSlot));
    expect(nextNextProposer).toEqual(testCommittee[0]);
  });

  it('should request to update the validator set when on the epoch boundary', async () => {
    // Set initial time to a known slot
    const initialTime = Number(l1GenesisTime) * 1000; // Convert to milliseconds
    jest.setSystemTime(initialTime);

    // Move forward to slot before the epoch boundary
    jest.setSystemTime(initialTime + Number(SLOT_DURATION) * (EPOCH_DURATION - 1) * 1000);

    // Should request to update the validator set
    const { nextSlot } = epochCache.getCurrentAndNextSlot();
    await epochCache.lookupProposer(nextSlot);
    expect(rollupContract.getCommitteeAt).toHaveBeenCalledTimes(1);
  });

  it('should compute the correct timestamp for a given slot', async () => {
    const { l1GenesisTime, slotDuration, epochDuration } = epochCache.getL1Constants();

    // generate a random slot greater than `epochDuration`
    const targetSlot = BigInt(epochDuration) + BigInt(Math.floor(Math.random() * 1000));
    const slotTimestamp = l1GenesisTime + targetSlot * BigInt(slotDuration);

    const expectedCommittee = [EthAddress.fromString('0x000000000000000000000000000000000000BEEF')];
    const expectedSeed = Buffer32.fromBigInt(999n);
    rollupContract.getCommitteeAt.mockResolvedValue(expectedCommittee);
    rollupContract.getSampleSeedAt.mockResolvedValue(expectedSeed);

    await epochCache.getCommittee(SlotNumber.fromBigInt(targetSlot));

    expect(rollupContract.getCommitteeAt).toHaveBeenCalledTimes(1);
    expect(rollupContract.getCommitteeAt).toHaveBeenCalledWith(slotTimestamp, { blockNumber: 100n });

    expect(rollupContract.getSampleSeedAt).toHaveBeenCalledTimes(1);
    expect(rollupContract.getSampleSeedAt).toHaveBeenCalledWith(slotTimestamp, { blockNumber: 100n });
  });

  it('should cache multiple epochs', async () => {
    // Initial call to get validators
    const initialCommittee = membersOf(await epochCache.getCommittee());
    expect(initialCommittee).toEqual(testCommittee);

    // Move time forward to next epoch (x 1000 for milliseconds)
    jest.setSystemTime(Date.now() + Number(EPOCH_DURATION * SLOT_DURATION) * 1000);

    // Add another validator to the set
    rollupContract.getCommitteeAt.mockResolvedValue([...testCommittee, extraTestValidator]);

    // Should fetch new validator
    const nextEpochCommittee = membersOf(await epochCache.getCommittee());
    expect(nextEpochCommittee).toEqual([...testCommittee, extraTestValidator]);
    expect(rollupContract.getCommitteeAt).toHaveBeenCalledTimes(1); // Called again for new epoch
    rollupContract.getCommitteeAt.mockClear();

    // Should return the previous epoch still cached (SlotNumber(1) is a slot number, not an epoch)
    const initialCommitteeRerequested = membersOf(await epochCache.getCommittee(SlotNumber(1)));
    expect(initialCommitteeRerequested).toEqual(testCommittee);
    expect(rollupContract.getCommitteeAt).toHaveBeenCalledTimes(0); // Cached
  });

  it('should purge old epochs', async () => {
    // Set the cache size to 3 epochs
    epochCache.setCacheSize(3);

    const extraValidators = [4, 5, 6, 7].map(EthAddress.fromNumber);
    const committees = times(4, i => [...testCommittee, ...extraValidators.slice(0, i)]);

    // Seed the cache with 3 epochs worth of data
    for (let i = 0; i < 3; i++) {
      rollupContract.getCommitteeAt.mockResolvedValue(committees[i]);
      const actual = membersOf(await epochCache.getCommittee(SlotNumber(i * EPOCH_DURATION)));
      expect(actual).toEqual(committees[i]);
      expect(rollupContract.getCommitteeAt).toHaveBeenCalledTimes(i); // Epoch 0 is already initialized
    }

    // Requesting any of them should not call the contract again
    rollupContract.getCommitteeAt.mockClear();
    for (let i = 0; i < 3; i++) {
      const actual = membersOf(await epochCache.getCommittee(SlotNumber(i * EPOCH_DURATION)));
      expect(actual).toEqual(committees[i]);
      expect(rollupContract.getCommitteeAt).toHaveBeenCalledTimes(0);
    }

    // Requesting another epoch should cause the oldest to be purged
    rollupContract.getCommitteeAt.mockResolvedValue(committees[3]);
    const fourth = membersOf(await epochCache.getCommittee(SlotNumber(3 * EPOCH_DURATION)));
    expect(fourth).toEqual(committees[3]);
    expect(rollupContract.getCommitteeAt).toHaveBeenCalledTimes(1);
    rollupContract.getCommitteeAt.mockClear();

    expect(epochCache.getFinalizedCommittee(EpochNumber(0))).toBeUndefined();

    // So when going back to the first epoch, it should be re-requested from the contract
    rollupContract.getCommitteeAt.mockResolvedValue(committees[0]);
    const first = membersOf(await epochCache.getCommittee(SlotNumber(0 * EPOCH_DURATION)));
    expect(first).toEqual(committees[0]);
    expect(rollupContract.getCommitteeAt).toHaveBeenCalledTimes(1);
  });

  describe('finalized committees', () => {
    it('serves a committee cached as finalized without reading L1', () => {
      expect(epochCache.getFinalizedCommittee(EpochNumber(0))).toEqual(testCommittee);
      expect(client.getBlock).not.toHaveBeenCalled();
      expect(rollupContract.getCommitteeAt).not.toHaveBeenCalled();
    });

    it('serves nothing for an epoch that is not cached, without reading L1', () => {
      expect(epochCache.getFinalizedCommittee(EpochNumber(1))).toBeUndefined();
      expect(client.getBlock).not.toHaveBeenCalled();
      expect(rollupContract.getCommitteeAt).not.toHaveBeenCalled();
    });

    it.each([
      ['an unstable epoch', (epoch: EpochNumber) => epochCache.seedUnstable(epoch, 100n)],
      [
        'a missing committee',
        (epoch: EpochNumber) =>
          epochCache.seedCache(epoch, { state: 'none', epoch, seed: 0n, isEscapeHatchOpen: false }),
      ],
      [
        'an open committee',
        (epoch: EpochNumber) =>
          epochCache.seedCache(epoch, { state: 'open', epoch, seed: 0n, isEscapeHatchOpen: false }),
      ],
    ])('serves nothing for %s', (_, seed) => {
      seed(EpochNumber(1));
      expect(epochCache.getFinalizedCommittee(EpochNumber(1))).toBeUndefined();
    });
  });

  it('should return all validators', async () => {
    let testTime = new Date();
    jest.setSystemTime(testTime);
    const initialValidators = times(100, i => EthAddress.fromNumber(i + 1));
    const updatedValidators = times(100, i => EthAddress.fromNumber(i + 101));
    rollupContract.getAttesters.mockResolvedValueOnce(initialValidators);
    const validators = await epochCache.getRegisteredValidators();
    expect(validators.map(v => v.toString())).toEqual(initialValidators.map(v => v.toString()));
    expect(rollupContract.getAttesters).toHaveBeenCalledTimes(1);

    // Move forward 30 seconds and it should return the cached attesters
    testTime = new Date(testTime.getTime() + 30 * 1000);
    jest.setSystemTime(testTime);
    const validators2 = await epochCache.getRegisteredValidators();
    expect(validators2.map(v => v.toString())).toEqual(initialValidators.map(v => v.toString()));
    expect(rollupContract.getAttesters).toHaveBeenCalledTimes(1);

    // Move forward in time past 60 seconds and we should query the contract again
    testTime = new Date(testTime.getTime() + 31 * 1000);
    jest.setSystemTime(testTime);
    rollupContract.getAttesters.mockResolvedValueOnce(updatedValidators);
    const validators3 = await epochCache.getRegisteredValidators();
    expect(validators3.map(v => v.toString())).toEqual(updatedValidators.map(v => v.toString()));
    expect(rollupContract.getAttesters).toHaveBeenCalledTimes(2);
  });

  it('reports an unstable committee when querying committee for future epoch beyond lag', async () => {
    const { l1GenesisTime, epochDuration } = epochCache.getL1Constants();

    // Mock the client to return a current L1 timestamp that's close to genesis
    const currentL1Timestamp = l1GenesisTime + BigInt(100); // Just 100 seconds after genesis
    client.getBlock.mockResolvedValue(
      makeL1Block({
        timestamp: currentL1Timestamp,
        number: 1n,
        hash: '0x0000000000000000000000000000000000000000000000000000000000000001',
      }),
    );

    // Calculate a slot far in the future (epoch 100) that's definitely not cached
    // and is beyond the allowed lag
    const futureEpoch = BigInt(100);
    const futureSlot = futureEpoch * BigInt(epochDuration);

    // The committee for this future slot is unstable: its sampled epoch has not even started on L1
    expect(await epochCache.getCommittee(SlotNumber.fromBigInt(futureSlot))).toMatchObject({ state: 'unstable' });
  });

  describe('TTL-based caching', () => {
    it('should do a lightweight refresh (no full re-fetch) after TTL if no reorg', async () => {
      const epoch1Slot = SlotNumber(EPOCH_DURATION);
      const samplingTs =
        l1GenesisTime + BigInt(EPOCH_DURATION * SLOT_DURATION) - BigInt(2 * EPOCH_DURATION * SLOT_DURATION);

      const mockBlock = () => {
        const nowSec = BigInt(Math.floor(Date.now() / 1000));
        return (args?: GetBlockParameters) => {
          if (args?.blockTag === 'finalized') {
            return Promise.resolve(makeL1Block({ timestamp: samplingTs - 1n, number: 50n, hash: '0xaaa' }));
          }
          // Return the SAME hash for blockNumber queries (no reorg)
          if (args?.blockNumber !== undefined) {
            return Promise.resolve(makeL1Block({ timestamp: nowSec, number: args.blockNumber, hash: '0xbbb' }));
          }
          return Promise.resolve(makeL1Block({ timestamp: nowSec, number: 100n, hash: '0xbbb' }));
        };
      };

      mockGetBlock(mockBlock());
      rollupContract.getCommitteeAt.mockResolvedValue(testCommittee);
      rollupContract.getSampleSeedAt.mockResolvedValue(Buffer32.fromBigInt(42n));

      // First call: full fetch
      const result1 = await epochCache.getCommittee(epoch1Slot);
      expect(membersOf(result1)).toEqual(testCommittee);
      expect(rollupContract.getCommitteeAt).toHaveBeenCalledTimes(1);
      rollupContract.getCommitteeAt.mockClear();

      // Advance past TTL
      jest.setSystemTime(Date.now() + SLOT_DURATION * 1000);
      mockGetBlock(mockBlock());

      // After TTL: lightweight refresh — block hash matches, so NO call to getCommitteeAt
      const result2 = await epochCache.getCommittee(epoch1Slot);
      expect(membersOf(result2)).toEqual(testCommittee); // same data, no reorg
      expect(result2).toMatchObject({ seed: 42n });
      expect(rollupContract.getCommitteeAt).toHaveBeenCalledTimes(0);
    });

    it('should do a full re-fetch after TTL if a reorg is detected', async () => {
      const epoch1Slot = SlotNumber(EPOCH_DURATION);
      const samplingTs =
        l1GenesisTime + BigInt(EPOCH_DURATION * SLOT_DURATION) - BigInt(2 * EPOCH_DURATION * SLOT_DURATION);

      const mockBlock = (hash: Hex) => {
        const nowSec = BigInt(Math.floor(Date.now() / 1000));
        return (args?: GetBlockParameters) => {
          if (args?.blockTag === 'finalized') {
            return Promise.resolve(makeL1Block({ timestamp: samplingTs - 1n, number: 50n, hash: '0xfin' }));
          }
          if (args?.blockNumber !== undefined) {
            return Promise.resolve(makeL1Block({ timestamp: nowSec, number: args.blockNumber, hash }));
          }
          return Promise.resolve(makeL1Block({ timestamp: nowSec, number: 100n, hash }));
        };
      };

      mockGetBlock(mockBlock('0xoriginal'));
      rollupContract.getCommitteeAt.mockResolvedValue(testCommittee);
      rollupContract.getSampleSeedAt.mockResolvedValue(Buffer32.fromBigInt(42n));

      await epochCache.getCommittee(epoch1Slot);
      expect(rollupContract.getCommitteeAt).toHaveBeenCalledTimes(1);
      rollupContract.getCommitteeAt.mockClear();

      // Advance past TTL
      jest.setSystemTime(Date.now() + SLOT_DURATION * 1000);

      // Simulate reorg: block at the same number now has a different hash
      const updatedCommittee = [...testCommittee, extraTestValidator];
      mockGetBlock(mockBlock('0xreorged'));
      rollupContract.getCommitteeAt.mockResolvedValue(updatedCommittee);
      rollupContract.getSampleSeedAt.mockResolvedValue(Buffer32.fromBigInt(99n));

      const result = await epochCache.getCommittee(epoch1Slot);
      expect(membersOf(result)).toEqual(updatedCommittee);
      expect(result).toMatchObject({ seed: 99n });
      expect(rollupContract.getCommitteeAt).toHaveBeenCalledTimes(1); // full re-fetch
    });

    it('should NOT re-query finalized data after ethereumSlotDuration', async () => {
      const epoch1Slot = SlotNumber(EPOCH_DURATION);
      const epoch1Ts = l1GenesisTime + BigInt(EPOCH_DURATION * SLOT_DURATION);
      const latestTs = epoch1Ts + 10000n;
      // The finalized block is the block the entry is read at
      const finalizedTs = epoch1Ts + 10000n;

      mockGetBlock(args => {
        if (args?.blockTag === 'finalized') {
          return Promise.resolve(makeL1Block({ timestamp: finalizedTs, number: 100n, hash: '0xccc' }));
        }
        return Promise.resolve(makeL1Block({ timestamp: latestTs, number: 100n, hash: '0xddd' }));
      });

      rollupContract.getCommitteeAt.mockResolvedValue(testCommittee);
      rollupContract.getSampleSeedAt.mockResolvedValue(Buffer32.fromBigInt(42n));

      await epochCache.getCommittee(epoch1Slot);
      expect(epochCache.isFinalized(EpochNumber(1))).toBe(true);
      expect(rollupContract.getCommitteeAt).toHaveBeenCalledTimes(1);

      // Advance well past TTL
      jest.setSystemTime(Date.now() + SLOT_DURATION * 10 * 1000);
      rollupContract.getCommitteeAt.mockClear();

      // Should still return cached data, no re-query
      await epochCache.getCommittee(epoch1Slot);
      expect(rollupContract.getCommitteeAt).toHaveBeenCalledTimes(0);
    });

    it('should coalesce concurrent requests for the same epoch', async () => {
      const epoch1Slot = SlotNumber(EPOCH_DURATION);
      const epoch1Ts = l1GenesisTime + BigInt(EPOCH_DURATION * SLOT_DURATION);
      const latestTs = epoch1Ts + 10000n;

      const latestBlock = promiseWithResolvers<GetBlockReturnType>();
      mockGetBlock(args =>
        args?.blockTag === 'finalized'
          ? Promise.resolve(makeL1Block({ timestamp: latestTs, number: 100n, hash: '0xeee' }))
          : latestBlock.promise,
      );
      rollupContract.getCommitteeAt.mockResolvedValue(testCommittee);
      rollupContract.getSampleSeedAt.mockResolvedValue(Buffer32.fromBigInt(0n));

      // Fire two concurrent requests
      const p1 = epochCache.getCommittee(epoch1Slot);
      const p2 = epochCache.getCommittee(epoch1Slot);

      expect(epochCache.getFinalizedCommittee(EpochNumber(1))).toBeUndefined();

      // Only one fetch should be in-flight
      expect(client.getBlock).toHaveBeenCalledTimes(1);

      // Resolve and both promises should return the same result from a single committee read
      latestBlock.resolve(makeL1Block({ timestamp: latestTs, number: 100n, hash: '0xeee' }));
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(membersOf(r1)).toEqual(testCommittee);
      expect(membersOf(r2)).toEqual(testCommittee);
      expect(rollupContract.getCommitteeAt).toHaveBeenCalledTimes(1);
    });

    it('should eventually mark a non-finalized entry as finalized on re-query', async () => {
      const epoch1Slot = SlotNumber(EPOCH_DURATION);
      const epoch1Ts = l1GenesisTime + BigInt(EPOCH_DURATION * SLOT_DURATION);
      const samplingTs = epoch1Ts - BigInt(2 * EPOCH_DURATION * SLOT_DURATION); // lag=2
      const nowSec = BigInt(Math.floor(Date.now() / 1000));

      // First call: not finalized (finalized block behind the block the entry is read at)
      mockGetBlock(args => {
        if (args?.blockTag === 'finalized') {
          return Promise.resolve(makeL1Block({ timestamp: samplingTs - 1n, number: 50n, hash: '0xf1' }));
        }
        return Promise.resolve(makeL1Block({ timestamp: nowSec, number: 100n, hash: '0xf2' }));
      });

      rollupContract.getCommitteeAt.mockResolvedValue(testCommittee);
      rollupContract.getSampleSeedAt.mockResolvedValue(Buffer32.fromBigInt(42n));

      await epochCache.getCommittee(epoch1Slot);
      expect(epochCache.isFinalized(EpochNumber(1))).toBe(false);

      // Advance past TTL
      jest.setSystemTime(Date.now() + SLOT_DURATION * 1000);
      const newNowSec = BigInt(Math.floor(Date.now() / 1000));

      // Second call: now finalized (finalized block caught up with the block the entry was read at)
      mockGetBlock(args => {
        if (args?.blockTag === 'finalized') {
          return Promise.resolve(makeL1Block({ timestamp: samplingTs + 1n, number: 100n, hash: '0xf3' }));
        }
        // The block the entry was read at was not reorged
        if (args?.blockNumber === 100n) {
          return Promise.resolve(makeL1Block({ timestamp: nowSec, number: 100n, hash: '0xf2' }));
        }
        return Promise.resolve(makeL1Block({ timestamp: newNowSec, number: 110n, hash: '0xf4' }));
      });

      await epochCache.getCommittee(epoch1Slot);
      expect(epochCache.isFinalized(EpochNumber(1))).toBe(true);
    });

    it('treats entries as not finalized when L1 has no finalized block yet', async () => {
      const epoch1Slot = SlotNumber(EPOCH_DURATION);
      const epoch1Ts = l1GenesisTime + BigInt(EPOCH_DURATION * SLOT_DURATION);
      const latestTs = epoch1Ts + 10000n;

      mockGetBlock(args => {
        if (args?.blockTag === 'finalized') {
          return Promise.reject(new Error('finalized block not found'));
        }
        return Promise.resolve(makeL1Block({ timestamp: latestTs, number: 100n, hash: '0xddd' }));
      });

      rollupContract.getCommitteeAt.mockResolvedValue(testCommittee);
      rollupContract.getSampleSeedAt.mockResolvedValue(Buffer32.fromBigInt(42n));

      const result = await epochCache.getCommittee(epoch1Slot);
      expect(membersOf(result)).toEqual(testCommittee);
      expect(epochCache.isFinalized(EpochNumber(1))).toBe(false);

      // Advance past TTL; should re-query since entry is not finalized.
      jest.setSystemTime(Date.now() + SLOT_DURATION * 1000);
      rollupContract.getCommitteeAt.mockClear();
      await epochCache.getCommittee(epoch1Slot);
      expect(rollupContract.getCommitteeAt).toHaveBeenCalledTimes(0); // lightweight refresh
    });
  });

  describe('reads against per-block L1 state', () => {
    const EPOCH_SECONDS = BigInt(EPOCH_DURATION * SLOT_DURATION);
    // With lagInEpochsForRandao = 2, the seed for epoch 5 samples the randao checkpointed in epoch 3.
    const targetEpoch = EpochNumber(5);
    const targetSlot = SlotNumber(5 * EPOCH_DURATION);
    const startOfEpoch = (epoch: number) => l1GenesisTime + BigInt(epoch) * EPOCH_SECONDS;

    const provisionalCommittee = [4, 5, 6].map(EthAddress.fromNumber);
    const finalCommittee = [7, 8, 9].map(EthAddress.fromNumber);

    /** Rollup state as seen at one L1 block. */
    type L1State = { committee: EthAddress[] | undefined; seed: bigint; setUp: boolean; escapeHatchOpen?: boolean };
    type L1Block = { number: bigint; timestamp: bigint; hash: `0x${string}`; state: L1State };

    let blocks: Map<bigint, L1Block>;
    let latestNumber: bigint;
    let finalizedNumber: bigint;

    const hashOf = (number: bigint, fork = 0): `0x${string}` =>
      `0x${fork.toString(16).padStart(8, '0')}${number.toString(16).padStart(56, '0')}`;

    /** Mines an L1 block with the given rollup state and moves the local clock to its timestamp. */
    const mineL1Block = (timestamp: bigint, state: L1State, fork = 0) => {
      latestNumber += 1n;
      blocks.set(latestNumber, { number: latestNumber, timestamp, hash: hashOf(latestNumber, fork), state });
      jest.setSystemTime(Number(timestamp) * 1000);
    };

    /** Replaces the L1 block at `number` with a block on another fork, which becomes the new chain tip. */
    const reorgL1Block = (number: bigint, state: L1State) => {
      const { timestamp } = blockAt(number);
      latestNumber = number;
      blocks.set(number, { number, timestamp, hash: hashOf(number, 1), state });
    };

    const blockAt = (blockNumber: bigint | undefined) => {
      const block = blocks.get(blockNumber ?? latestNumber);
      if (!block) {
        throw new Error(`Unknown L1 block ${blockNumber}`);
      }
      return block;
    };

    const toViemBlock = ({ number, timestamp, hash }: L1Block) => makeL1Block({ number, timestamp, hash });

    const getL1Block = (args?: { blockTag?: string; blockNumber?: bigint }) =>
      Promise.resolve(toViemBlock(blockAt(args?.blockTag === 'finalized' ? finalizedNumber : args?.blockNumber)));

    beforeEach(() => {
      blocks = new Map();
      latestNumber = 99n;
      finalizedNumber = 0n;
      blocks.set(0n, {
        number: 0n,
        timestamp: l1GenesisTime,
        hash: hashOf(0n),
        state: { committee: undefined, seed: 0n, setUp: false },
      });

      client.getBlock.mockImplementation(getL1Block as typeof client.getBlock);
      rollupContract.getCommitteeAt.mockImplementation((_ts, opts) =>
        Promise.resolve(blockAt(opts?.blockNumber).state.committee),
      );
      rollupContract.getSampleSeedAt.mockImplementation((_ts, opts) =>
        Promise.resolve(Buffer32.fromBigInt(blockAt(opts?.blockNumber).state.seed)),
      );
      rollupContract.isEpochSetUp.mockImplementation((_epoch, opts) =>
        Promise.resolve(blockAt(opts?.blockNumber).state.setUp),
      );
      rollupContract.isEscapeHatchOpen.mockImplementation((_epoch, opts) =>
        Promise.resolve(blockAt(opts?.blockNumber).state.escapeHatchOpen ?? false),
      );
    });

    it('reads every field of an entry at the same L1 block', async () => {
      mineL1Block(startOfEpoch(5) + 60n, {
        committee: provisionalCommittee,
        seed: 1n,
        setUp: true,
        escapeHatchOpen: false,
      });
      const queriedBlock = blockAt(undefined);

      // A new L1 block lands right after the cache reads the latest one, with a different committee, seed and hatch.
      client.getBlock.mockImplementation((async (args?: { blockTag?: string; blockNumber?: bigint }) => {
        const block = await getL1Block(args);
        if (args?.blockTag === undefined && args?.blockNumber === undefined) {
          mineL1Block(queriedBlock.timestamp + 12n, {
            committee: finalCommittee,
            seed: 2n,
            setUp: true,
            escapeHatchOpen: true,
          });
        }
        return block;
      }) as typeof client.getBlock);

      const info = await epochCache.getCommittee(targetSlot);
      expect(info).toEqual({
        state: 'members',
        committee: provisionalCommittee,
        seed: 1n,
        epoch: targetEpoch,
        isEscapeHatchOpen: false,
      });
      expect(epochCache.getCachedLastRefreshL1Timestamp(targetEpoch)).toBe(queriedBlock.timestamp);
    });

    it('does not serve a committee whose seed can still change', async () => {
      // L1 is in the sampled epoch and nothing has checkpointed its randao yet.
      mineL1Block(startOfEpoch(3) + 60n, { committee: provisionalCommittee, seed: 1n, setUp: false });
      expect(await epochCache.getCommittee(targetSlot)).toMatchObject({ state: 'unstable' });

      // setupEpoch runs for the sampled epoch, which writes its randao and changes the seed.
      mineL1Block(startOfEpoch(3) + 72n, { committee: finalCommittee, seed: 2n, setUp: true });
      const info = await epochCache.getCommittee(targetSlot);
      expect(info).toMatchObject({ state: 'members', committee: finalCommittee, seed: 2n, epoch: targetEpoch });
    });

    it('does not serve the pre-setup committee when the seed check sees the next L1 block', async () => {
      mineL1Block(startOfEpoch(3) + 60n, { committee: provisionalCommittee, seed: 1n, setUp: false });

      // Anvil answers a read pinned at the latest block with the next block's state when that block is mined during the
      // read. The seed check then sees the setupEpoch of the next block, while the reads after it get the pinned block.
      rollupContract.isEpochSetUp.mockImplementationOnce(() => {
        mineL1Block(startOfEpoch(3) + 72n, { committee: finalCommittee, seed: 2n, setUp: true });
        return Promise.resolve(true);
      });

      const info = await epochCache.getCommittee(targetSlot);
      expect(info).toMatchObject({ state: 'members', committee: finalCommittee, seed: 2n, epoch: targetEpoch });
    });

    it('reports an unstable committee when the seed check sees a later L1 block twice in a row', async () => {
      mineL1Block(startOfEpoch(3) + 60n, { committee: provisionalCommittee, seed: 1n, setUp: false });
      const seesNextBlock = (state: { committee: EthAddress[]; seed: bigint; setUp: boolean }) => () => {
        mineL1Block(blockAt(undefined).timestamp + 12n, state);
        return Promise.resolve(true);
      };
      rollupContract.isEpochSetUp
        .mockImplementationOnce(seesNextBlock({ committee: provisionalCommittee, seed: 1n, setUp: false }))
        .mockImplementationOnce((_epoch, opts) => Promise.resolve(blockAt(opts?.blockNumber).state.setUp))
        .mockImplementationOnce(seesNextBlock({ committee: finalCommittee, seed: 2n, setUp: true }));

      expect(await epochCache.getCommittee(targetSlot)).toMatchObject({ state: 'unstable' });

      // One Ethereum slot later the cache reads L1 again and finds the fixed seed.
      mineL1Block(blockAt(undefined).timestamp + 12n, { committee: finalCommittee, seed: 2n, setUp: true });
      const info = await epochCache.getCommittee(targetSlot);
      expect(info).toMatchObject({ state: 'members', committee: finalCommittee, seed: 2n, epoch: targetEpoch });
    });

    it('serves the committee without reading storage once the latest L1 block is in the last L1 slot of the sampled epoch', async () => {
      // No later L1 block can land in the sampled epoch, so its randao can no longer be written.
      mineL1Block(startOfEpoch(4) - BigInt(SLOT_DURATION), { committee: finalCommittee, seed: 2n, setUp: false });

      const info = await epochCache.getCommittee(targetSlot);
      expect(membersOf(info)).toEqual(finalCommittee);
      expect(rollupContract.isEpochSetUp).not.toHaveBeenCalled();
    });

    it('does not serve the committee while one more L1 block can land in the sampled epoch', async () => {
      mineL1Block(startOfEpoch(4) - 2n * BigInt(SLOT_DURATION), {
        committee: provisionalCommittee,
        seed: 1n,
        setUp: false,
      });

      expect(await epochCache.getCommittee(targetSlot)).toMatchObject({ state: 'unstable' });
    });

    it('serves an empty committee while the seed can still change when the target committee size is zero', async () => {
      const anyoneCanPropose = new TestEpochCache(rollupContract, {
        ...epochCache.getL1Constants(),
        targetCommitteeSize: 0,
        lagInEpochsForValidatorSet: 2,
        lagInEpochsForRandao: 2,
      });
      mineL1Block(startOfEpoch(3) + 60n, { committee: [], seed: 1n, setUp: false });

      const info = await anyoneCanPropose.getCommittee(targetSlot);
      expect(info.state).toEqual('open');
    });

    it('re-checks an unstable epoch on L1 at most once per Ethereum slot', async () => {
      mineL1Block(startOfEpoch(3) + 60n, { committee: provisionalCommittee, seed: 1n, setUp: false });
      expect(await epochCache.getCommittee(targetSlot)).toMatchObject({ state: 'unstable' });
      const l1ReadsAfterFirstCheck = client.getBlock.mock.calls.length + rollupContract.isEpochSetUp.mock.calls.length;

      jest.setSystemTime(Date.now() + 6_000);
      expect(await epochCache.getCommittee(targetSlot)).toMatchObject({ state: 'unstable' });
      expect(client.getBlock.mock.calls.length + rollupContract.isEpochSetUp.mock.calls.length).toBe(
        l1ReadsAfterFirstCheck,
      );

      mineL1Block(startOfEpoch(3) + 72n, { committee: provisionalCommittee, seed: 1n, setUp: false });
      expect(await epochCache.getCommittee(targetSlot)).toMatchObject({ state: 'unstable' });
      expect(rollupContract.isEpochSetUp).toHaveBeenCalledTimes(2);
    });

    it('holds an unstable marker for an Ethereum slot even when the L1 tip lags the local clock', async () => {
      mineL1Block(startOfEpoch(3) + 60n, { committee: provisionalCommittee, seed: 1n, setUp: false });
      jest.setSystemTime(Date.now() + 20_000);
      expect(await epochCache.getCommittee(targetSlot)).toMatchObject({ state: 'unstable' });
      const storageReadsAfterFirstCheck = rollupContract.isEpochSetUp.mock.calls.length;

      jest.setSystemTime(Date.now() + 6_000);
      expect(await epochCache.getCommittee(targetSlot)).toMatchObject({ state: 'unstable' });
      expect(rollupContract.isEpochSetUp.mock.calls.length).toBe(storageReadsAfterFirstCheck);
    });

    it('does not serve committee data read after its L1 block was reorged out mid-fetch', async () => {
      mineL1Block(startOfEpoch(3) + 60n, { committee: finalCommittee, seed: 2n, setUp: true });
      const queriedBlock = latestNumber;

      // The block that ran setupEpoch is reorged out after the seed check, while the committee and seed are read.
      rollupContract.getCommitteeAt.mockImplementationOnce((_ts, opts) => {
        reorgL1Block(queriedBlock, { committee: provisionalCommittee, seed: 1n, setUp: false });
        return Promise.resolve(blockAt(opts?.blockNumber).state.committee);
      });

      await expect(epochCache.getCommittee(targetSlot)).rejects.toThrow(/reorged out/);
      expect(epochCache.getCachedLastRefreshL1Timestamp(targetEpoch)).toBeUndefined();
      expect(await epochCache.getCommittee(targetSlot)).toMatchObject({ state: 'unstable' });
    });

    it('retains the oldest slash target through the final voting epoch and lookahead', async () => {
      const epochsPerRound = 4;
      const oldestTarget = EpochNumber(epochsPerRound);
      const votingRoundStart = oldestTarget + (34 + 2) * epochsPerRound;
      const nextEpoch = votingRoundStart + epochsPerRound;
      mineL1Block(startOfEpoch(nextEpoch), { committee: finalCommittee, seed: 2n, setUp: true });
      finalizedNumber = latestNumber;

      for (let epoch = Number(oldestTarget); epoch <= nextEpoch; epoch++) {
        await epochCache.getCommitteeForEpoch(EpochNumber(epoch));
      }

      expect(epochCache.getFinalizedCommittee(oldestTarget)).toEqual(finalCommittee);
    });

    it('marks an entry finalized once the L1 block it was read at is finalized', async () => {
      const state: L1State = { committee: finalCommittee, seed: 2n, setUp: true };
      mineL1Block(startOfEpoch(4) + 48n, state);
      const blockBeforeQuery = latestNumber;
      mineL1Block(startOfEpoch(4) + 60n, state);
      finalizedNumber = blockBeforeQuery;

      await epochCache.getCommittee(targetSlot);
      expect(epochCache.isFinalized(targetEpoch)).toBe(false);
      expect(epochCache.getFinalizedCommittee(targetEpoch)).toBeUndefined();

      mineL1Block(startOfEpoch(4) + 72n, state);
      finalizedNumber = blockBeforeQuery + 1n;
      await epochCache.getCommittee(targetSlot);
      expect(epochCache.isFinalized(targetEpoch)).toBe(true);
      expect(epochCache.getFinalizedCommittee(targetEpoch)).toEqual(finalCommittee);
    });

    it('stores an unstable marker in place of a committee whose L1 block was reorged out', async () => {
      mineL1Block(startOfEpoch(3) + 60n, { committee: finalCommittee, seed: 2n, setUp: true });
      expect(membersOf(await epochCache.getCommittee(targetSlot))).toEqual(finalCommittee);

      // The block that ran setupEpoch is reorged out, and the new chain has not run it.
      reorgL1Block(latestNumber, { committee: provisionalCommittee, seed: 1n, setUp: false });
      mineL1Block(startOfEpoch(3) + 72n, { committee: provisionalCommittee, seed: 1n, setUp: false }, 1);

      expect(await epochCache.getCommittee(targetSlot)).toMatchObject({ state: 'unstable' });
      expect(epochCache.isFinalized(targetEpoch)).toBeUndefined();
    });

    it('drops a reorged-out entry when its re-fetch fails', async () => {
      mineL1Block(startOfEpoch(4) + 60n, { committee: finalCommittee, seed: 2n, setUp: true });
      await epochCache.getCommittee(targetSlot);

      reorgL1Block(latestNumber, { committee: finalCommittee, seed: 2n, setUp: true });
      mineL1Block(startOfEpoch(4) + 72n, { committee: finalCommittee, seed: 2n, setUp: true }, 1);
      rollupContract.getCommitteeAt.mockRejectedValueOnce(new Error('L1 RPC unavailable'));

      await expect(epochCache.getCommittee(targetSlot)).rejects.toThrow('L1 RPC unavailable');
      expect(epochCache.getCachedLastRefreshL1Timestamp(targetEpoch)).toBeUndefined();
    });

    it('treats an EpochNotStable revert from the committee read as an unstable seed', async () => {
      mineL1Block(startOfEpoch(4), { committee: finalCommittee, seed: 2n, setUp: true });
      const data = encodeErrorResult({
        abi: [
          {
            type: 'error',
            name: 'ValidatorSelection__EpochNotStable',
            inputs: [
              { name: 'queriedEpoch', type: 'uint256' },
              { name: 'currentTimestamp', type: 'uint32' },
            ],
          },
        ],
        errorName: 'ValidatorSelection__EpochNotStable',
        args: [BigInt(targetEpoch), Number(startOfEpoch(4))],
      });
      rollupContract.getCommitteeAt.mockRejectedValueOnce(
        new RpcRequestError({
          body: { method: 'eth_call', params: [] },
          error: { code: 3, data, message: 'execution reverted' },
          url: 'http://localhost:8545',
        }),
      );

      expect(await epochCache.getCommittee(targetSlot)).toMatchObject({ state: 'unstable' });
    });

    it('keeps a cached entry when the lightweight refresh fails', async () => {
      mineL1Block(startOfEpoch(4) + 60n, { committee: finalCommittee, seed: 2n, setUp: true });
      await epochCache.getCommittee(targetSlot);
      const lastRefresh = epochCache.getCachedLastRefreshL1Timestamp(targetEpoch);

      jest.setSystemTime(Date.now() + 12_000);
      client.getBlock.mockRejectedValueOnce(new Error('L1 RPC unavailable'));

      await expect(epochCache.getCommittee(targetSlot)).rejects.toThrow('L1 RPC unavailable');
      expect(epochCache.getCachedLastRefreshL1Timestamp(targetEpoch)).toBe(lastRefresh);
    });
  });

  describe('committee lookups', () => {
    const slot = SlotNumber(EPOCH_DURATION);
    const epoch = EpochNumber(1);

    it('reports a committee with members', async () => {
      rollupContract.getCommitteeAt.mockResolvedValue(testCommittee);

      expect(await epochCache.getCommittee(slot)).toEqual({
        state: 'members',
        committee: testCommittee,
        seed: 0n,
        epoch,
        isEscapeHatchOpen: false,
      });
      expect(testCommittee).toContainEqual(proposerOf(await epochCache.lookupProposer(slot)));
      expect(await epochCache.lookupMembership(slot, testCommittee[0])).toEqual({
        state: 'members',
        inCommittee: true,
      });
      expect(await epochCache.lookupMembership(slot, extraTestValidator)).toEqual({
        state: 'members',
        inCommittee: false,
      });
      expect(await epochCache.filterInCommittee(slot, [testCommittee[1], extraTestValidator])).toEqual({
        state: 'members',
        inCommittee: [testCommittee[1]],
      });
      expect(await epochCache.lookupEscapeHatchAtSlot(slot)).toEqual({ state: 'members', isEscapeHatchOpen: false });
    });

    it.each([
      ['open', []],
      ['none', undefined],
    ] as const)('reports a committee without members as %s', async (state, committee) => {
      rollupContract.getCommitteeAt.mockResolvedValue(committee === undefined ? undefined : [...committee]);
      rollupContract.isEscapeHatchOpen.mockResolvedValue(true);

      expect(await epochCache.getCommittee(slot)).toEqual({ state, seed: 0n, epoch, isEscapeHatchOpen: true });
      expect(await epochCache.lookupProposer(slot)).toEqual({ state });
      expect(await epochCache.lookupMembership(slot, testCommittee[0])).toEqual({ state });
      expect(await epochCache.filterInCommittee(slot, testCommittee)).toEqual({ state });
      expect(await epochCache.lookupEscapeHatchAtSlot(slot)).toEqual({ state, isEscapeHatchOpen: true });
    });

    it('reports every lookup as unstable while the seed is not fixed', async () => {
      epochCache.seedUnstable(epoch, 42n);
      const unstable = { state: 'unstable', epoch, l1BlockNumber: 42n };

      expect(await epochCache.getCommittee(slot)).toEqual(unstable);
      expect(await epochCache.lookupProposer(slot)).toEqual(unstable);
      expect(await epochCache.lookupMembership(slot, testCommittee[0])).toEqual(unstable);
      expect(await epochCache.filterInCommittee(slot, testCommittee)).toEqual(unstable);
      expect(await epochCache.lookupEscapeHatchAtSlot(slot)).toEqual(unstable);
      expect(rollupContract.getCommitteeAt).not.toHaveBeenCalled();
    });
  });

  describe('proposer pipelining', () => {
    it('getTargetSlot() returns slotNow + 1', () => {
      const initialTime = Number(l1GenesisTime) * 1000;
      jest.setSystemTime(initialTime);

      const slotNow = epochCache.getSlotNow();
      expect(epochCache.getTargetSlot()).toEqual(SlotNumber(slotNow + PROPOSER_PIPELINING_SLOT_OFFSET));
    });

    it('getTargetEpoch() returns epoch for slotNow + 1', () => {
      // Set time to mid-epoch 0
      const midEpochSlot = 5;
      const initialTime = (Number(l1GenesisTime) + midEpochSlot * SLOT_DURATION) * 1000;
      jest.setSystemTime(initialTime);

      // Target slot is midEpochSlot + 1, still within epoch 0
      expect(epochCache.getTargetEpoch()).toEqual(EpochNumber(0));
    });

    it('getTargetEpochAndSlotInNextL1Slot() returns nextL1Slot + 1', () => {
      const initialTime = Number(l1GenesisTime) * 1000;
      jest.setSystemTime(initialTime);

      const baseResult = epochCache.getEpochAndSlotInNextL1Slot();
      const targetResult = epochCache.getTargetEpochAndSlotInNextL1Slot();

      expect(targetResult.slot).toEqual(SlotNumber(baseResult.slot + PROPOSER_PIPELINING_SLOT_OFFSET));
    });

    it('getTargetEpochAndSlotInNextL1Slot() handles epoch boundary', () => {
      // Set time to last slot of epoch 0 (slot EPOCH_DURATION - 1)
      const lastSlot = EPOCH_DURATION - 1;
      const initialTime = (Number(l1GenesisTime) + lastSlot * SLOT_DURATION) * 1000;
      jest.setSystemTime(initialTime);

      const targetResult = epochCache.getTargetEpochAndSlotInNextL1Slot();

      // The target slot should be at least EPOCH_DURATION (first slot of epoch 1)
      expect(targetResult.slot).toBeGreaterThanOrEqual(EPOCH_DURATION);
      expect(targetResult.epoch).toEqual(EpochNumber(1));
    });

    it('getTargetAndNextSlot() applies pipeline offset', () => {
      const initialTime = Number(l1GenesisTime) * 1000;
      jest.setSystemTime(initialTime);

      const slotNow = epochCache.getSlotNow();
      const { targetSlot, nextSlot } = epochCache.getTargetAndNextSlot();

      expect(targetSlot).toEqual(SlotNumber(slotNow + PROPOSER_PIPELINING_SLOT_OFFSET));
      expect(nextSlot).toEqual(epochCache.getTargetEpochAndSlotInNextL1Slot().slot);
    });
  });
});
