# Relayer

Optional role of an Aztec node that will execute relay requests: L1 calls that L2 contracts pay for. It is off by default. For now it only checks its configuration, accounts and vault, keeps track of its L1 accounts, and records the relay requests of the L2 chain. **It does not relay anything yet**, because the node does not give it a [sender](#sending).

The relayer runs inside the node, next to its other roles, and works on a node that is neither a validator nor a prover. The other roles do not depend on it.

## Settings

| Comes from | What |
|---|---|
| Operator | Whether it is enabled, the vault address, the payee and the publisher accounts |
| Vault contract | The L2 ledger |
| Node | L1 chain and RPC, L1 fee and monitoring settings (`L1_*`), data directory, rollup address and version, Inbox, Outbox, fee asset, governance, telemetry |

| Environment variable | CLI flag | Keystore field | Notes |
|---|---|---|---|
| `RELAYER_ENABLED` | `--relayer-enabled` | | `false` by default |
| `RELAYER_VAULT_ADDRESS` | `--relayer.relayerVaultAddress` | | Required |
| `RELAYER_PAYEE_ADDRESS` | `--relayer.relayerPayeeAddress` | `relayer.payee` | Required. L1 address that receives what the relayer earns |
| `RELAYER_PUBLISHER_PRIVATE_KEYS` | `--relayer.relayerPublisherPrivateKeys` | `relayer.publisher` | Comma-separated |
| `RELAYER_PUBLISHER_ADDRESSES` | `--relayer.relayerPublisherAddresses` | `relayer.publisher` | Comma-separated. Sign with `WEB3_SIGNER_URL` |

If `KEY_STORE_DIRECTORY` is set, the accounts and the payee come from the keystore. The publisher variables are then rejected, and `RELAYER_PAYEE_ADDRESS` can only repeat the payee of the keystore. See an [example keystore](../node-keystore/examples/v1/simple-relayer.json).

The relayer needs `DATA_DIRECTORY`, since it records its L1 transactions and the requests there. See [L1 accounts](#l1-accounts) and [Requests](#requests).

The publishers have to be dedicated: the relayer never borrows an account from another role, and the node does not start if a validator, the prover, the slasher or the funding account of its keystore uses one of them. This includes the attesters of validators that have their own publishers.

## Failures

A mistake that can be found by looking at the configuration alone stops the node before it starts anything, with an error that names the setting. Any other problem only affects the relayer:

| State | Meaning |
|---|---|
| `starting` | Checking the vault and the remote signers, waiting for the node to sync with L1, or starting components |
| `retrying` | L1, a remote signer or a component failed, before or after it started. Tries again later |
| `misconfigured` | The vault belongs to another deployment, is not a vault, or does not exist. Tries again only in the last two cases |
| `running` | The vault and the accounts are usable, and every component has started and works |
| `failed` | A component failed to start and then did not stop. Needs a restart of the node |
| `stopped` | The node is stopping |

The `relayer_getStatus` method of the admin API returns the state, the last error, the verified deployment, the publishers and the payee. The `aztec.relayer.state` metric is 1 for the current state in its `aztec.status` attribute, and 0 for the others. The health endpoint of the node does not include the relayer.

## L1 accounts

The relayer sends ordinary L1 transactions, and others through private endpoints that do not show them until they are mined. A signed transaction cannot be revoked, so no answer, error or timeout proves that it will not land. The `RelayPublisherPool` therefore records each transaction in a journal before it is sent, and decides from the L1 chain alone when an account can be used again. The journal is the `L1AttemptJournal` of `@aztec-labs/ethereum`. It has the hashes of the transactions, and never the signed bytes.

- When the relayer starts, it first finds out what became of the recorded transactions. Until then it does not lease accounts or replace earlier transactions.
- An account is not used while a transaction that it signed can land in its target block. After that, its nonce can be used again, even for other work, because at most one of the transactions can be mined.
- Work that was attempted stays tied to its account and nonce until another transaction uses the nonce in a finalized block. Otherwise it could be done twice.
- If L1 cannot be read, the relayer keeps what it knows and tries again on the next head. If the journal cannot be read, the relayer does not run, and its status says why. The rest of the node is not affected.

**Do not delete the `l1-attempt-journal` and `relayer-l1-tx-utils` directories**, and do not use the accounts for anything else, not even from another node. If a transaction that the relayer does not know uses a nonce that it had signed for, it logs an error with the account and stops using it for good, since it cannot tell what that transaction did. The work that it had attempted at that nonce stays blocked too. Set another account in its place.

A component gets an account by leasing it, which never waits:

```ts
using lease = await pool.tryAcquireLease({ requirement, expiresInMs });
if (lease) {
  // For a private endpoint. Send the bytes there, and nowhere else.
  const { attempt, serializedTransaction } = await lease.signPrivate({ role, work, target, provider, ...tx });
  // Or through the RPC of the node, with speed-ups.
  const { receipt } = await lease.sendOrdinary({ role, work }, utils => utils.sendAndMonitorTransaction(request));
}
```

A lease is for one transaction. The pool releases it, and only if it was not used does it end with its scope or at its expiry. Automatic cancellation is off for these accounts, because a cancellation costs a fee and the nonce can be used again without one.

Whoever decides what to send has two duties:

- **Remember what work is done.** The pool only prevents repeating work until its outcome is final. After that, it accepts the same work again.
- **Call `pool.attempts.forget`** for attempts with an irreversible outcome that are no longer needed. The pool keeps them until then, since it cannot tell when that is.

## Requests

The `RelayRequestTracker` follows the L2 chain of the node and saves its relay requests. On a node that never ran a relayer, it starts at the last final block. **It does not look for earlier requests, so this relayer never executes or settles them.** After that it goes on from the last block that it saved, however old, one block at a time.

Anyone can write anything in a transaction, so the tracker only trusts what the ledger did:

- **A request** is an event of the ledger whose payment message is in the effects of the same transaction. That is enough to settle it.
- **Its payload** comes from the full transaction, which is only in the pool of the node: from a call to the debit function that the ledger made to itself, for that same request, in a phase that did not revert. It has to match the hash in the request.

If the pool does not have the transaction yet, the tracker looks for it again after each new block, until the block of the request is final. A request without a valid payload stays in the store, since it can still be settled. An event that is not a request is left out, and does not affect the others in its block.

If the tracker cannot save a block, it stays at the one before and tries again every 10 seconds. Meanwhile, the state of the relayer is `retrying`, and `lastError` says why. The sync of the node does not wait for the tracker.

| Metric | What it counts |
|---|---|
| `aztec.relayer.request.found_count` | Requests found |
| `aztec.relayer.request.without_payload_count` | Those that this node cannot execute, with the reason in `aztec.error_type`. `not_seen` means that the node never had the full transaction |
| `aztec.relayer.request.rejected_count` | Events of the ledger that are not a request, with the reason in `aztec.error_type`. Expected to be 0 |
| `aztec.relayer.request.store_count`, `aztec.relayer.request.store_payload_size` | Requests and bytes of payloads in the store |

The `RelayRequestStore` keeps the requests in the `relayer-requests` directory, together with the last block that it took them from. **Do not delete that directory**, or the relayer forgets the requests of the blocks that are already final. It has two parts for each request:

| Part | Used to | Kept |
|---|---|---|
| The five words of the request, its payment message and where the chain has it | Settle it | Until it is settled. Without its payload, a request whose block is pruned is removed, and comes back if another block includes it |
| Its payload, which only the full transaction has | Execute it | Until its deadline passes in a final L2 block, also if its block is pruned |

A payload can be missing, for example because the node never got the transaction. The request then says why, and can still be settled. A payload is only valid with the transaction that it came from, since it can refer to other messages of that transaction.

Whoever uses the requests reports what the store cannot know:

- **`retain`** before executing a request. It returns the request as it is at that moment, to check that it can still be executed. From then on, nothing but `forget` removes it. `release` undoes it.
- **`closeExecution`** when nobody can execute a request any more, such as when someone else already did.
- **`forget`** once a request is settled in a final L1 block.

Anyone can send many requests with large payloads for the fee of an L2 transaction, so the store has limits: 1 GiB of payloads and 100,000 requests, or less with a low `DATA_STORE_MAP_SIZE_KB`. When it is full, it first drops requests that are past all their deadlines or whose block was pruned, and then the ones with the lowest tips that can still be earned. If the payloads still do not fit, it drops the ones with the lowest relay tip for their size and keeps their requests. It never drops what is retained.

Each change is saved whole or not at all. If the disk is full or the store fails, it stays at the last block that it saved, and can go on from there. If it cannot be opened, the relayer does not run.

## Calls

A request becomes a transaction in these steps. The [worker](#execution) and its sender go through them.

```ts
const state = await CanonicalL1State.latest(l1Client, contracts, ethereumSlotDuration);
const assembled = await assembler.assemble(candidate, state);          // The call, or why there is none
const prepared = await simulator.simulate(assembled.value, sender, fees);  // The same call, once it works
const tx = await prepared.value.getTransactionToSign(sender, tracker.requests);
await lease.signPrivate({ role, work, provider, ...tx.value });
```

| Step | What it does |
|---|---|
| `CanonicalL1State` | Fixes an L1 block by its hash. The values for a call are from it, and the simulation runs in the block after it. Use one for all the requests of a block |
| `RelayCallAssembler` | Checks the deadline, the executor, the receipt and the gas limit, and then finds the witnesses. L1 must have each root in that same block |
| `RelayCallSimulator` | Runs the exact transaction with `eth_simulateV1`, from the account that will sign it and with its gas limit and fees. Then it asks the `RelayCallScreener`, if there is one |
| `PreparedRelayCall` | Gives out the transaction only while its L1 block is the last one and the store has the same request in the same L2 block, and retained |

A result is only valid for those bytes, sender, gas, fees and block. **Do not change the fees of the transaction**, since the payment depends on them: simulate again. The same goes for speed-ups of transactions that go through the RPC of the node.

**A successful simulation does not promise that the transaction will succeed.** The target is code of a stranger, which can tell a simulation from a real block, and other transactions can come first.

None of the steps decide if a call is worth it. `estimateRelayPrice` says what a call pays if it uses all its gas, without simulating it, and `PreparedRelayCall.price` what it cost and paid in the simulation. Both have the amounts in AZTEC and in wei, with the exchange rate and its L1 block.

Only `CanonicalL1State.latest` throws, if it cannot read the block or its prices. The other steps return a rejection with a `code`, a short `message` for logs, and when to try again:

| `retry` | Meaning |
|---|---|
| `never` | Only another L2 block with the request can change it, such as with an invalid payload or a final receipt |
| `when-proven` | The L2 block in `awaitedBlock` has no proof yet. Also try again after any prune, which can move the message to an earlier block |
| `new-state` | A later L1 block can change it, such as when the target reverts. A request past its deadline is here too, until the store closes it |
| `after-error` | L1, the node or the screener failed. Wait longer after each failure |

The L1 RPC needs `eth_simulateV1` with overrides of the time and the base fee. Without them, all calls are rejected with `simulation-unsupported`.

## Execution

The `RelayWorker` decides which requests to execute, when, and when to try again. It polls every second and does this:

1. Updates its queue with the requests that changed in the store, and looks at the tips of the L2 chain of the node.
2. If an account is free, takes the requests that are due and assembles their calls, one at a time.
3. Simulates each call and gives it to the sender, in the background. There are at most 4 of these at once.

The worker only exists if `createRelayer` gets a sender in `execution`. It runs apart from the sync of the node, sequencing and proving, and none of them waits for it.

### Who owns a request

A request must not be executed twice, and must not be lost. The first of these records that applies decides who can execute it:

| Record | Who owns the request | Until |
|---|---|---|
| Receipt of the executor on L1 | Nobody can execute it again, whoever did. In a final block, the worker closes the request | An L1 reorg undoes it |
| Transactions with the key `execute:<id>` in the journal of [L1 accounts](#l1-accounts) | The account and nonce that signed. Nothing else is signed while one can land in its target block, or while a reorg can undo its outcome. After a miss, only that account can try again | Another transaction uses the nonce in a final block |
| Mark of `retain` in the store | This relayer, which may be about to sign | The request is settled. If nothing was signed, the worker takes the mark away, except as described below |
| Reservation in `RequestReservations` | One part of the relayer, which is preparing the call | It ends the reservation, or the process stops |

The mark is saved before anything is signed, and the journal before any signed byte leaves the process. So this is what a crash or an error leaves behind:

| It happened | After a restart |
|---|---|
| Before the mark | The request is tried as if it were new |
| Between the mark and the journal | There is no transaction in the journal and no receipt. The worker takes the mark away and tries again |
| After the journal, whether or not the transaction was sent | The transaction may land. The worker waits until it does or misses its target, and then tries again with the same account |

If the process stops between the mark and the journal, and the request can no longer be executed after the restart, the mark stays. It takes up a place in the store until whoever settles requests finds that the request has no receipt and forgets it.

The worker does not trust the sender about this. It looks in the journal after each call, whether the sender answered or threw. If the sender says that it sent a transaction that is not in the journal, the worker logs an error and leaves the request alone until the relayer restarts or another block includes it.

If a transaction for a request reverts in a final block, the worker does not try that request again. Its target may only work in simulations, and each attempt costs gas.

**Every part of the relayer that executes requests has to reserve them in the same `RequestReservations`**, whatever the route, and use `getExecutionWorkKey` in the journal.

### When a request is executed

| `timing` | A request can be executed once |
|---|---|
| `l2-block` (default) | An L2 block of the node has it |
| `l1-checkpoint` | Its block is in a checkpoint that was mined on L1 |
| `mempool` | Not available yet. The relayer rejects it before it starts |

**With `l2-block`, the relayer can pay for the execution of a request that never reaches L1.** Then it is not paid, because the L2 block was not in a checkpoint or was pruned. `l1-checkpoint` lowers that risk, but it is slower, and an L1 reorg can still remove the checkpoint.

Whatever the timing, a request that needs a proof waits for it. This does not use L1, and the worker looks at the request again as soon as the node sees the proof or prunes a block.

A request is no longer tried after its deadline, nor 24 hours after the L2 block that its transaction was built on. `monitoringWindowS` can change the second limit, up to 7 days, the longest that the ledger accepts. If a request leaves the L2 chain, the worker stops. If another transaction or block includes it, it starts over, but what the journal says still applies.

By default, only requests for the executor with ID 0 in the vault are executed. The others are ignored, since an operator should decide which executors to call.

### When it tries again

| Result | Next try |
|---|---|
| `when-proven` | When the block is proven, or after a prune |
| `new-state`, or a transaction that missed its block | After 1 L1 block, then 2, then 3, up to 50, counted from the block that the last try was based on. A change of L1 block in the middle is forgiven once |
| `after-error` | After 1 second, then 2, then 4, up to 15 minutes |
| `never` | Only if another transaction or block includes the request |
| L1 or a store does not answer, or the node does not say where its chain is | The whole worker waits, up to 64 seconds, and reports it in the status of the relayer. The requests are not penalized |

### Limits

Requests come from strangers, and one that fails costs them only an L2 transaction. So the work does not grow with the number of requests:

- **Per L1 block**, the worker does 32 units of work. Trying a request is one, and each message that it needs is one more. The last request that starts can go over the limit.
- **Per poll**, it looks at 32 requests, including those that turn out to wait for a proof. A flood of new requests can delay others by the time that it takes to look at each once.
- **Per request**, the wait after each failure is longer than the last.
- **Without a free account**, it does not read L1 or assemble calls.

Requests take turns in four orders: the highest relay tip, the earliest deadline, the longest wait, and the longest wait among those that failed before. The first three are only for requests that never failed. So requests with high tips or short deadlines cannot keep the others waiting for good, and requests that fail get at most one turn in four while there are others. The queue is in memory, and a restart tries again the requests that were waiting.

### Sending

A `RelaySender` chooses the account and the fees, decides if a call is worth it, and signs and sends the transaction. It has to:

- **Reject cheap** in `tryReserve`, before the simulation, what is not worth it. `estimateRelayPrice` is for that.
- **Record the transaction in the journal** with the key of `getExecutionWorkKey` before any signed byte leaves the process. `lease.signPrivate` does that.
- **Settle in a limited time**, and sign nothing after its signal is aborted. The relayer has 10 seconds to stop.
- **Use only the account** that `tryReserve` asks for, if it does.
- **Not forget attempts too early.** An attempt that failed has to stay in the journal while the request can still be executed, or the worker tries it again.

To turn execution on, pass `execution: { createSender, config }` to `createRelayer` in the node.

## Adding components

The work of the relayer goes in `RelayerComponent`s, which `createRelayer` passes to the `RelayerService`. The service starts them in order once the vault is verified, and stops them in reverse, before the prover node, the p2p client and the archiver.

- `start` receives the verified deployment and returns once the background work of the component is running. That work has to handle its own errors, and can report them with `getHealth`.
- If a component fails to start, the service stops it and those started before it, and later calls `start` again on the same instances.
- `stop` may be called after a failed `start`, or while `start` is still pending if the node is stopping. The relayer has 10 seconds to stop, divided between its components so that one that hangs leaves time for the rest.
