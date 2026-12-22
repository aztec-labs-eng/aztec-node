# Epoch Cache

Caches validator committee information per epoch to reduce L1 RPC traffic. Provides
the current committee, proposer selection, and escape hatch status for any given slot
or epoch, used by the sequencer, validator client, and other node components that need
to know who can propose or attest in a given slot.

## Committee Computation

Each epoch has a **committee**: a subset of all registered validators selected to
participate in consensus for that epoch. The committee is determined by three inputs:

1. **The validator set** -- the full list of registered attesters, snapshotted at a
   past point in time.
2. **A RANDAO seed** -- pseudo-random value derived from Ethereum's `block.prevrandao`,
   also sampled from the past.
3. **A sampling algorithm** -- a Fisher-Yates-style shuffle that picks
   `targetCommitteeSize` indices from the validator set without replacement.

Once computed, the committee is fixed for the entire epoch. The L1 rollup contract
stores a keccak256 commitment of the committee addresses to prevent substitution.

### Sampling Algorithm

The sampling draws `targetCommitteeSize` indices from a pool of `validatorSetSize`
using a sample-without-replacement approach:

```
for i in 0..committeeSize:
    sampledIndex = keccak256(seed, i) % (poolSize - i)
    committee[i] = pool[sampledIndex]
    swap pool[sampledIndex] with pool[last]
    shrink pool by 1
```

Each iteration hashes the seed with the iteration index to pick a random position,
then swaps the picked element to the end and shrinks the pool, ensuring no validator
is selected twice.

## LAG Values

Two lag parameters prevent manipulation of committee composition:

### `lagInEpochsForValidatorSet`

When computing the committee for epoch N, the validator set is read from a snapshot
taken `lagInEpochsForValidatorSet` epochs in the past. The sampling timestamp is:

```
validatorSetTimestamp = epochStart(N) - (lagInEpochsForValidatorSet * epochDuration * slotDuration)
```

This prevents an attacker from registering new validators just before an epoch to
influence who gets selected. The validator set is locked well in advance.

### `lagInEpochsForRandao`

The RANDAO seed used for committee selection is sampled from
`lagInEpochsForRandao` epochs in the past:

```
randaoTimestamp = epochStart(N) - (lagInEpochsForRandao * epochDuration * slotDuration)
```

This prevents L1 validators from previewing the randomness and coordinating to
become proposers.

### Why Two Separate Lags?

The constraint `lagInEpochsForValidatorSet >= lagInEpochsForRandao` is enforced.
If both lags were equal, an attacker who learns the RANDAO seed could still
register validators in time to be included in the sampled set. By freezing the
validator set further back than the RANDAO seed, the attacker knows the randomness
but can no longer change the input population it selects from.

## RANDAO Seed

The RANDAO seed provides per-epoch randomness for committee selection and proposer
assignment. It works as follows:

1. **Checkpointing**: Each epoch, `block.prevrandao` (Ethereum's beacon chain
   randomness) is stored in a checkpointed mapping keyed by epoch timestamp.
   Multiple calls in the same epoch are idempotent.

2. **Seed derivation**: The actual seed used for sampling is:
   ```
   seed = keccak256(abi.encode(epochNumber, storedRandao))
   ```
   where `storedRandao` is the value checkpointed at or before the RANDAO sampling
   timestamp (determined by `lagInEpochsForRandao`). Mixing in the epoch number
   ensures distinct seeds even if the same RANDAO value is reused.

3. **Bootstrap**: The first two epochs use a bootstrapped RANDAO value stored at
   initialization, since there is no prior history to sample from.

## Proposer Selection

Within a committee, a single **proposer** is designated for each slot. The proposer
is responsible for assembling transactions into a block and publishing it.

The proposer index within the committee is:

```
proposerIndex = keccak256(abi.encode(epoch, slot, seed)) % committeeSize
```

This is deterministic: anyone with the epoch number, slot number, and seed can
independently compute who the proposer is. Each slot gets a different proposer
because the slot number is mixed into the hash.

### Proposer Pipelining

The proposer always builds for the *next* slot rather than the current one
(`PROPOSER_PIPELINING_SLOT_OFFSET = 1`). This gives the proposer a full slot of
lead time to assemble and propagate the block. The "target slot" methods on the
epoch cache apply this offset automatically.

### Committee Lookups

Every committee getter returns a lookup with a `state` that callers match on:

- `members`: the epoch has a non-empty committee, and the lookup carries it (or the
  proposer, or the membership asked for).
- `open`: `targetCommitteeSize` is 0, so anyone can propose and nobody attests.
- `none`: the committee should exist but doesn't, because too few validators are
  registered.
- `unstable`: the epoch's sample seed can still change on L1, so the committee is not
  known yet. Never treat it as `open` or `none`: p2p, for one, accepts any signer in
  `open` and penalizes the peer in `none`, but must ignore without a penalty here.

Callers that cannot act without a known committee and rely on a thrown error to retry
use `requireStableCommittee`, which throws `CommitteeNotStableError` for `unstable`.

