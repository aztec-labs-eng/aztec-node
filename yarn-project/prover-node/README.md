# Prover Node

The prover node works on generating epoch proofs for checkpoints that have been sequenced (submitted to L1). The proofs get submitted to the L1 rollup contract. The prover node needs an Aztec validator/full-node to access the canonical chain view. The prover node starts proving work on a checkpoint immediately when it lands on L1, it doesn't wait for the epoch to close. This is called **optimistic proving**.

To earn latency tips with a prover, start with the [guide for operators of relayers](../relayer/docs/operator-guide.md).

This document describes the internal architecture. Paths are relative to `yarn-project/prover-node/src`.

## Contents

1. [Background](#background)
2. [Components](#components)
3. [Proving one epoch](#proving-one-epoch)
4. [States](#states)
5. [When things do not go to plan](#when-things-do-not-go-to-plan)
6. [The `startProof` and `getJobs` API](#the-startproof-and-getjobs-api)
7. [Discretionary proofs](#discretionary-proofs)
8. [The limit of partial proofs](#the-limit-of-partial-proofs)
9. [Private attempts](#private-attempts)
10. [Proving blocks before their checkpoint lands](#proving-blocks-before-their-checkpoint-lands)
11. [Configuration](#configuration)
12. [Logs, metrics and failure uploads](#logs-metrics-and-failure-uploads)
13. [Design decisions](#design-decisions)
14. [Known limitations](#known-limitations)

## Background

A **checkpoint** is the set of blocks built in one L2 slot, posted to L1 together. An **epoch** is a fixed number of
consecutive slots. The **proven tip** is the highest block L1 has accepted a proof for.

L1 accepts a proof of an epoch until the **proof-submission window** closes, at the start of epoch
`E + proofSubmissionEpochs + 1`. After that the epoch is **expired**.

An epoch proof covers the first `k` checkpoints of an epoch.

- A **full proof** covers every checkpoint of an epoch that has ended. L1 records it per prover and rewards every
  prover that submits one inside the window.
- A **partial proof** covers a prefix of an epoch that may still be open. It moves the proven tip. L1 does not count
  it as that prover's full proof.

L1 decides which of the two a proof is when the proof is submitted, from the epoch and the checkpoints it covers.

Because of partial proofs, the proven tip can pass an epoch for which this prover holds no full proof. This document
calls that a **covered epoch**. The prover node still proves it in full while the window is open.

Proving has two levels:

- **Block-level proofs**, one set per checkpoint: transaction proofs, a block root per block, block merges, and one
  inbox parity proof. They need the checkpoint's transactions and a world-state fork per block.
- **The top tree**, one per epoch proof: a checkpoint root per checkpoint, merged up to the epoch root.

Proving jobs run on agents that take them from the **proving broker**. The broker identifies a job by its epoch, its
type and a hash of its inputs, so a job requested twice is proved once.

## Components

| Component | File | What it owns |
| --- | --- | --- |
| `ProverNode` | `prover-node.ts` | Builds the others, starts and stops them in order, serves the RPC API |
| `CheckpointFollower` | `checkpoint-follower.ts` | The block stream and the cursor of processed checkpoints |
| `CheckpointStore` | `checkpoint-store.ts` | One `CheckpointProver` per checkpoint the node may still prove |
| `CheckpointProver` | `job/checkpoint-prover.ts` | Block-level proving of one checkpoint |
| `SessionManager` | `session-manager.ts` | Every `EpochSession`, and the decision to create, keep or replace one |
| `EpochSession` | `job/epoch-session.ts` | One attempt to prove and publish a range of slots |
| `TopTreeJob` | `job/top-tree-job.ts` | One top-tree proving run |
| `ProofPublishingService` | `proof-publishing-service.ts` | The queue of finished proofs waiting to go to L1 |
| `ProverNodePublisher` | `prover-node-publisher.ts` | One L1 submission |
| `JobListeners` | `job-listeners.ts` | Calls to the code in the same process that follows the sessions |
| `EpochProofStatus` | `epoch-proof-status.ts` | Reads of what L1 has proven |
| `EpochExpirySweep` | `epoch-expiry-sweep.ts` | Removal of expired epochs |
| `FailureUploader` | `failure-uploader.ts` | Uploads of failed proving data |
| `EarlyBlockProver` | `early-block-prover.ts` | Optional proving of blocks before their checkpoint lands |

Who calls whom:

```
archiver ──events──▶ CheckpointFollower ──▶ CheckpointStore ──▶ CheckpointProver ──jobs──▶ broker
                          │                      ▲                    │
                          │ callbacks            │ reads              │ block-level proofs
                          ▼                      │                    ▼
                     SessionManager ──────▶ EpochSession ──▶ TopTreeJob ──jobs──▶ broker
                                                 │
                                                 ▼ epoch proof
                                       ProofPublishingService ──▶ ProverNodePublisher ──▶ L1
```

These run concurrently, and each is serialised on its own:

- The block stream delivers one event at a time to `CheckpointFollower`.
- `SessionManager` runs every reconcile on one queue.
- `ProofPublishingService` runs every drain on another queue, so at most one L1 submission of a mandatory proof is in
  flight. A [discretionary](#discretionary-proofs) one can be in flight next to it.
- `EpochExpirySweep` and the session manager's tick each run on a timer that never overlaps itself.
- `EarlyBlockProver`, when enabled, handles chain events on its own queue and proves the blocks of each slot in
  order.

## Proving one epoch

1. The archiver reports a new checkpointed tip. `CheckpointFollower` receives a `chain-checkpointed` event.
2. The follower walks from its cursor to the tip. For each checkpoint it collects what proving needs (the previous
   block header, the checkpoint's L1-to-L2 messages, the previous archive sibling path) and registers the
   checkpoint with `CheckpointStore`.
3. The store creates a `CheckpointProver`, which starts at once. It fetches the checkpoint's transactions,
   re-executes them block by block, and enqueues the block-level proving jobs.
4. The follower tells `SessionManager` that the epoch has a new checkpoint. The manager runs a reconcile. The epoch
   has not ended, so no session is created.
5. Steps 1 to 4 repeat for each checkpoint. Block-level proving runs while the epoch is still open.
6. The epoch ends. The manager tries an epoch when one of its own checkpoints is registered and on every tick, so
   an epoch whose last slots are empty is picked up by the tick. Once the epoch is complete and the store holds
   every checkpoint the archiver reports for it, the manager creates a full `EpochSession` over those provers.
7. The session runs a `TopTreeJob`, which proves each checkpoint root as that checkpoint's block-level proofs
   arrive, and then the merges and the epoch root.
8. The session hands the epoch proof to `ProofPublishingService`.
9. The service waits until the block before the proof's first block is proven, then submits the proof through a
   `ProverNodePublisher`.
10. L1 accepts the proof and the session ends `completed`. The archiver reports the new proven tip, and the next
    tick moves on to the next epoch.
11. When the epoch expires, `EpochExpirySweep` removes its provers from the store.

A session holds a fixed list of provers, taken from the store when the session is created. It never changes the
list. When the store's content for the session's slots changes, the manager replaces the session.

## States

### `CheckpointProver`

A prover has three flags.

| Flag | Set when | Meaning |
| --- | --- | --- |
| `completed` | Every block is re-executed and its jobs are enqueued | Proofs may still be pending |
| `failed` | Block-level proving failed for any reason other than a cancel | The prover will never have its proofs |
| `cancelled` | The store removed the prover (prune, expiry, shutdown) | The prover is torn down |

A prover can be `completed` and later `failed` or `cancelled`. A cancelled prover is never marked failed afterwards.

### `EpochSession`

| State | Meaning |
| --- | --- |
| `initialized` | Created, top-tree job not started |
| `awaiting-checkpoints` | The top-tree job is preparing its inputs |
| `awaiting-root` | The top tree is proving. Block-level proofs of some checkpoints may still be pending |
| `publishing-proof` | The proof is with the publishing service |
| `completed` | The proof was published, or L1 already held it |
| `superseded` | Another proof of the same epoch was chosen instead |
| `cancelled` | The manager cancelled the session |
| `timed-out` | The proof-submission window closed first |
| `stopped` | The attempt failed while one of its provers was failed or cancelled |
| `failed` | The attempt failed while every prover was healthy |

The last six are final. `stopped` and `failed` differ in cause. A prover fails the same way for a proving fault and
for a prune that removed its base block, so a `stopped` session says nothing about the epoch. A `failed` session
means the top tree or the L1 submission failed on its own.

### Publishing a proof

A proof handed to the publishing service ends with one of these outcomes.

| Outcome | Meaning | Session state |
| --- | --- | --- |
| `published` | L1 accepted the proof | `completed` |
| `already-submitted` | L1 already held this prover's proof of this length. For a full proof only a full-proof registration counts; a non-full one is replaced | `completed` |
| `superseded` | A longer proof of the epoch was chosen, or the proven tip passed a partial proof | `superseded` |
| `withdrawn` | The session was cancelled while the proof was queued, or a discretionary proof was given up | `cancelled` |
| `expired` | The window closed while the proof was queued | `timed-out` |
| `failed` | A pre-check failed, the transaction reverted, or it was not mined in time | `failed` or `stopped` |

Among the proofs of one epoch whose predecessor block is proven, the service publishes the one that ends at the
highest block. A full proof is published even when the proven tip is already past it, because L1 rewards it. A
partial proof in that position is `superseded`.

### Recording proofs in a relay vault

A relay vault pays a tip for proving a request early, if it learns of the proof in time. The rollup does not tell it, so
the proof transaction goes to the `RelayProofForwarder` of the vault, which passes the proof on to the rollup, and then
records it in the vault. The node does not need the relayer role for this. The first of these that applies says where
proofs go:

| Setting | Proofs go to |
| --- | --- |
| `PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS` | That contract, without any check before it. They are not recorded. It can be the rollup |
| `PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS` | That forwarder, once it passes the checks below |
| `RELAYER_VAULT_ADDRESS` | The forwarder that this release deploys for that vault, once it passes the checks below |
| None, but the node has a relayer | The same, for the [default vault](../relayer/README.md#which-vault) that its relayer uses |
| None | The rollup |

The address of the forwarder only depends on its bytecode and on the vault, so the node computes it as
`aztec relay-contracts deploy-forwarder` does. The README of `l1-contracts` says how to deploy one.

The proof comes first, so nothing about recording can stop it:

- When it starts and before each proof, the node checks that the contract exists and submits proofs, that its rollup is
  the one of the node, and that its vault is that of the node. If a check fails, it logs why. It also checks
  every minute, so that the scheduler of partial proofs knows whether they would be recorded. Until the forwarder
  passes, proofs go straight to the rollup, so one that is deployed later is used without a restart. If
  `RELAYER_VAULT_ADDRESS` is not set and the node has no relayer, it only logs which vault the forwarder is for, so
  compare it with the one that you expect.
- The node estimates the transaction through the forwarder before it sends anything. If that fails, it logs an error
  and sends the proof to the rollup. It never does so while the first transaction can be mined, since both could land.
- The gas limit is higher by about 455,000 with the default `L1_GAS_LIMIT_BUFFER_PERCENTAGE`, since the forwarder sets gas
  aside for the vault. The account needs ETH for it, although most of it is not spent. The node chooses the account as it
  does without a forwarder, and sends the proof to the rollup if that account does not have 25% more than the cost. That
  is with the higher fees of a replacement, if the account has a private transaction to replace.
- After a transaction that ran out of gas, the node chooses again, since that one is mined.
- If the vault does not record a proof that the rollup accepted, the node logs a warning, and sends nothing else: neither
  the proof again nor a transaction to record it. The tips of that proof may be lost.
- With the relayer role in the same node, the node saves which checkpoints a proof has before it sends the proof, so that
  the relayer keeps their tips. If that fails or takes more than 5 seconds, it logs an error and sends the proof anyway,
  unless it is a [discretionary](#discretionary-proofs) one. It saves them again each time that it prepares the transaction.
  So if the store hangs, a proof that has a [private attempt](#private-attempts) and misses is about 10 seconds late, and
  more if the node has to prepare it again.

A proof is only published if the receipt has the `L2ProofVerified` event of the rollup for it, wherever it was sent. A
transaction can succeed without that, for example if an L1 reorg takes back the forwarder right after the check, or if
`PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS` is wrong. The node then logs an error, and sends a mandatory proof straight
to the rollup, unless somebody registered it meanwhile. A discretionary proof fails.

[Discretionary proofs](#discretionary-proofs) are only sent through a forwarder, which has to have the
`submitEpochRootProofGuarded` function. The transaction fails if the proof does not move the proven tip by the checkpoints
that pay for it. So there are none with `PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS`.
All other proofs are sent in any case.

The errors of the rollup are the same through the forwarder, and so are the rewards, which belong to the prover ID in
the proof.

If both `PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS` and `PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS` are set, the node
warns about it when it starts.
`SEQ_PUBLISHER_FORWARDER_ADDRESS` is not related: it wraps the transactions of a sequencer in tests.

## When things do not go to plan

### A checkpoint is pruned

The follower receives `chain-pruned` with the highest surviving block.

- The store cancels and removes every prover whose last block is above that block.
- The follower moves its cursor back to one below the checkpoint that holds that block, so a replacement checkpoint
  with the same number is registered again.
- The manager cancels every session that used a removed prover. If what is left is not empty and holds no failed
  prover, it starts a session over it at once, with the same slot range. The checks for opening a new full session
  do not apply to this replacement.

When the replacement checkpoint arrives it gets a new prover, even if its content is identical. The session is
replaced once more, now including the new prover.

What happens to the proving jobs:

- Block-level jobs of a removed prover are left with the broker, finished or not, unless `PROVER_CANCEL_JOBS_ON_STOP`
  is set. A new prover for identical content requests the same jobs and gets them.
- The top-tree jobs of a cancelled session are aborted. The replacement session requests them again where its
  checkpoints are the same, and the broker starts them again.

If the archiver has no data for the surviving block, the prune throws before changing anything, and the block stream
delivers it again.

### Registering a checkpoint fails

Registration throws when any of its steps fails:

- The checkpoint or its predecessor is missing from the archiver.
- The message source returns messages that do not match the checkpoint's inbox rolling hash.
- World state cannot sync to the checkpoint.
- The store already holds a different checkpoint for the same slot. A prune has to remove that one first.

The follower leaves its cursor before that checkpoint and does not acknowledge the event. The block stream delivers
the event again on its next poll, and the follower retries from the same checkpoint.

### A checkpoint prover fails

The prover is marked failed and its checkpoint data is uploaded (see [failure uploads](#failure-uploads)).

- A session waiting on it ends `stopped` and is removed.
- No session is created over a failed prover. The epoch is tried again only after a prune and re-registration
  replace the prover.

### The top tree or the L1 submission fails

The session ends `failed`.

- The manager keeps a `failed` full session, so the same checkpoints are not proven again to the same failure, and
  uploads the session's data once. A change to the epoch's checkpoints replaces it.
- A `failed` partial session is dropped on the next reconcile and nothing is uploaded. `startProof` can request it
  again.

### A proof lands before the epoch ends

A partial proof, from this node or another prover, moves the proven tip over an epoch that this prover holds no full
proof of. The manager still opens a full session for such an epoch, with three differences:

- Only the tick opens it. A checkpoint or prune event does not.
- Before opening, the manager reads from L1 whether this prover's full proof of the epoch is registered. It skips
  the epoch if it is, or if L1 cannot be read. Those two answers are reused for one L2 slot. "Not registered" is
  read again each time, since it leads to a session.
- The next unproven epoch goes first. While that epoch is complete and has no session, covered epochs leave
  capacity for one session free for it.

### The node restarts

`CheckpointFollower` places its cursor before it starts the block stream.

- It finds the last epoch that is fully proven. If that epoch is still inside its proof-submission window, it goes
  back to the last epoch whose window has closed, because this prover may hold no full proof of the epochs in
  between.
- The cursor is the last checkpoint at or before that epoch's last slot.
- `EpochExpirySweep` starts from the same epoch.

The catch-up then registers every later checkpoint, with these exceptions for a whole epoch:

- The epoch is expired.
- The epoch is fully proven and the node has full-epoch proving disabled.
- The epoch is fully proven and L1 already holds this prover's full proof of it.
- The epoch is fully proven and world state has pruned a snapshot that one of its unregistered checkpoints needs.

If the cursor is more than `(proofSubmissionEpochs + 1) * epochDuration` checkpoints behind the tip, the older ones
are skipped without being fetched.

### The proof-submission window closes

- A session's own timer cancels it, and it ends `timed-out`.
- A queued proof resolves `expired`.
- A submission already sent to L1 is not withdrawn. The publisher stops retrying it at the same moment. If the
  transaction is mined after all, L1 holds the proof while the session reports `timed-out`.
- The node opens no new full session for the epoch. `startProof` can still open a partial session until the sweep
  removes the epoch's provers; its timer cancels it at once.
- `EpochExpirySweep` removes the epoch's provers and releases its chonk-verifier cache entries. The sweep runs on a
  timer, so it also runs while no chain events arrive.

### Too many sessions

`PROVER_NODE_MAX_PENDING_JOBS` limits how many sessions run at once. Finished sessions do not count. At the limit,
the manager does not open a full session and tries again on a later reconcile, and `startProof` throws. A session
that replaces another one after a prune is not held back by the limit.

### Shutdown

`ProverNode.stop` stops the follower, the sweep and the early prover first, then the sessions, then publishing, then
the provers.

- Sessions are cancelled without aborting their broker jobs, so a restarted node reuses them.
- The publishing service waits up to 30 seconds for a submission in flight.

## The `startProof` and `getJobs` API

`startProof(epoch, minCheckpoint?)` asks for a proof of the checkpoints the store holds for the epoch right now. It
returns a session id at once and does not wait for the proof.

- When `minCheckpoint` is provided, it rejects with `CheckpointNotRegisteredError` until the store has registered at
  least that checkpoint for the epoch, or with `CheckpointOutOfEpochError` if `minCheckpoint` cannot belong to the
  epoch.

- It creates a partial session from the epoch's first slot to the slot of the last stored checkpoint.
- If a running partial session already proves those checkpoints, it returns that session's id. A running full
  session counts only when its slot range ends at the same slot. When the epoch ended with empty slots, the full
  session's range ends later, and `startProof` opens a second session over the same checkpoints.
- It throws when the store holds no checkpoint of the epoch, when the proven tip already covers them, when one of
  their provers has failed, or when the session limit is reached.

`getJobs()` lists the sessions the manager holds, with their state.

- A full session that ended `completed` or `failed` stays listed until its checkpoints change or expire.
- Any other finished session, and every finished partial session, leaves the list on the next reconcile, which is
  at most one tick later. A caller that polls `getJobs()` for the outcome of `startProof` can therefore miss it.
- Each job has the range of checkpoints that it proves and the root of the archive after the last one. The range is
  missing if the checkpoints are not consecutive, and in the answers of nodes from before these fields existed.

Code in the same process can use `watchJobs(listener)` instead of polling. It returns the jobs at that moment, and calls
the listener when a session is created, changes state or ends. Each session ends once, and the event of a session that
replaces another has the ID of the old one. `JobListeners` calls the listeners in a later microtask, ignores their
result and logs their errors, so that they cannot delay a proof or make it fail. The interface is
`EpochProvingJobSource`, in `stdlib`.

`PROVER_NODE_DISABLE_FULL_EPOCH_PROVING` stops the node from opening full sessions on its own, so only `startProof`
produces epoch proofs. Checkpoints are still registered, and their block-level proving still starts as they land.

## Discretionary proofs

The sessions above are **mandatory**: the node opens them for whole epochs, or an operator asks for them with
`startProof`. Code in the same process, such as the relayer, can also ask for a proof that is only worth its cost while
somebody pays for it, with `requestDiscretionaryProof`. It proves an epoch up to one checkpoint. The request has a check
of the cost, and gets a `release` function to give the proof up. The interface is `DiscretionaryProofSource`, in `stdlib`.
There is no RPC method for it, since a check over the network could not stop a transaction in time.

The node calls the check right before it signs each transaction with the proof: the first one, each replacement with a
higher fee, and each new one after running out of gas. The check gets the most that the transaction can cost. If it says
no, fails, or takes more than 5 seconds, nothing is signed, and the node asks again 12 seconds later, until the proof is
released or its epoch expires. Meanwhile it sends the next one that is ready. If a transaction is pending and neither
its replacement nor itself is approved any more, or the proof is released, the node cancels it with a transfer of 21,000
gas. After a restart, the node does not replace a transaction of a discretionary proof, and cancels it if it does not
land soon.

A discretionary proof never delays or replaces a mandatory one:

- **Sessions.** Mandatory sessions never reuse a discretionary one, and it does not count for
  `PROVER_NODE_MAX_PENDING_JOBS`. The node refuses a discretionary proof if it would leave no room for one more session.
  An epoch can have several at once, each up to another checkpoint. Those that are [held](#after-a-miss) do not count.
  If the checkpoints of one change, it ends instead of starting again.
- **Same checkpoints.** If a mandatory session starts over the checkpoints of a discretionary one, the discretionary one
  is cancelled, and the mandatory one gets the proving jobs that are done or running. Any other cancellation aborts the
  proving jobs, except those that another session needs.
- **Same checkpoints, already sent.** The rollup rejects the second proof of the same checkpoints from a prover. If the
  transaction of a discretionary proof is pending when a mandatory one of the same checkpoints is ready, the node cancels
  it and sends the mandatory one. If that fails, the node tries once more, and finds out if the other one had landed.
- **Agents.** Its top-tree jobs go behind every other job in the broker, of any epoch. If a mandatory session needs one
  of them, the job gets the priority of that session. An agent does not leave a job that it has started, so a mandatory
  job can wait for as long as one top-tree job takes. Among discretionary proofs of an epoch, the shorter ones go first.
  They share the block-level jobs, which are the same ones that the whole epoch needs, but not those of the top tree: a
  longer proof makes its own root of each checkpoint, also of those that a shorter one has. This needs a broker that
  knows the priority of these jobs, so if it runs apart, update it before the prover node.
- **Publishing.** The publishing service sends it next to its queue, and only when no mandatory proof is ready. It does
  not count when the service chooses the longest proof of an epoch. Discretionary proofs are sent one at a time, as soon
  as they are ready. If several of an epoch are, the longest one goes first, since it earns the same as all of them for
  one transaction.
- **Accounts.** It is only sent if another publisher account is idle and can pay for a mandatory proof. So the node needs
  at least **two publisher accounts** to send discretionary proofs. If the other account stops working and a mandatory
  proof has no account, the node cancels the transaction of the discretionary one.

`getJobs` and `watchJobs` mark these jobs with `isDiscretionary`.

## The limit of partial proofs

A relayer in the same node limits what the proofs of part of an epoch can cost at once, together with its executions. The
limit is [`RELAYER_MAX_IN_FLIGHT_WEI`](../relayer/README.md#partial-proofs-in-flight), and the interface is
`ProofSpendLimit`, in `stdlib`. A node without a relayer has none.

- **Which proofs.** All the discretionary ones, and the partial ones that an operator asks for with `startProof`. A proof
  is exempt if it is the ordinary one of a full epoch, or if the archiver says that the epoch is over and the proof has its
  first and last checkpoints. If the archiver cannot tell, the proof counts. This only decides whether it needs room.
  A partial proof that is exempt still goes, waits and is dropped as a partial one. A proof that needs its exits always
  counts, with its check.
- **When.** For each transaction, once its account, nonce and fees are known. What it can cost is on disk before an endpoint
  or the pool can have it. In the pool, that is before the signature too. A replacement is asked for again, and only needs
  room for what it adds to its nonce. If there is none, the pending transaction stays, as long as its own cost is still
  approved. A cancellation asks for nothing.
- **Without room**, the proof stays in the queue for 12 seconds, or until the next L1 block if private attempts are on. The
  others go meanwhile, and a full proof with the same last block goes instead of it.
- **If the record does not answer** in 5 seconds or fails, the proof is not sent, and is tried again in the same way.
- **When the node starts**, partial proofs wait until the relayer sets the limit. It gets what the earlier private attempts
  can still cost first.
- **After a restart**, the node does not replace a transaction of a partial proof in the pool, and cancels it if it does not
  land soon. That is what it does with discretionary ones too.

## Private attempts

**Experimental. It was never tried with a real endpoint.** A prover without a relayer has none by default: all its proofs
go through its L1 RPC. A private attempt offers the transaction
with a proof to endpoints that do not show it to everybody. Each offer is for one L1 block. If that block does not have
the proof, the node prepares it again for the next one, for as long as the proof is of use. There are two kinds, and a
node can have both:

- **With exits.** Some L1 transactions, such as the exits of a relayer, only work after a proof. The proof and its
  exits go as a bundle to every [builder](../ethereum/src/private_bundles/README.md#builders) with the `joint` use, so that
  the exits do not wait for the next block. This is on by itself if the relayer in the same node executes requests and there
  is such a builder, unless `RELAYER_PROOF_BUNDLES_ENABLED` is `false`. It is for both kinds of proof, whatever their
  route is, so a mandatory proof with the route `public` can also [wait up to 4 seconds](#timing) for exits. The
  [README of the relayer](../relayer/README.md#exits-in-the-block-of-the-proof) has its settings.
- **Alone.** A proof without exits goes where its route says. This needs no relayer.

There is a route for each kind of proof, since they have different needs. A mandatory proof has to land, and a
[discretionary](#discretionary-proofs) one can lose its tips if others see it first:

| Setting | Proofs | Default |
| --- | --- | --- |
| `PROVER_NODE_PROOF_ROUTE` | Mandatory: those of full epochs, and those that the operator asks for with `startProof` | `public` |
| `PROVER_NODE_FAST_PROOF_ROUTE` | Discretionary: those that latency tips pay for. Only used if the relayer has the mode `prove` or `both` | `protect` |

| Route | Proofs without exits go to |
| --- | --- |
| `public` | The L1 RPC of the node, without a private attempt |
| `protect` | `PROVER_NODE_PRIVATE_RPC_URL`, which has the API of Flashbots Protect. The relay of Flashbots by default on mainnet and Sepolia, in its [fast mode](../relayer/README.md#fast-mode). Other L1 chains have no default, so the node does not start there without a URL or another route |
| `builders` | The builders in `L1_BUILDER_IDS` with the `proof` use. No default builder has it |

- **One route says nothing about the other.** With only `PROVER_NODE_PROOF_ROUTE=builders`, the discretionary proofs still go
  to `PROVER_NODE_PRIVATE_RPC_URL` or Flashbots, and the log has a warning with the name of that server.
- The route does not change the contract that the proof goes to. A route other than `public` needs `DATA_DIRECTORY`.
- The requests of the `protect` route have [the same identity](../relayer/README.md#identity-and-refunds) as those of the
  relayer, which the node creates and keeps, also without a relayer. If the node has a payee for its relayer, Flashbots gets
  it as the recipient of the refunds.
- **A setting that does nothing because of the mode of the relayer is not an error**, so that a change of mode is only that.
  The log has a list of them. The node does not start with a URL if both routes are set to something other than `protect`,
  nor with a setting that does not exist any more: `PROVER_NODE_DISCRETIONARY_FALLBACK`, and the route `ordinary`, which is
  now `public`.
- When the node starts, its log says where each kind of proof goes, with the server or the IDs of the builders.

`ProofPublishingService` decides which proof goes, and when. `PrivateProofAttempts` says what can be done with it now,
makes the offer that the service asks for, and follows its transaction. The exits come from an `ExitPlanner`, which only
prepares and signs them. The README of `ethereum/src/private_bundles` has the rules of bundles.

### After a miss

A miss is certain only once L1 has the target block without the proof. A slot without a block is not one: the same offer
is still for the next block. Neither is an endpoint that refuses the offer or does not answer. So there is **one offer
for each L1 block**, whatever the number of builders that get it.

On each new L1 block, the service chooses again among the proofs that are ready. The next offer has everything new: the
longest proof that is still worth it, its approval, the fees, the exits and their simulation. The proof itself is not
made again. The offer goes from the same account with the same nonce, so L1 can only mine one of all of them. Its fees
are those of the market, which can be lower than those of the last one, since that was only for its own block.

The proof is offered again until L1 has it, it is of no more use, nobody wants it, or its deadline comes. **A miss, an
endpoint that is down or a deadline that is close never make the node show the proof in the public pool, with one
exception.**

**The proof of a full epoch goes to the public pool in the end**, since the node has to register it:

- After `PROVER_NODE_FULL_PROOF_PUBLIC_AFTER_BLOCKS` L1 blocks, 6 by default, from the first one that the proof could be
  offered for. Blocks count, not time or slots, since a slot without a block gives no builder a chance. Those for which
  no endpoint was available do count. The first height is on disk, so a restart does not start the count again.
- Or when only 2 minutes are left before its deadline, which is the time that an ordinary transaction and one retry can
  take. In networks with a short submission window, it is a quarter of the window.

It then goes alone, without exits, with the same account and nonce as the offers, and stays there. No other proof has
this exception, not even one of part of an epoch that `startProof` asked for. **If no private endpoint works until the
deadline, that proof is lost.** With the `public` route, a proof that has no exits goes the ordinary way at once, also
after offers with exits that missed, since that is the route of proofs without exits.

L1 can also charge for an offer without having the proof, if the transaction reverts or its contract does not record the
proof. A mandatory proof fails after 3 nonces that were used like that, counting the ordinary transactions. A
discretionary one is not offered again after 1. A nonce that was used by a transaction that the node does not know
counts too.

### Another proof after a miss

What was offered can still be mined for as long as its nonce is free, so each proof that takes the place of another one
uses its account and nonce:

- **A discretionary proof** replaces any other of its epoch, longer or shorter, once the block of that offer is over.
  The service prefers the longest one that is worth its cost.
- **A mandatory proof** stops the preparation of a discretionary one at once. If that was offered already, the mandatory
  proof waits for its block, and goes first at the next one. The proofs of other epochs do not wait for it.

The node checks this again on the last L1 block before it signs. If an earlier transaction was mined by then, it signs
nothing, and prepares the proof again with the next nonce if it is still of use.

With only two accounts, the discretionary proofs of other epochs wait until the nonce is used, since the other account
is kept for the mandatory ones.

### Timing

An offer is only for the block after the last one that the node has seen. The fees, the exits, their simulation and the
approval of the cost are all for that block. The node sends a proof that is ready at once, however little time is left before
the block, since a builder can still take it. The endpoint may then answer after the block. A late answer or none does not
mean a miss, since only L1 says what happened.

The node reads the last L1 block every 4 seconds, and every half a second from the time of the next block until it
comes, if an offer waits for it. It reads what became of all its offers together, whatever their number.

**The node checks everything again right before it sends**, once the journals have the transactions: that L1 has no
other block, that a discretionary proof is still worth its cost, that somebody still wants the proof, and that the time
of the block has not come. If not, nobody got anything, so the node forgets the offer and prepares another one for the
new block, with other fees and exits.

- **No planner, no wait.** A proof is signed and sent as soon as it can be.
- **All proofs wait the same for exits**, whether or not they are mandatory: for `PROVER_NODE_MAX_EXIT_PLANNING_MS`, or
  until `PROVER_NODE_DISPATCH_LEAD_MS` before the block, whichever comes first. If the planner is done before that, or has
  nothing to do, the wait ends. So does it for a mandatory proof if one of another epoch can go too.
- **The proof goes with the exits that are signed when the wait ends.** One that is late, or whose arguments got too old,
  does not hold up the others nor the proof.
- **The wait takes no time from the public pool.** The proof of a full epoch does not wait in the last 2 minutes of its
  window. But if it gets no exit and has no private route of its own, it goes to the public pool after the wait, so up to 4
  seconds later than without a planner. The time that is left for the block is a margin, and does not promise that the block
  has the proof.
- A mandatory proof is signed during the wait. A discretionary one is signed after it, once its cost is approved again.

### Rules

- **One offer per L1 block.** It is on disk before anything is sent, so neither a restart nor another candidate gives a
  second one for the same block. If a reorg replaces the block before it, the offer stays as it is, since it can still
  be mined.
- **Same account and nonce until the nonce is used.** Whoever got a signed transaction can have it mined at any time. So
  while its nonce is free, the same mandatory proof only goes from that account and with that nonce, in private or not.
  An ordinary transaction starts with fees that replace all the offers. A mandatory proof does not need the account of a
  discretionary one: it can go from another one, as when there are no attempts.
- **The proof of a full epoch can always be paid for in public.** It is only offered from an account that can also pay
  for the transaction that replaces all the offers, within the limit of its fees. Without such an account, it
  waits for its turn to go to the public pool. Any other proof only needs its own cost.
- **A mandatory proof does not wait for another epoch.** The service goes through all those that are ready, first the
  one whose window closes first, and each has its own account. An offer only takes the time until the endpoints can have
  it.
- **The exits do not pay for the proof.** The transaction with the proof is the one of the ordinary way: same target, data
  and gas limit. A discretionary proof has to be approved without counting the exits.

### In the block of a proposal

`PROVER_NODE_SAME_BLOCK_PUBLISH=on` lets a discretionary proof end at a checkpoint that L1 does not have yet. It is
experimental, and `off` by default. Then nothing here runs, and such a proof is refused. It needs early block proving, the
route `builders` in `PROVER_NODE_FAST_PROOF_ROUTE`, and a builder with the `proof` and `proposal` uses. It does nothing in a
node without a prover, or if nothing asks for discretionary proofs, since nodes with different roles often share their
environment.

**The first checkpoint of each epoch never gets this.** [Early proving](#proving-blocks-before-their-checkpoint-lands)
waits until L1 has a checkpoint of the epoch, so the proof of the first one only starts once L1 has it.

1. Once the proof is ready, its session starts a `PendingProposalWatcher`. It asks the L1 RPC for its pending block, and for
   the signed transaction that proposes the last checkpoint. That has to match the checkpoint and its committee.
2. The publisher prepares the proof over the state that the proposal leaves, by simulating both in the target block, in that
   order. The limit of the proof is the gas that it uses there, with what the forwarder keeps for the vault and the usual
   margin. A second simulation confirms it. If that one fails, the proof is not offered with the proposal. Whoever approves
   its cost, and the planner of the exits, also get what the proposal changes the price of the fee asset by.
3. The offer asks for the proposal again right before it signs, and once more before it sends the bundle. If it is not
   pending any more, nobody gets the proof.
4. The bundle has the proposal as its proposer signed it, then the proof, and then the exits, if the relayer has any that
   work after both. The proposal is only kept in memory.

While the proposal is pending, the proof is offered with it for each block. Once L1 has the checkpoint, the proof goes
on as any other. Until then it never goes to the public pool, since it would revert. Any other discretionary proof of
the epoch goes before it. A mandatory proof never waits for a proposal.

### States of an offer

The attempt has a record in the store of the prover node, and its bundle has another one in `L1BundleJournal`. The state
is what the two say together with L1. Neither has the signed transactions, so nothing private is sent again after a
restart: each offer has its own transaction. A mandatory proof has one more small record, with its first height, whether
it goes to the public pool, and the nonces that L1 charged for in vain.

| State | On disk | What happens next | After a crash here |
| --- | --- | --- | --- |
| Planned | Nothing | The proof is about to be signed, with the exits if there are any | It is prepared again |
| Signed | The attempt | Its bundle is written | It was never sent. The proof is prepared again, from any account |
| Recorded | The attempt and the bundle | The node checks everything again. Then it offers the bundle to the endpoint once, or deletes both records if something changed, if nobody wants the proof any more, or if it is too late to send it. If it cannot delete the bundle, that counts as sent | It may have been sent, so it counts as unknown |
| Refused, accepted or unknown | Both | The node waits until L1 has the target block | Same |
| Missed | Both, with the nonce free | The service chooses the proof of the epoch again, and offers it for the next block with the same account and nonce. A full one goes the ordinary way after its last block | Same, once the epoch has a proof again |
| Mined | Both, with the block | The proof is `published`, with or without the exits. If its receipt cannot be read, the service looks for the proof on L1 | L1 has the proof. The node does not prove the epoch again if it is the full one |
| Reverted | Both, with the block | The nonce was used, but nothing was proven. The proof is offered again from any account, until it has too many of these | Same, once the epoch has a proof again |
| Replaced | Both, with the block | Another transaction used the nonce, so the private one cannot be mined. It also looks like this while the L1 RPC lacks the receipt of the private one. If L1 has the proof, the service keeps the candidate until its window closes, and sends it again if a reorg takes the proof back | Nothing is left to do |
| Moved by a reorg | Both, with the new block | The node reads the event of the rollup again. If the transaction proves nothing in its new block, a mandatory proof goes back to the queue | Same, once the epoch has a proof again |
| Taken back by a reorg | Both, with the nonce free again | A mandatory proof goes back to the queue once the archiver sees the reorg too, and goes on as after a miss. The node looks for this until the window of the proof closes, whichever transaction brought the proof. A discretionary one is left to whoever asked for it | Same as after a proof that L1 lost: the node proves the epoch again if it still can |
| Abandoned | Both, with the nonce free | Nobody wants the proof any more, but it can still be mined. The next mandatory proof, of any epoch, uses the nonce | Same, with the first mandatory proof after the start |

An attempt is abandoned if it is of a discretionary proof that is not being sent any more, or if there is no other proof of
its epoch in the queue and L1 has already proven its range or its window has closed. **The node pays for no transaction only
to use its nonce.** Until something uses it:

- The account sends no discretionary proofs, except [others of the same epoch](#another-proof-after-a-miss).
- The next mandatory proof goes from that account if it can pay and nothing that it sent is still being followed. If
  there are several such accounts, the one of the oldest epoch goes first. If none can be used, the proof goes from any
  other account.

The record of the attempt is deleted once the window of its epoch closes and its bundle is settled, which means that all of
its nonces were used in final blocks.

### Proofs that need their exits

A discretionary proof can also be one that only pays [with its exits](../relayer/README.md#exits-that-pay-for-a-proof).
Its bundle has a check after them, with the next nonce of the same account. It differs from the others in this:

- It only goes to builders with the `guarded` use, and never to the public pool. If there is no plan for it, nothing is
  signed, and it is asked for again at the next L1 block.
- The account cannot be the last one that the other proofs can use, and needs ETH for both transactions. Both need room in
  [the limit](#the-limit-of-partial-proofs), which has them with a nonce each.
- The plan is confirmed again right before each signature and before the bundle goes out. If it does not hold at the end,
  the records are deleted and both nonces are free at once. After a crash, a bundle on disk counts as sent.
- While L1 can still take one of its transactions, no other proof of this kind is offered.
- If L1 has the proof, an exit or the check without the rest, also after a reorg, the store has a record of that *split*,
  with the transaction that shows it and its block. No other proof of this kind is offered until the node starts once
  with another value of `RELAYER_PARTIAL_PROOFS_EXITS`.

### What can go wrong

- **An old offer is mined late**, at the same time as a new one or the ordinary transaction. Only one of them can be. If
  it is the old one, the service finds the proof on L1 and sends nothing more.
- **A partial proof lands.** The full proof of the epoch is still offered later, with a count of its own, also if
  another prover has proven the epoch, since the node has to register its own.
- **The proof lands without some of its exits.** The proof is done. The relayer sends those exits on its own afterwards,
  with other transactions.
- **An endpoint says that the fees do not replace another transaction**, or that the nonce is wrong. The log and
  `aztec.l1_builder.offer_count` have that as a reason, `replacement-fee` or `nonce`. The node does not raise the fees
  for it. An endpoint that keeps the last offer of an account after its block could do this.
- **An L1 RPC does not answer to the ordinary transaction**, which may be in the pool or not. The node follows it as if it
  were, also if another RPC or a later try rejects it, and replaces it with the same nonce if it does not land. If it times
  out, the proof is sent again once the first transaction is mined, cancelled or out of the pool, so that two do not land. In
  the last 2 minutes it is sent again at once.
- **The account cannot pay** for the ordinary transaction any more, or is busy. The proof waits for it, but only while there
  is time. In the last 2 minutes it goes from any account. Then both transactions can be mined, and one of them reverts.
- **There is only one publisher account.** It works for mandatory proofs, since the offers and the ordinary transaction
  use the same account one after the other. If a proof of another epoch goes first, it takes the nonce of the attempt.
  Discretionary proofs need two accounts, with or without attempts.
- **The account of an abandoned attempt cannot pay for a replacement**, whose fees depend on those of the attempt. The
  mandatory proof goes from another account. If none can pay, it waits until one can or its deadline.
- **The transaction that replaced an abandoned attempt times out.** Once the node stops following it, and its cancellation if
  there was one, the next mandatory proof replaces both with the same nonce.
- **An abandoned attempt leaves discretionary proofs without an account**, if the node only has two. They wait until the next
  mandatory proof is mined, which can take an epoch. A third account avoids that.
- **Attempts are turned off while one is pending.** The node makes no new ones, but it still opens the stores if they
  exist, before it publishes anything. So the rules of the account and the nonce, reorgs and abandoned attempts work the
  same. Any proof goes the ordinary way then, with that account and nonce. A node that never had attempts has no stores,
  and creates none.
- **A store cannot be read when the node starts.** The node does not start, also if attempts are off now. The error says
  which store it is and what to do, and nothing in the store changes. If L1 cannot be read, the node does start, and tries
  again.
- **The stores come from a backup.** Restore `private-proof-attempts` and `l1-bundle-journal` from the same backup, with
  those of the relayer if the node has one. A backup from before the last transaction that the node signed makes it
  forget what came later, so it can pay for the same proof twice.

## Proving blocks before their checkpoint lands

A partial proof is usually requested right after a checkpoint lands, and then waits for that checkpoint's block-level
proofs. With `PROVER_NODE_EARLY_BLOCK_PROVING` set, `EarlyBlockProver` starts those proofs when each block is
proposed.

The node's archiver has to hold proposed blocks for this to do anything. A node that does not re-execute block
proposals learns of blocks only from their checkpoints, and then nothing is proven early.

1. The follower passes each move of the proposed tip to the early prover.
2. The early prover fetches the new blocks. For each slot it runs the blocks, in order, through a blocks-only
   sub-tree, which enqueues each block's jobs up to its block root.
3. When the checkpoint lands, the node proves it through a `CheckpointProver` as usual. That prover requests jobs
   with the same inputs, and the broker serves them from the work already started.

Early proofs reach an epoch proof only when a `CheckpointProver` requests the same broker jobs:

- A block pruned before its checkpoint lands has its slot dropped. Its jobs can reach an epoch proof only if a
  block with the same inputs is proposed again. The slot is proven again from its first block when the proposed
  tip moves.
- A failure in early proving is logged and the slot is left to its checkpoint. That covers a block that cannot be
  executed and a proving job that fails after its block was executed.
- Early proving never aborts a broker job, because a `CheckpointProver` may be waiting on the same one.
- At most four slots are in progress. A slot normally leaves when its checkpoint lands.
- A block is proven early only once a checkpoint of its epoch has landed. A block can be proposed shortly before
  its epoch starts. The broker drops the jobs of old epochs when it sees a job of a newer epoch, so proving that
  block early would drop jobs of an epoch that can still be proven. On a new chain the genesis block stands in
  for that checkpoint, so blocks of epoch 0 are proven early from the start.
- A slot is proven early from its first block or not at all. If its first block was proposed before a checkpoint
  of the epoch landed, the later blocks of that slot are left to the checkpoint too.

What it costs:

- Each block's transactions are executed once more when the checkpoint lands.
- The jobs of a pruned block run to completion on the agents. A proposer that proposes blocks and never posts
  their checkpoint makes the agents prove blocks nobody pays for.
- The broker keeps a job that failed after all its retries. If a job started early fails that way, the
  `CheckpointProver`'s request for the same job fails with it, and the prover is marked failed.

The time from a block reaching the early prover to its block root proof is logged, for blocks whose proofs are ready
before their checkpoint lands.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PROVER_NODE_POLLING_INTERVAL_MS` | 1000 | Interval of the block stream, the session tick and the expiry sweep |
| `PROVER_NODE_MAX_PENDING_JOBS` | 10 | Most sessions running at once. 0 removes the limit |
| `PROVER_NODE_TX_GATHERING_TIMEOUT_MS` | 120000 | How long a prover waits for a checkpoint's transactions |
| `PROVER_NODE_FAILED_EPOCH_STORE` | unset | Where failed proving data is uploaded |
| `PROVER_NODE_DISABLE_PROOF_PUBLISH` | false | Estimate the L1 cost of each proof without submitting it |
| `PROVER_NODE_DISABLE_FULL_EPOCH_PROVING` | false | Prove only the epochs requested through `startProof` |
| `PROVER_NODE_EARLY_BLOCK_PROVING` | false | Start block-level proving when a block is proposed |
| `PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS` | unset | L1 address the proof transaction is sent to, instead of the [forwarder or the rollup](#recording-proofs-in-a-relay-vault) |
| `PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS` | that of the relay vault, if the node has one | Contract that also records each proof in a relay vault. See [Recording proofs in a relay vault](#recording-proofs-in-a-relay-vault) |
| `PROVER_NODE_PROOF_ROUTE` | `public` | Where mandatory proofs without exits go: `public`, `protect` or `builders`. See [Private attempts](#private-attempts) |
| `PROVER_NODE_FAST_PROOF_ROUTE` | `protect` | The same for discretionary proofs. Only used with a relayer that asks for them |
| `PROVER_NODE_PRIVATE_RPC_URL` | relay of Flashbots, on mainnet and Sepolia | Endpoint of the `protect` route. Required with it on other L1 chains. Can hold credentials |
| `PROVER_NODE_PRIVATE_RPC_FAST` | true | Ask that endpoint for its fast mode, which [shares the proof with more builders and searchers](../relayer/README.md#fast-mode) |
| `PROVER_NODE_FULL_PROOF_PUBLIC_AFTER_BLOCKS` | 6 | L1 blocks after which the proof of a full epoch that was only offered in private [goes to the public pool](#after-a-miss). From 1. It cannot be turned off, and no other proof with a private route goes there. It also goes there when only 2 minutes are left before its deadline |
| `PROVER_NODE_SAME_BLOCK_PUBLISH` | `off` | `on` to offer a discretionary proof [in the block of the proposal](#in-the-block-of-a-proposal) of its last checkpoint |
| `PROVER_NODE_DISPATCH_LEAD_MS` | 2000 | Time before the next L1 block at which a proof stops waiting for exits. More than 0. A proof that is ready does not wait for it |
| `PROVER_NODE_MAX_EXIT_PLANNING_MS` | 4000 | Most time that a proof waits for exits. From 0 to 4000. With 0, it takes those that are signed by the time it is |
| `PROVER_NODE_TX_GATHERING_INTERVAL_MS`, `_BATCH_SIZE`, `_MAX_PARALLEL_REQUESTS_PER_NODE` | 1000, 10, 100 | Not read. Fetching from peers is set by the p2p `TX_COLLECTION_*` variables |
| `PROVER_CANCEL_JOBS_ON_STOP` | false | Abort the block-level jobs of a prover when it is removed |

`PROVER_NODE_FAILED_EPOCH_STORE` also needs a data directory, the L1 chain id and the rollup version. The node refuses
to start without them.

## Logs, metrics and failure uploads

### Loggers

| Logger | Covers |
| --- | --- |
| `prover-node` | Start and stop |
| `prover-node:checkpoint-follower` | New checkpoints, skipped epochs, prunes |
| `prover-node:checkpoint-store` | Provers created and removed, and everything a `CheckpointProver` logs: checkpoint processing, block-level proofs ready, failures |
| `prover-node:session-manager` | Sessions opened, replaced and dropped, and why a full session was not opened |
| `prover-node:epoch-session` | One session's progress |
| `prover-node:proof-publishing-service` | Proofs queued, published, expired |
| `prover-node:l1-tx-publisher` | The L1 transaction |
| `prover-node:publisher-factory` | Whether proofs go through the relay proof forwarder, and why not |
| `prover-node:epoch-proof-status` | Failed reads of this prover's proof registration |
| `prover-node:epoch-expiry-sweep` | Expired epochs |
| `prover-node:failure-uploader` | Uploads |
| `prover-node:early-block-prover` | Early proving, including the time to each block root proof |

### Metrics

| Metric | Recorded by |
| --- | --- |
| `aztec.prover_node.job_duration`, `job_checkpoints`, `job_blocks`, `job_transactions` | A session whose proof was published, or estimated when publishing is disabled |
| `aztec.prover_node.checkpoint_processing.duration`, `checkpoint_blocks`, `checkpoint_transactions` | A prover that finished re-executing its checkpoint |
| `aztec.prover_node.block_processing.duration` | A prover, per block |
| `aztec.prover_node.checkpoint_proving.duration` | A prover whose block-level proofs are ready |
| `aztec.prover_node.blob_processing.last_duration` | A top-tree job |
| `aztec.prover_node.active_checkpoints`, `active_epoch_sessions` | Gauges: provers in the store, and running sessions by kind |
| `aztec.prover_node.proof_submission_unaffordable_count` | The publishing service, when no publisher can pay |
| `aztec.prover_node.estimated_submission.*` | The publisher, when publishing is disabled |
| `aztec.prover_node.rewards_per_epoch`, `rewards_total` | Read from the rollup contract |

### Failure uploads

With `PROVER_NODE_FAILED_EPOCH_STORE` set, the node uploads what is needed to run a failed attempt again offline,
together with a world-state and archiver backup.

- When a `CheckpointProver` fails, its checkpoint is uploaded, provided the archiver still holds the checkpoint. A
  pruned checkpoint is not uploaded.
- When a full session ends `failed`, all its checkpoints are uploaded, once.

`downloadEpochProvingJob` fetches an upload. `rerunEpochProvingJob` proves an epoch from it and
`rerunCheckpointProvingJob` proves a single checkpoint.

## Design decisions

### A session is defined by slots

A reorg can replace the checkpoints of a slot range. The range itself does not change, so a replaced session keeps
it. Checkpoint numbers would not survive the reorg.

### Every session starts at the first slot of its epoch

L1 accepts a proof when the checkpoint before its first checkpoint is proven. It also accepts a range whose
beginning is already proven. A proof that starts at the epoch's first slot meets both conditions wherever the proven
tip is by the time it is submitted.

### A pruned prover is removed

Its re-execution reads world-state forks that the prune invalidates. The expensive part, the proving jobs, stays
with the broker.

### The publishing service owns L1 submission

Several sessions can hold a proof of the same epoch. Choosing between them and reading the proven tip happen in one
serial queue, so only one transaction is sent.

### `stopped` and `failed` are told apart by the provers

A prune reaches the node twice: as a chain event, and as a failed world-state read inside a prover. The two are not
ordered. The session does not ask which came first. It asks whether any of its provers failed or was cancelled.

### The L1 constants are read from the archiver each time

`CheckpointFollower`, `EpochExpirySweep`, `EpochProofStatus`, `EarlyBlockProver` and `CheckpointStore` call
`l2BlockSource.getL1Constants()` whenever they need the constants and keep no copy. The prover node's block source
is the in-process `Archiver`, whose `getL1Constants` returns a field set when the archiver is created. The call
does not reach L1 and cannot fail, so a copy would add state without removing a failure. `ProverNode` kept a
memoized copy before it was split. `SessionManager` keeps one because it computes a session's deadline in a
synchronous method.

### Each proving job carries a slot

The broker hands out the jobs of the oldest epoch first, then the jobs of the lowest slot, then by proof type. The
node chooses the slot of each job so that it is the last slot of the earliest epoch proof that can need the job:

| Job | Slot it carries |
| --- | --- |
| Block-level job of a checkpoint registered while its epoch is running | The checkpoint's own slot |
| Block-level job of a block proven before its checkpoint lands | The block's own slot |
| Block-level job of a checkpoint registered after its epoch is complete | The last slot of the epoch |
| Top-tree job | The highest slot that the block-level jobs of its proof's checkpoints carry |
| Top-tree job of a discretionary proof | One that puts it behind every other job, of any epoch, and behind those of shorter discretionary proofs of its epoch |
| Inbox parity proof of a checkpoint without L1-to-L2 messages | None |

- A partial epoch proof can end at any checkpoint of a running epoch. With the own slot, the blocks of later
  checkpoints wait for the jobs of that proof.
- `CheckpointStore.addOrUpdate` asks the archiver whether the epoch is complete. Checkpoints registered after that
  belong to an epoch that is proven as a whole, so their slotted jobs share one slot and the broker orders them by
  proof type, as it did before jobs had slots.
  Under own slots the chonk verifier and inbox parity proofs of early checkpoints would run before the AVM proofs
  of later ones. In a simulation of an epoch with expensive public transactions and 1000 agents this delayed the
  last AVM proof by 137 s and the epoch proof by 12%.
- The slot of a top-tree job is not lower than the slot the node gives any block-level job its proof waits for,
  so the broker does not hand out checkpoint roots ahead of that job.
- Consecutive checkpoints without messages have the same inbox parity inputs and share one proof. Any of them can
  be the first to request it, because each checkpoint gathers its transactions before it starts proving. The proof
  therefore carries no slot, and the broker hands it out before the slotted jobs of its epoch.
  - This costs one job per run of checkpoints without messages within an epoch. The first such checkpoint of an
    epoch, and the first one after a checkpoint with messages, starts a new proof. That proof goes ahead of every
    slotted job of the epoch, including the jobs of an earlier partial proof that does not need it.
  - It is the smallest inbox parity circuit.

The broker keeps the slot with the job in its database, so a job has the same slot after a broker restart. A job
requested again under another slot keeps the slot it has, unless it was cancelled in between: then it takes the
slot of the request that brings it back. A job of a discretionary proof takes the slot of the first mandatory proof
that requests it, and goes back to its own if no mandatory proof needs it any more.

The slot of a checkpoint's jobs is fixed when the checkpoint is registered. If the archiver cannot say whether the
epoch is complete, the checkpoint gets its own slot and a warning is logged. Its jobs then go ahead of the jobs of
that epoch's checkpoints that carry the last slot.

## Known limitations

- A failed `CheckpointProver` is not retried. A transaction fetch that times out leaves the epoch unproven by this
  node until a prune or a restart.
- A `failed` full session is not retried either, including when the cause was a transient L1 or archiver error.
- A `completed` full session is kept without checking L1 again. If an L1 reorg removes the proof transaction and
  leaves the epoch's checkpoints in place, the node does not submit the proof again.
- The publisher looks up its registration on L1 under the prover id in the proof's public inputs, which the
  proving agent returns. It does not compare that id with the node's own.
- The tick opens the next unproven epoch and covered epochs. A later epoch that ended without a new checkpoint
  waits until the epoch before it is proven.
- A full session and a partial session over the same checkpoints can both prove the top tree. The publishing
  service publishes one of them.
- The publishing service marks the other proofs of an epoch `superseded` before the chosen one is on L1. If the
  chosen one then fails, nothing is published for the epoch.
- If the session manager throws while handling a prune, the prune is delivered again, finds no prover left to
  remove, and does not reach the session manager a second time. The next tick still replaces the affected
  sessions. What is lost is the attempt to open a full session for the affected epochs on the prune itself.
- The broker gives the jobs of a lower slot first. An agent with nothing else to do still takes a job of a later
  slot and finishes it. A job of an earlier slot that becomes ready meanwhile waits for an agent, for at most the
  length of one such job. This can happen again each time a proof moves to its next job, so with few agents the
  waits add up along the proof's chain of jobs.
- The broker does not look at which agents are idle. An agent that accepts every proof type can take a job of an
  earlier slot that an agent restricted to that type could have taken, and leave a later slot's job waiting.
- A partial proof of an epoch that was complete when its checkpoints were registered gets no help from slots. Its
  block-level jobs carry the last slot of the epoch, like those of every other checkpoint of that epoch.
- A checkpoint registered just before its epoch completes keeps its own slot, and its jobs go ahead of those of
  checkpoints registered after.
- The jobs of a pruned checkpoint, and of a pruned block that was proven early, stay with the broker. They keep
  their slot, so the broker hands them out before every job of a later slot in the epoch, including the jobs of
  the checkpoint that replaces them, until they are proven. Before jobs had slots they only went ahead of jobs of
  their own proof type.
- The broker keeps the slot a job was first requested under. A prover node that restarts after an epoch has ended
  registers that epoch's checkpoints again, now under the epoch's last slot, while the jobs it requested before the
  restart keep their own slots at the broker. Until those are done, the broker can hand out a checkpoint root
  before block-level work of the same proof, or an old job before a new one that ranks higher by proof type.
- A chonk verifier proof that is still running when its transaction is included again in an earlier slot of the
  same epoch keeps the slot it was first requested for. So does the inbox parity proof of a checkpoint with
  messages when a reorg replaces that checkpoint with one in an earlier slot that consumes the same messages.