## Escape Hatch

The escape hatch is a censorship-resistance mechanism. It opens periodically
(every `FREQUENCY` epochs, for `ACTIVE_DURATION` epochs) and allows a single
designated proposer to submit blocks without committee attestations.

### Candidate System

The escape hatch has its own candidate pool, separate from the main validator set:

- Candidates join by posting a bond (`BOND_SIZE`).
- A designated proposer is selected per hatch window using a similar
  RANDAO-based random selection from the candidate set.
- If the designated proposer fails to propose and prove during their window,
  they are penalized (`FAILED_HATCH_PUNISHMENT`).
- Candidates exit through a two-step process (`initiateExit` then
  `leaveCandidateSet`) with a withdrawal tax.

### Integration with Epoch Cache

The epoch cache queries `isHatchOpen(epoch)` on the escape hatch contract and
caches the result alongside the committee info for each epoch. This flag is
exposed via `lookupEscapeHatch(epoch)` and `lookupEscapeHatchAtSlot(slot)`,
used by the sequencer to decide whether to require committee attestations.

## TTL-based Caching with Finalization Tracking

Each cache entry stores L1 provenance metadata alongside the committee data:
the L1 block number, hash, and timestamp at query time, plus a **finalized** flag.

### Finalization Check

The cache marks a non-empty committee as finalized once the L1 block it
was read at has finalized. A fixed sample seed alone does not establish
finality.

### Cache Behaviour

- **Finalized entries** remain available without further L1 reads until eviction.
- **Non-finalized entries** stay fresh for one Ethereum slot (typically 12
  seconds). The next lookup checks the original block hash and L1 finality.
  If a reorg changed that hash, the cache fetches the committee again.
- **Unstable epochs** return an `unstable` result. Callers that require a
  stable committee use `requireStableCommittee`, which throws `CommitteeNotStableError`. Epoch E's seed comes from
  the randao that L1 checkpoints in epoch S = E - `lagInEpochsForRandao`, and the
  v6 rollup views return a provisional seed until that randao is written. The
  cache serves E's committee only once `setupEpoch` has stored S's commitment, or
  once the latest L1 block is in S's last L1 slot. A marker per epoch limits the
  re-checks to one per Ethereum slot. The seed check runs again after the
  committee reads: an RPC that answers a read pinned at the latest block with the
  next block's state (anvil does this while mining) could otherwise pair a
  "fixed" check with the superseded seed. On a mismatch the cache retries once at
  the new latest block before falling back to the marker.

This approach preserves **safety** (stale data from L1 reorgs gets refreshed
within one Ethereum slot) while maintaining **liveness** (the cache serves any
committee whose seed L1 can no longer change, even if L1 finalization stalls).

The last-L1-slot rule assumes consecutive L1 blocks are at least one Ethereum
slot apart, so no later block can land in S. Ethereum guarantees this; anvil does
not. `EthCheatCodes.mine(n)` spaces blocks one second apart, and a `warp` without
`resetBlockInterval` lets the next interval block land less than a slot later. A
randao written by such a block after the cache has served E's committee is never
seen, because the refresh only rechecks the block hash the entry was read at.
Tests that run validators should only mine or warp before the nodes start, or
warp with `resetBlockInterval`.

### Concurrency

The cache map stores both resolved entries and in-flight promises. When a fetch
starts, the promise is placed directly in the cache. Concurrent callers for the
same epoch detect the promise and await it, ensuring only one L1 query per epoch
at a time. On failure, the promise is replaced with the previous stale entry (if
any) so the next caller retries cleanly.

## Caching Strategy

The epoch cache stores committee info (committee members, seed, escape hatch
status) per epoch in a map with a configurable size (default 160 epochs). The cache
evicts the oldest epochs first. Empty results stay eligible for refresh after
one Ethereum slot.

On mainnet the oldest live slashing round is 34 rounds back and targets
committees from two rounds earlier. At four epochs per round, the cache
needs 144 epochs of history plus room for the current round and lookahead.

`getFinalizedCommittee(epoch)` returns an epoch's committee, in L1 order, only if
the cache holds it as finalized with members. It never reads L1, so it returns
`undefined` for epochs that are not cached, still being fetched, unstable, not
finalized, or without members, and callers read those from L1 themselves.

The cache also maintains a separate set of all registered validators, refreshed
on a configurable interval (`validatorRefreshIntervalSeconds`, default 60s),
used to check validator registration status independently of committee membership.

## Configuration

| Parameter | Default | Purpose |
|-----------|---------|---------|
| `cacheSize` | 160 | Max number of epoch committee entries to keep |
| `validatorRefreshIntervalSeconds` | 60 | How often to refresh the full validator list |
| `lagInEpochsForValidatorSet` | (from L1) | How far back to snapshot the validator set |
| `lagInEpochsForRandao` | (from L1) | How far back to sample the RANDAO seed |
| `targetCommitteeSize` | (from L1) | Number of validators to select per epoch |
