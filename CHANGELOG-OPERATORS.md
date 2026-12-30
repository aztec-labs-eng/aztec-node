# Operator changelog

Changes node operators have to act on, or will notice: CLI flags and environment variables, changed defaults, keystore and Helm values, node RPC methods, artifact locations, and behaviour visible in their logs, metrics or sync. Internal refactors, tests and CI do not belong here, and neither does anything only contract, app or wallet developers see: those go in the [developer changelog](./CHANGELOG-DEVELOPERS.md).

Each release line keeps its own copy of this file on its own branch. This one is `v6`, which ships the 6.x line; the v7 line's copy is on the `main` branch. An entry belongs on every branch whose releases carry the change, which for a backport means both.

The published [operator changelog](https://github.com/AztecProtocol/aztec-packages/tree/next/docs/docs-operate/operators/reference/changelog) in aztec-packages is written from these entries at release time, so an entry here is the record, not a draft of one — write it for the operator who will read it, not for the reviewer of the PR.

## Format

One `###` heading per change, under the `## Unreleased` section, newest first. Name the flag or variable in the heading when there is one, and end it with a link to the PR. An entry written in the PR it describes can leave the link out, since it is added at release time. An entry written in another PR, such as a later docs PR, links the PR it describes.

Give the before and after for anything an operator has configured, and a **Migration** line whenever the change needs action. A change that needs none says so.

A change to any of the following is breaking, and its entry says how to migrate:

- **P2P wire format**: gossip message encoding, topics, req/resp protocols, peer scoring. Nodes on the old and new version must still interoperate, or the PR must say they can't.
- **Database schema**: archiver, world state, p2p, and slasher stores. Bump the schema version and say whether nodes need a resync.
- **Node RPC API**: public and admin JSON-RPC methods, their params and return types.
- **Operator interface**: CLI flags, environment variables, config defaults, keystore format, Helm values.
- **Protocol**: block, checkpoint, or blob format; constants; circuits; L1 contract interactions and ABIs; slashing conditions.
- **Observability**: renamed or removed metrics and log fields that dashboards or alerts depend on.

```markdown
### `FOO_TIMEOUT_MS` replaces `FOO_TIMEOUT` ([#123](https://github.com/aztec-labs-eng/aztec-node/pull/123))

The timeout is now read in milliseconds, and the old name is no longer read at all: a node still
setting it starts with the default of 30s rather than the value it was given.

**Migration**: rename the variable and multiply the value by 1000.
```

## Unreleased

### `RELAYER_MODE` uses the relayer's own keystore file for signing and funding

A relayer used to take signer defaults and top-ups from other files. Now its publishers use only an explicit account signer or their own file’s `remoteSigner`. Its file’s `fundingAccount` pays for top-ups. Without one, it receives none. Different files may have different payers. Repeat the same payer and signing settings in each file to share a sender and nonce tracker.

**Migration** — With `KEY_STORE_DIRECTORY`, remove `RELAYER_PUBLISHER_PRIVATE_KEYS` and `RELAYER_PUBLISHER_ADDRESSES` and their CLI equivalents. Put dedicated publishers in exactly one `relayer.publisher` list, including for settlement. Set `relayer.payee` or `RELAYER_PAYEE_ADDRESS` for execution. If both are set, they must agree. In `prove` or `collect`, the local prover ID can supply the payee. Restart for publisher, signer or funding changes. Loading a file alone leaves the role off.

### Each keystore file now supplies its own validator defaults and funding accounts (potentially breaking)

> **Warning** — Even a single keystore can now prevent startup. The sequencer and prover must use separate publishers, and a funding account cannot also publish. Your node may use different L1 publishers, send rewards to different addresses or start spending ETH from previously ignored funding accounts. Check every file in `KEY_STORE_DIRECTORY` before restarting. To disable automatic top-ups during the upgrade, unset both `PUBLISHER_FUNDING_THRESHOLD` and `PUBLISHER_FUNDING_AMOUNT` and remove any equivalent CLI override.

Each file now supplies its own defaults, even with top-ups disabled. Previously, the node pooled top-level publishers, used the last configured reward addresses and remote signer across files, and dropped funding accounts when it loaded more than one file. With one file, it ignored validator funding overrides.

**Example** — Two v2 files each define one validator. File A sets publisher P1 and funding account F1. File B sets P2 and F2. Previously, either validator could publish with P1 or P2, and neither funder paid for top-ups. Now A uses only P1 and B uses only P2. With top-ups enabled, F1 refills P1 and F2 refills P2. If B omits its publisher, B uses its own attester. If B omits its funder, B gets no automatic top-ups.

**Migration**:

1. Check `publisher`, `coinbase` and `feeRecipient` for every validator block. Block settings override that file’s defaults (schema v2). With no publisher, the block uses its attester keys to pay for L1 transactions. With no coinbase, rewards go to the individual attester. Every block needs a fee recipient in its own file. Prover-only files do not. If any file uses v2, all files with validators must use v2.
2. Repeat any shared settings in each file that needs them. A bare address uses the `remoteSigner` of the block declaring it, then the file default. Keys declared at file level use that file’s signer. Check prover and slasher keys too.
3. Check each `fundingAccount` in both schema versions. Each validator block can override its file’s payer. The prover uses its own file’s payer. With both funding settings enabled, these accounts can now spend ETH to refill low publishers, including fallback attesters. A funder can pay for both roles and multiple files. Give it a dedicated address. The node now rejects a payer that also publishes for either enabled role, even with top-ups disabled.
4. Use different publisher addresses for the sequencer and prover. Check fallback attester keys too. Reusing a publisher within one role shares its balance and transaction client across files. Use separate addresses to keep customers’ balances separate. A top-up benefits everyone using that address. Startup fails if one publisher has two different payers or one sender has incompatible signing settings. Use the same local key or the same remote signer and certificate settings everywhere you reference that sender.
5. If you use environment variables instead of files, keep `SEQ_PUBLISHER_PRIVATE_KEYS` and `PROVER_PUBLISHER_PRIVATE_KEYS` separate. The CLI defaults to the first key in `VALIDATOR_PRIVATE_KEYS` for the sequencer when its publisher keys are omitted. With `WEB3_SIGNER_URL`, check that `SEQ_PUBLISHER_ADDRESSES` and `PROVER_PUBLISHER_ADDRESSES` do not overlap.
6. When using `KEY_STORE_DIRECTORY`, remove redundant environment variables and CLI flags. The node previously ignored them. Startup and reload now reject settings that disagree with the files or fill in missing fields for an enabled role. Matching settings are allowed. Check `VALIDATOR_PRIVATE_KEYS`, `VALIDATOR_ADDRESSES`, both roles’ publisher keys and addresses, `COINBASE`, `FEE_RECIPIENT` and `WEB3_SIGNER_URL`. Account lists must match the full set and signing method, in any order. For example, `PROVER_PUBLISHER_PRIVATE_KEYS` can repeat the keys in `prover.publisher`. If the file omits the prover or specifies different keys, startup fails. The two funding settings still apply.
7. Restart after changing publishers, their signing settings or funding assignments. This includes removing the last validator using a funded publisher. You can still reload attesters and reward addresses that use existing senders. A rejected reload leaves the running configuration intact.

### `aztec relay-test wave` runs compatible requests together ([#1089](https://github.com/aztec-labs-eng/aztec-node/pull/1089))

The [live runbook](./spartan/terraform/deploy-relayers/RUNBOOK.md#run-compatible-requests-together) now uses named waves
on Sepolia and mainnet. Set `--send-until` to a UTC cutoff. Repeat the command to resume. Use `--shared-proof` when
several tipped requests may share a proof. Each request keeps its own report.

**Migration**: None. `aztec relay-test run` still supports standalone checks.

### `node.node.relayer` enables relaying in the prover chart ([#1083](https://github.com/aztec-labs-eng/aztec-node/pull/1083))

Set the mode, vault and account settings in `node.node.relayer` or Terraform's `PROVER_RELAYER`. The default is `off`.
Put builder credentials and the private proof endpoint in Kubernetes Secrets. A mnemonic can come from an existing
Secret. The `prove` and `both` modes replace the deprecated Oxide sidecar scheduler.

**Migration**: Move any chart-provided `RELAYER_*` settings from `node.node.env` or `global.aztecEnv` to
`node.node.relayer`. Switch the sidecar off in the same deployment that enables the scheduler. Pending sidecar jobs
stay behind. Follow the [chart migration steps](./spartan/aztec-prover-stack/README.md#switch-from-the-oxide-sidecar-to-the-scheduler).

### `RELAYER_MODE` enables the relayer role ([#1081](https://github.com/aztec-labs-eng/aztec-node/pull/1081), [#1082](https://github.com/aztec-labs-eng/aztec-node/pull/1082))

A full node can execute L1 calls (`execute`), start partial proofs in its prover (`prove`), or do both (`both`).
Publishers spend ETH and earn AZTEC. All active modes settle and collect, including `collect` for draining.
Automatic collection waits until seven days have passed or 0.1 ETH in value is owed, and gas is cheap and at
most 20 gwei. For a live check use `relayer_getStatus` or `aztec.relayer.state`. General node health is independent.

**Migration**: None if left `off`. Before enabling it, configure a persistent data directory, a vault address and
dedicated funded L1 publishers. Verify the vault and give execution modes an explicit payee. The release has no
default vault. Releases that ship a default match the exact rollup and L1 chain. Pin the address before upgrading
to keep the same vault. Check pending tips and [drain the old vault](./yarn-project/relayer/docs/operator-guide.md#change-the-vault)
before switching.

### `relayer_getPendingCollection` and `relayer_collectPending` help drain claims ([#1082](https://github.com/aztec-labs-eng/aztec-node/pull/1082))

Inspect collectible value, estimated gas cost and waiting claims before forcing collection. A forced run can spend
more than it recovers. On first start the relayer tracks from the last final L2 block. Use the original request
store and keep the node up until `aztec.relayer.settlement.is_done` has stayed at 1 for an hour. See
[Shut down and collect](./yarn-project/relayer/docs/operator-guide.md#shut-down-and-collect).

**Migration**: None.

### `RELAYER_ID` labels relayer metrics and `RELAYER_ACCOUNTING_ENABLED` controls earnings reports ([#1081](https://github.com/aztec-labs-eng/aztec-node/pull/1081))

The new `aztec.relayer.*` metrics cover request storage, execution, in-flight commitments and settlement.
Seven- and thirty-day accounting is on by default. Check `aztec.relayer.snapshot_valid` for stale gauges and
`aztec.relayer.window.complete` before comparing costs and earnings. See
[relayer accounting](./yarn-project/relayer/README.md#what-it-earns-and-pays) for formulas and coverage limits.

**Migration**: None. Use a stable ID if you need the same series across vault or beneficiary changes. A node sharing
a payee or prover ID with another node can count the same earnings twice.

### `RELAYER_EXECUTION_TIMING` and `RELAYER_MAX_IN_FLIGHT_WEI` control when the node spends ([#1081](https://github.com/aztec-labs-eng/aztec-node/pull/1081), [#1082](https://github.com/aztec-labs-eng/aztec-node/pull/1082))

Executions default to `l1-checkpoint`. Use `RELAYER_EXECUTION_TIMING_BY_APP` for apps you trust to run earlier.
An unproven request can leave a successful execution unpaid. The shared 0.2 ETH default caps concurrent execution
and partial proof commitments. Losses can accumulate above it. A proof can need the full default at roughly 57 gwei.
See [timing and spend limits](./yarn-project/relayer/docs/operator-guide.md#choose-when-to-spend).

**Migration**: None. Size the cap for your expected proof fees before enabling partial proofs.

### Relayers can restrict apps, argument sources and L1 addresses ([#1081](https://github.com/aztec-labs-eng/aztec-node/pull/1081))

Execution serves all apps by default. Tip scheduling inherits `RELAYER_ALLOWED_APPS` unless
`PROVER_LATENCY_TIPS_ALLOWED_APPS` overrides it. Inline calls, L1 resolutions, CCIP gateways, app servers and Oxide
lookups are enabled by default. App-selected endpoints see your IP and request data. Restrict public DNS names
with `RELAYER_ALLOWED_HTTP_HOSTS` and Oxide portals with `RELAYER_ALLOWED_OXIDE_PORTALS`. Screening is opt-in and fails
closed for calls and third-party execution payees. See [the policy settings](./yarn-project/relayer/docs/operator-guide.md#configuration-reference).

**Migration**: None. Review outbound access and screening before enabling execution.

### `RELAYER_MODE=prove` and `both` schedule proofs for latency tips ([#1082](https://github.com/aztec-labs-eng/aztec-node/pull/1082))

The scheduler starts partial epoch proofs when tips cover estimated L1 costs. Set a margin for compute and
measure proving time. Keep at least two funded prover publishers, an explicit prover ID with environment keys,
and a verified proof forwarder. Mandatory proving has priority. In `both` mode, the experimental
`RELAYER_PARTIAL_PROOFS_EXITS=guarded` can count exit earnings too. A builder that splits a guarded bundle can
leave you paying for the proof without the exits. The node pauses guarded offers after a split.

**Migration**: Update a separate broker before enabling fast proofs. Start with `measure` before configuring
[guarded proofs](./yarn-project/relayer/docs/operator-guide.md#let-exits-pay-for-a-proof).

### `RELAYER_EXECUTION_ROUTE` and proof routes control private delivery ([#1080](https://github.com/aztec-labs-eng/aztec-node/pull/1080), [#1081](https://github.com/aztec-labs-eng/aztec-node/pull/1081), [#1082](https://github.com/aztec-labs-eng/aztec-node/pull/1082))

Protect Fast is the default for executions and fast proofs on mainnet and Sepolia. It shares transactions with
registered builders and enclave searchers. Standalone Protect executions target up to three blocks. Public
execution is disabled on mainnet. Regular proofs default to public. With private routes, only full epoch proofs
fall back to public delivery, after six missed blocks or near the proving deadline.

A node that publishes proofs and executes can automatically offer experimental joint bundles to compatible
builders. On mainnet the default builders see every signed joint offer. Set a custom list to restrict recipients
or `RELAYER_PROOF_BUNDLES_ENABLED=false` to send proofs and exits separately. Planning can delay a regular proof by
up to four seconds. `PROVER_NODE_SAME_BLOCK_PUBLISH` is separately opt-in for experimental pending checkpoint bundles.

**Migration**: None. Review [delivery defaults and endpoint requirements](./yarn-project/relayer/docs/operator-guide.md#deliver-transactions-to-ethereum)
before enabling execution, joint bundling or fast proofs.

### A node stops if it cannot read required relayer or prover stores ([#1080](https://github.com/aztec-labs-eng/aztec-node/pull/1080), [#1082](https://github.com/aztec-labs-eng/aztec-node/pull/1082))

The relayer needs `l1-attempt-journal`, `relayer-exposure` and `relayer-requests`. The prover checks
`private-proof-attempts` and `l1-bundle-journal` even with public routes. The startup error names the affected
directory. Keep pending signatures and claims across restarts, route changes and resyncs. Restore all signing
stores from the same backup if recovery requires one. An old backup can lead to duplicate payments.

**Migration**: None if storage is readable and writable. Repair permissions or storage errors before restarting.

### `RELAYER_VAULT_ADDRESS` records proofs through a vault forwarder ([#1077](https://github.com/aztec-labs-eng/aztec-node/pull/1077), [#1080](https://github.com/aztec-labs-eng/aztec-node/pull/1080))

The prover can submit and record a proof in one transaction even with the relayer off. Its publishers pay
additional gas for recording. If the forwarder is unavailable, regular proofs can go to the rollup directly and
lose their tips. A successful receipt counts as published only with the matching rollup proof event.
See [proof recording](./yarn-project/prover-node/README.md#recording-proofs-in-a-relay-vault).

**Migration**: None for existing provers. Deploy and verify the forwarder before enabling recording, and budget
additional ETH for it.

### `prover_getJobs` reports the checkpoint range and whether a job is discretionary ([#1080](https://github.com/aztec-labs-eng/aztec-node/pull/1080), [#1082](https://github.com/aztec-labs-eng/aztec-node/pull/1082))

The admin method and `aztec prover get-jobs` can report optional `kind`, `fromCheckpoint`, `toCheckpoint`,
`endArchiveRoot` and `isDiscretionary` fields.

**Migration**: None.

### Prover nodes track proof transactions after an L1 send timeout ([#1080](https://github.com/aztec-labs-eng/aztec-node/pull/1080))

An L1 RPC can accept a proof transaction without answering. The prover logs `No L1 node answered to tx`,
follows the attempt and replaces it if needed.

**Migration**: None.

### `fundingAccount` works across keystore files and tops up relay publishers ([#1080](https://github.com/aztec-labs-eng/aztec-node/pull/1080))

A funding account previously ignored in a multi-file keystore can now spend when both top-up amounts are set.
Each payer coordinates nonces for the roles that share it, preserves pending attempts across restarts and funds the
lowest balances first. Its L1 scope is `funder`. See [publisher top-ups](./yarn-project/relayer/docs/operator-guide.md#automatic-top-ups-for-publishers).

**Migration**: Check all keystore files for `fundingAccount`. Set a dedicated payer per file or repeat the same
payer to share it. Remove both amounts to disable top-ups. Update dashboards that filter funding transactions by scope.

### Provers warn when `PROVER_PUBLISHER_PRIVATE_KEYS` contains ignored keys ([#1080](https://github.com/aztec-labs-eng/aztec-node/pull/1080))

With no explicit `PROVER_ID`, only the first key is used. The node now logs how many it ignored. Fast proof
modes require at least two active publishers.

**Migration**: To use all the keys while keeping the same beneficiary, set `PROVER_ID` to the address of the first key.

### `aztec_getSuggestedRelayPrices` exposes public relay pricing inputs ([#1078](https://github.com/aztec-labs-eng/aztec-node/pull/1078), [#1082](https://github.com/aztec-labs-eng/aztec-node/pull/1082))

Any node can return the observed L1 block, base fee, execution and settlement priority fees, execution settings,
the 10th-percentile base fee over the last 7,168 L1 blocks and the rollup's AZTEC price.
Requests share an on-demand cache for each L1 slot. If the RPC fails,
cached prices can be served for up to 120 seconds. The historical base fee is null when history is unavailable.

The relayer and SDK use the median of the 25th-percentile tips over eight blocks for execution, with the RPC
suggestion as a minimum and fallback. Set `RELAYER_EXECUTION_PRIORITY_FEE_PERCENTILE` and
`RELAYER_EXECUTION_PRIORITY_FEE_BLOCK_COUNT` to tune execution bids. Settlement and collection use the RPC
suggestion alone. The node-wide total gas price limit still applies. Sequencer and prover pricing is unchanged.

**Migration**: None.

### The P2P client and the prover node no longer follow a forced rollback below the finalized block

Calling the `rollbackTo` admin method with `force` and a block below the finalized one still rolls back the archiver and clears the world state. The P2P client and the prover node used to move back as well. They now stay at their latest block, and log `The source's proposed tip is below the local finalized tip` each time they poll the archiver, until it has synced past that finalized block again.

**Migration**: none.

### `BB_PROVER_THREADS` sets the thread count for proving bb processes

Set `BB_PROVER_THREADS` on a prover agent or prover node to control how many threads each `bb` proving process uses (for both `BB_BINARY_PATH` and `BB_BOOSTED_BINARY_PATH`). Non-integer values or values below 1 are rejected when the configuration is read.

**Migration**: none. Leave `BB_PROVER_THREADS` unset to keep the default of `min(16, CPUs)`.

### `PROVER_FACADE_POLL_INTERVAL_MS` configures how often the prover node polls the broker for finished jobs

Set `PROVER_FACADE_POLL_INTERVAL_MS` (milliseconds, default `1000`) to tune how frequently the prover client polls the proving broker for completed jobs. Lower values reduce the wait between dependent proving jobs on the critical path. Non-integer values or values below 1 are rejected when the configuration is read. Already-settled jobs are now fetched immediately on enqueue instead of waiting for the next poll.

**Migration**: none. The default of `1000` matches the previous hardcoded interval.

### `prover_startProof` accepts an optional `minCheckpoint` parameter

The `prover_startProof` admin JSON-RPC method now accepts an optional non-negative integer `minCheckpoint` as a second parameter. When provided, the call rejects until the prover node has registered at least that checkpoint for the requested epoch, and fails immediately if `minCheckpoint` cannot belong to that epoch.

**Migration**: none. The second parameter is optional, so existing callers continue to work unchanged.

### `PROVER_NODE_EARLY_BLOCK_PROVING` also proves proposed checkpoints before L1 confirmation ([#859](https://github.com/aztec-labs-eng/aztec-node/pull/859))

When `PROVER_NODE_EARLY_BLOCK_PROVING=true`, the prover node now also registers the archiver's leading proposed (P2P, not-yet-L1-confirmed) checkpoint in its checkpoint store as soon as it is validated, rather than waiting for L1 inclusion. A partial epoch proof requested through `prover_startProof` includes that proposed checkpoint immediately and starts top-tree proving ahead of L1; L1 submission waits until the matching checkpoint lands on L1 so its verbatim attestations are available. If the checkpoint misses L1 or diverges, the unconfirmed prover is cancelled and dropped. Full-epoch sessions continue to prove only L1-confirmed checkpoints.

**Migration**: none. Existing nodes with `PROVER_NODE_EARLY_BLOCK_PROVING=true` get this behaviour automatically.

### Proposers no longer vote to slash exiting validators for inactivity

Proposers skip `INACTIVITY` votes for validators who have started a voluntary exit, have been ejected, have no stake left, or would fall below the local ejection threshold after pending slashes. Other offenses, `SLASH_VALIDATORS_ALWAYS`, and execution of existing slashes are unchanged.

A penalty counts once its round closes with quorum, until it executes, expires or is vetoed. A temporary pause still counts pending penalties. If a penalty later expires or is vetoed, the node cannot recover skipped votes from closed rounds.

The node checks L1 in batches when preparing a vote that includes inactivity. It logs the affected validators, their stake and any pending penalties used in the decision. If the check fails or takes longer than 10 seconds, the node logs a warning and votes as before. No operator action is required.

### `DATA_STORE_MAX_READERS` sets how many reads a data store serves at once ([#442](https://github.com/aztec-labs-eng/aztec-node/pull/442), [#498](https://github.com/aztec-labs-eng/aztec-node/pull/498))

The archiver, p2p, slasher, sentinel and L1 transaction stores, the validator's local signing-protection store and the prover broker's epoch databases each open their LMDB environment with a reader table of `DATA_STORE_MAX_READERS` slots, 16 by default. One slot is kept back for point reads. Each of the others is held by a read-only snapshot, such as a `getPrivateLogsByTags` query together with all of its per-tag scans, or by a range scan that runs outside a snapshot. The setting therefore bounds how many such reads a store runs in parallel, and further ones wait for a free slot. A value below 2, or one that is not a whole number, is rejected when the configuration is read, so neither the node nor a standalone prover broker starts with it.

**Migration**: none. The default of 16 is the reader table size the stores already used.

### Proposers skip building while L1 fees are above `L1_GAS_PRICE_MAX` or `L1_BLOB_FEE_PER_GAS_MAX` (`SEQ_SKIP_BUILDING_ABOVE_L1_FEE_CAPS`) ([#805](https://github.com/aztec-labs-eng/aztec-node/pull/805))

Before building a checkpoint, a proposer now compares the latest L1 base fee plus the L1 node's suggested tip (`eth_maxPriorityFeePerGas`) with `L1_GAS_PRICE_MAX`, and the blob base fee with `L1_BLOB_FEE_PER_GAS_MAX`. If either is higher, a proposal priced within the ceilings could not be included at current prices, so the proposer does not build or gossip blocks, and checks again in the next L1 slot. If fees fall back under the ceilings while the slot's build window is still open, it builds as usual. If the window closes first, the governance and slashing votes for the slot still go out. Each skipped check logs `Skipping block building for slot`, and the counter `aztec.sequencer.checkpoint.precheck_failed_count` counts it with the error type `l1_fee_above_cap`. A proposal priced at `L1_GAS_PRICE_MAX` still pays whatever tip fits under it, so the check does not skip just because the competitive tip the publisher bids would not fit. If the comparison fails, the proposer builds anyway.

**Migration**: none. To build regardless of L1 fees, set `SEQ_SKIP_BUILDING_ABOVE_L1_FEE_CAPS=false`.

### Checkpoint speed-ups bid the market tip, up to `L1_GAS_PRICE_MAX` ([#805](https://github.com/aztec-labs-eng/aztec-node/pull/805))

A stalled checkpoint proposal is now sped up with the market tip that the publisher's fee strategy observes: the 75th percentile of pending and recently mined tips. The strategy's sanity cap of 100 times the RPC's `eth_maxPriorityFeePerGas` no longer applies to these speed-ups, so they can catch up during a tip spike. `L1_GAS_PRICE_MAX` still bounds the total price, and once the minimum replacement bump no longer fits under it, no further speed-ups are sent. Initial bids, cancellations and other transactions keep the sanity cap.

**Migration**: none. To limit how much a checkpoint speed-up can pay, lower `L1_GAS_PRICE_MAX`.

### L1 speed-ups respect the configured execution and blob fee ceilings; cancellations ignore them ([#805](https://github.com/aztec-labs-eng/aztec-node/pull/805))

Previously a blob speed-up bump could exceed `L1_BLOB_FEE_PER_GAS_MAX`. Speed-ups now stay within `L1_GAS_PRICE_MAX` and `L1_BLOB_FEE_PER_GAS_MAX`. If the minimum replacement bump cannot fit, the speed-up is not sent and the reason is logged. A blocked speed-up does not stop monitoring the already-sent transaction.

Cancellations of timed-out transactions, and their speed-ups, now ignore both ceilings. Before, a cancellation could still exceed `L1_BLOB_FEE_PER_GAS_MAX`. Now it can exceed `L1_GAS_PRICE_MAX` too. Without this, a transaction priced at the ceiling during a fee spike could not be replaced, and it would block every later transaction from that publisher. A cancellation is a 21,000-gas transfer to self, carrying one empty blob when it replaces a blob transaction, so it costs much less than the transaction it replaces.

**Migration**: none.

### `PROVER_NODE_EARLY_BLOCK_PROVING` starts block-level proving before the checkpoint lands ([#751](https://github.com/aztec-labs-eng/aztec-node/pull/751))

A prover node started block-level proving for a block only once the block's checkpoint had landed on L1. With `PROVER_NODE_EARLY_BLOCK_PROVING=true` it starts as soon as the block is proposed, so more of a checkpoint's block proofs are done when a partial epoch proof is requested. When the checkpoint lands, the node proves it as before and the proving broker serves the jobs that were already started. A proposed block that is pruned before its checkpoint lands is dropped; its proofs are used only if a block with the same inputs is proposed again.

The node's archiver has to hold proposed blocks for this to have any effect. A node that does not re-execute block proposals only learns of blocks from their checkpoints. A block is proven early only once a checkpoint of its epoch has landed, so the first slot of each epoch is not. On a new chain the genesis block stands in for that checkpoint in epoch 0.

The node logs `Block-level proofs ready for block N ahead of its checkpoint` with a `durationMs` field: the time from the block reaching the prover to its block root proof. The line appears only for blocks whose proofs are ready before their checkpoint lands.

The default is `false`, which keeps the previous behaviour. With the flag on:

- The node executes each block's transactions a second time when the checkpoint lands.
- The proving jobs of a proposed block that is pruned keep running on the agents until they finish.
- If a proving job started early fails after all its retries, the broker keeps that failure, and the checkpoint's own request for the same job fails with it.

**Migration**: none. Set the variable to turn the feature on.

### The proving broker hands out block-level jobs before checkpoint roots, and the jobs of earlier slots first ([#750](https://github.com/aztec-labs-eng/aztec-node/pull/750), [#753](https://github.com/aztec-labs-eng/aztec-node/pull/753))

Within one epoch the broker used to give agents checkpoint root and checkpoint merge jobs before transaction-level jobs: transaction merges, base rollups, AVM and chonk verifier. It gave them the inbox parity proof last. A partial epoch proof makes the checkpoint roots of all earlier checkpoints runnable at once. The newest checkpoint's transactions and parity proof then waited until every one of those roots had an agent.

Transaction-level jobs and the inbox parity proof now go before checkpoint roots. Block roots and block merges still go before them, and the root rollup stays first. This order by proof type applies between jobs of the same epoch and the same slot.

Each job also carries a slot, and the broker now orders jobs by epoch, then by slot, then by proof type. The prover node chooses the slot:

- A block-level job carries the slot of its block while the block's epoch is still running.
- A block-level job of an epoch that was already complete when the prover node picked up its checkpoints carries the last slot of that epoch. This is the case after the node was down or behind.
- A checkpoint root, checkpoint merge, checkpoint padding or root rollup carries the highest slot that the block-level jobs of its epoch proof's checkpoints carry.
- The inbox parity proof of a checkpoint without L1-to-L2 messages carries no slot, because consecutive checkpoints without messages share it. The broker gives it before the jobs of its epoch that have a slot, including the jobs of an earlier partial proof. It is one job of the smallest inbox parity circuit for each run of checkpoints without messages within an epoch.

A checkpoint that lands in the same epoch after a partial proof was requested therefore does not go ahead of that proof: its jobs have a higher slot than every job of the proof. The known limitations in the prover node README list the cases where this does not hold. The root rollup of a proof that ends later now waits for the jobs of a proof that ends earlier. An agent still takes a job of a later slot when there is nothing else it can do, and finishes it, so a job of the proof that becomes ready meanwhile can wait for up to one such job each time the proof moves to its next job. The broker stores the slot with the job, so a job has the same slot after a broker restart. The slot is the one of the job's first request: after a prover node restart that crosses the end of an epoch, jobs requested before the restart keep their own slots while new ones carry the epoch's last slot, and the two are ordered by those slots until the old jobs are done.

The table shows how long a partial proof of 16 checkpoints takes in a scheduling simulation. In the last two columns, more checkpoints of the same epoch land one slot apart after the proof was requested. The prover node enqueues a follow-up job 1 s after the proof it depends on finishes.

| Case | No later checkpoints | Later checkpoints, new order | Later checkpoints, previous order |
| --- | --- | --- | --- |
| 4 agents, 4 later checkpoints | 570 s | 579 s | 1049 s |
| 16 agents, slow newest checkpoint, 4 later checkpoints | 518 s | 569 s | 880 s |
| 16 agents, slow newest checkpoint, 12 later checkpoints | 518 s | 569 s | 1952 s |

With the previous order, the block-level jobs of each later checkpoint went ahead of the proof's checkpoint roots, so the proof took longer with every checkpoint that landed. With the new order, the 16-agent proof takes 569 s whether 4 or 12 checkpoints land.

An epoch whose checkpoints the prover node all picks up after the epoch is complete has one slot for all its jobs except that parity proof, so the broker orders them by proof type as before. In the simulation, in which every checkpoint has L1-to-L2 messages, its proving time is the same as without slots in each of 7 workloads.

The prover node sends the slot with each job. Both the prover node and the broker have to run this version for the new order to apply. Jobs from a prover node of an earlier version carry no slot. The broker gives them before the jobs of their epoch that have a slot, and orders them by proof type. A broker of a version without job slots ignores the slot. A job requested again under another slot keeps the slot it has; a job that was cancelled takes the slot of the request that brings it back.

**Migration**: none.

### The prover node no longer publishes the proof of a cancelled proving session ([#749](https://github.com/aztec-labs-eng/aztec-node/pull/749))

A proving session is cancelled when a prune changes its checkpoints or when its proof-submission window closes. Its epoch proof could still be sent to L1 in two cases. In the first, the session was cancelled just as its proof became ready. In the second, its queued proof was withdrawn or expired while the node was acquiring a publisher. After a prune, the stale proof could also be chosen over the replacement session's proof and then fail L1's checks. Cancelled sessions no longer submit these proofs.

**Migration**: none.

### `startProof` no longer fails after a prune shortened a running partial proof ([#748](https://github.com/aztec-labs-eng/aztec-node/pull/748))

The prover node's `startProof` admin method threw `Failed to schedule partial proof` in one case: a partial proof of the epoch was already running, and a prune had removed the last checkpoint it was requested with. The node was proving the requested checkpoints, but the call looked the session up under a different slot range. It now returns the id of the running session.

**Migration**: none.

### Prover node log lines moved to new logger names ([#746](https://github.com/aztec-labs-eng/aztec-node/pull/746), [#747](https://github.com/aztec-labs-eng/aztec-node/pull/747))

The prover node's chain following, expiry sweep and failure uploads moved out of the `prover-node` logger. Their log lines now come from:

- `prover-node:checkpoint-follower`: new checkpoints, skipped checkpoints, prunes.
- `prover-node:epoch-expiry-sweep`: failures to release an expired epoch's chonk-verifier cache entries. The `Reaped N expired CheckpointProver(s)` line still comes from `prover-node:checkpoint-store`.
- `prover-node:failure-uploader`: failed-epoch and failed-checkpoint uploads.
- `prover-node:epoch-proof-status`: failed reads of the prover's own full-epoch proof registration, previously logged by `prover-node:session-manager`.

The messages are unchanged except for these debug lines:

- `Skipping checkpoint N for unprovable epoch E` is now `Skipping checkpoint N: epoch E is not to be proven`.
- The session manager's `Skipping full-session open for epoch N: <reason>` lines are now `Not opening a full session for epoch N: <blocker>`, with the blocker also in a `blocker` field. Three more reasons are logged this way: the deadline has passed, a covered epoch is waiting for the tick, and the archiver has no checkpoints for the epoch.

**Migration**: update any log filter or alert that selects these lines by the `prover-node` or `prover-node:session-manager` logger name, or by those messages.

### `BB_USE_BOOSTED` enables boosted bb for proof generation ([#794](https://github.com/aztec-labs-eng/aztec-node/pull/794), [#797](https://github.com/aztec-labs-eng/aztec-node/pull/797), [#812](https://github.com/aztec-labs-eng/aztec-node/pull/812))

The amd64 release images now include [bb-boost](https://github.com/AztecProtocol/bb-boost) `v6.1.0-boost.2`, a experimental build of bb. Set `BB_USE_BOOSTED=true` on the prover agent to use it for rollup and AVM proof generation. Proofs are still verified with the stable version of bb.

**Migration**: none. Leave `BB_USE_BOOSTED` unset to keep using vanilla bb.

### The node sends far fewer L1 requests to keep its fee estimates current ([#761](https://github.com/aztec-labs-eng/aztec-node/pull/761))

The node used to send about 14 L1 requests for every new L1 block to keep its fee estimates current, and a few more each time it re-priced the next block's fee: roughly 4,000 to 5,400 requests an hour. It now batches these reads into one Multicall3 call per L1 block in the common case, and re-prices the next block's fee with one or two requests, for a few hundred requests an hour. On an RPC provider that bills per request, this cuts the bill for this traffic by about a factor of ten.

Every one of these reads is pinned to the hash of the L1 block the archiver is synced to, so the L1 RPC endpoint must serve Multicall3 at its canonical address and accept `eth_call` with a block hash (EIP-1898). Every public Ethereum network and every common client does.

**Migration**: none.

### The node stops sending L1 requests to RPC URLs that fall behind ([#587](https://github.com/aztec-labs-eng/aztec-node/pull/587))

With two or more URLs in `ETHEREUM_HOSTS`, the node used to send every request to the first one, and moved to the next only when a request failed. A URL that still answered but had fallen behind the chain kept getting all the traffic. The node now checks every URL's latest block every few seconds. It stops using a URL that falls behind the others or stops answering, and uses it again once it has caught up. A URL on a different L1 chain is never used, and the node logs an error naming it.

If every URL falls behind at once, the node keeps using all of them, in the order you listed them. The logs show `Demoted L1 RPC URL` when a URL is set aside and `Restored L1 RPC URL` when it is back.

The defaults should suit most setups. New variables tune the checks:

- `ETHEREUM_HOSTS_GRADER_INTERVAL_MS` (default 4000): how often each URL is checked.
- `ETHEREUM_HOSTS_GRADER_PROBE_TIMEOUT_MS` (default 1000): how long a check waits for an answer.
- `ETHEREUM_HOSTS_GRADER_MAX_BLOCKS_BEHIND` (default 2): how many blocks a URL may trail the others.
- `ETHEREUM_HOSTS_GRADER_THRESHOLD` (default 3) and `ETHEREUM_HOSTS_GRADER_WINDOW` (default 5): a URL is set aside after 3 bad checks among its last 5, and comes back after 3 good checks in a row.
- `ETHEREUM_HOSTS_GRADER_KEEP_DEMOTED` (default false): set to true to keep URLs that were set aside as a last resort, rather than not using them at all.

**Migration**: none. A node with a single URL in `ETHEREUM_HOSTS` behaves as before.

### Snapshot upload status through the admin API (`aztecAdmin_getSnapshotUploadStatus`) ([#713](https://github.com/aztec-labs-eng/aztec-node/pull/713))

`aztecAdmin_startSnapshotUpload(location, operationId?)` now accepts an optional caller-generated UUID.
Poll `aztecAdmin_getSnapshotUploadStatus(operationId)` for `capturing`, `uploading`, `succeeded`, or `failed`
(including an error). `capturing` covers the local database backups. `uploading` means the local copies are ready
and syncing has resumed; check readiness and sync catch-up before returning the node to a load balancer.
The node can serve traffic while the snapshot uploads. Capture failures also attempt to resume syncing;
check readiness before returning a failed operation's node to service.
Success means both snapshot data and its index entry have been published. Repeating a retained ID with the same
location does not start another upload; a different location is rejected. To retry a failed upload, use a new UUID.

Status is held in memory for up to 100 operations with least recently used eviction. An unrecognized ID, including
after a process restart or eviction, returns `unknown`; this does not mean the upload succeeded or failed.
Check the published snapshot before deciding whether to start another operation.

**Migration**: existing one-argument calls remain supported. To track uploads and recover from lost responses,
generate and save a UUID before calling start, then poll that UUID on the same node using the authenticated admin API.

### Blob filestore uploads retry transient storage errors ([#716](https://github.com/aztec-labs-eng/aztec-node/pull/716))

Blob uploads from proposers, validators and blob retrieval now share a retry policy: after the first failure,
retry after 1, 2, 4, 8 and 16 seconds. Existing blobs are skipped when retrying a partially successful batch.
Exhausted uploads log an error with the blob hashes and return failure rather than throwing. Startup healthcheck
uploads use the same retries but no longer fail node startup; periodic healthchecks continue after an outage,
without overlapping runs.

New metrics distinguish transient storage errors from requests that exhaust their retries:

- `aztec.blob_client.upload_attempt_count`: storage attempts, labelled by attempt outcome.
- `aztec.blob_client.upload_request_count`: upload requests, labelled by final outcome after retries.
- `aztec.blob_client.upload_duration`: request duration in milliseconds, including retries.

All three use `aztec.blob_client.upload_type` (`blobs` or `healthcheck`) and `aztec.status` (`success` or `failure`).
A blob request counts a batch, not individual blobs. Alert on failed blob upload requests to detect possible gaps.
Retries are in memory only: exhausted uploads and uploads interrupted by a restart are not queued for backfill.

**Migration**: none.

### Static setup calls are rejected, and `TX_PUBLIC_SETUP_ALLOWLIST` entries declare a minimum setup gas ([#701](https://github.com/aztec-labs-eng/aztec-node/pull/701))

Nodes now reject two more kinds of setup call, at gossip, RPC and block building. Pending-pool migration rejects them too, but reports every setup failure as `Setup function not on allow list`:

- **Static calls.** A static call cannot write state, so in setup it can only consume gas or fail. Every static setup call is now rejected with `Static setup calls are not allowed`, whatever function it targets. Before, the static flag was not checked.
- **Too little gas for setup.** An entry can declare the most gas its function can use in setup, for any calldata the entry allows. A tx is rejected, with `Gas limits leave setup less gas than its allowed functions need`, when its gas limits leave setup less than the sum over its setup calls. The three default entries (AuthRegistry `_set_authorized` and `set_authorized`, FeeJuice `_increase_public_balance`) now carry the gas they consume. Custom entries declare it with the new `l2=N` and `da=N` flags; a dimension left out is zero, and an entry with neither has no gas requirement. The node logs a warning at startup, and when the allow list is changed at runtime, for each custom entry without them.

```
# before: only address, selector and the os/rn/cl flags were checked
TX_PUBLIC_SETUP_ALLOWLIST=I:0x1234…:0xabcd1234:os+cl=4
# after: also require txs to leave setup at least this much gas for the call
TX_PUBLIC_SETUP_ALLOWLIST=I:0x1234…:0xabcd1234:os+cl=4+l2=40000+da=64
```

The node RPC method `aztec_getAllowedPublicSetup` returns the new `minGas` field on the entries that set it.

A peer that gossips a tx failing any setup allow list check, old or new, now gets the high-tolerance penalty instead of the mid-tolerance one. The allow list is local configuration, so peers running an older version or a different allow list relay such txs honestly. It now takes several times as many such rejections before a relayer is disconnected or banned, and each still counts briefly against its gossipsub score.

Only allow list functions that cannot revert for any calldata their entry allows. A failed setup call makes the whole tx invalid, so for example a token transfer that can fail on balance or authorization is not a safe entry.

**Migration**: existing allow list strings parse as before, except that `cl=N`, like the new `l2=N` and `da=N`, takes only a plain integer from 0 to 2^32-1. Before, it read only the leading digits, so `cl=4x` meant `cl=4` and `cl=1e3` meant `cl=1`; now the node fails to start with an `Invalid allow list entry` error. For each custom entry, measure the most gas its function can use in setup, for any calldata the entry allows, and declare it with `l2=N` and `da=N`; without them, txs whose gas limits leave too little for that call are still admitted. A custom entry that targets a `#[view]` function, which only works when called statically, no longer admits any tx: remove it. Older nodes reject the `l2=` and `da=` flags with an `unknown flag` error when they read their config, so do not put them in a network config shared with nodes that have not upgraded.

### HA validators sign again with an odd `VALIDATOR_HA_MAX_STUCK_DUTIES_AGE_MS` ([#669](https://github.com/aztec-labs-eng/aztec-node/pull/669))

An HA validator caps each signer call at half of `VALIDATOR_HA_MAX_STUCK_DUTIES_AGE_MS` when that is below `VALIDATOR_SIGNER_CALL_TIMEOUT_MS`. With an odd value, half of it was a fraction of a millisecond, and every signing failed at once with a `RangeError` saying the value is out of range. The cap is now rounded down to a whole millisecond. The default, two slots, is even and was not affected.

**Migration**: none.

### Prover nodes derive the default `WS_HISTORY_RETENTION` from the proof submission window ([#727](https://github.com/aztec-labs-eng/aztec-node/pull/727))

A node that leaves `WS_HISTORY_RETENTION` unset, along with the deprecated `WS_NUM_HISTORIC_CHECKPOINTS` and `WS_NUM_HISTORIC_BLOCKS`, used to keep `rolling:64` whatever its role. A prover node now keeps `rolling:max(64, (proofSubmissionEpochs + 1) * epochDuration)` instead, read from the rollup at startup, and logs the derived value at info. Other nodes still default to `rolling:64`. A prover configured with an explicit `rolling:N` below its proof submission window still fails at startup, and `archive` and `pinned` retention are unchanged.

**Migration**: none. A prover that set `WS_HISTORY_RETENTION` only to satisfy the startup check can unset it to follow the rollup's window.

### Prover nodes reject insufficient rolling `WS_HISTORY_RETENTION` ([#714](https://github.com/aztec-labs-eng/aztec-node/pull/714))

Prover nodes previously accepted rolling world-state retention shorter than the proof submission window, which could prune checkpoints still needed for proving after another prover's proof finalized. Startup now rejects `rolling:N` when N is less than `(proofSubmissionEpochs + 1) * epochDuration`, using the rollup's on-chain parameters. Non-prover nodes and archive or pinned retention are unchanged.

**Migration**: if startup rejects your retention setting, increase `WS_HISTORY_RETENTION` to the minimum printed in the error or use `archive`. This also applies to rolling retention configured through the deprecated `WS_NUM_HISTORIC_CHECKPOINTS` and `WS_NUM_HISTORIC_BLOCKS` variables. Increasing retention does not restore history already pruned; rebuild the world-state database if required checkpoints are missing.

### Prover nodes prove epochs that an early proof already covered ([#693](https://github.com/aztec-labs-eng/aztec-node/pull/693))

A proof that lands while its epoch is still open, such as an early-withdrawal partial proof requested through `startProof`, moves the proven tip past the epoch. L1 registers that proof as non-full and still rewards a full-epoch proof from every prover until the epoch's submission window closes. Prover nodes used to schedule from the proven tip alone, so they skipped such an epoch and lost its prover reward share and activity-score increase.

Prover nodes now prove such an epoch in full while L1 holds no full-epoch proof of it from their prover id, and catch-up after a restart no longer skips it. Expect extra proving work and an extra proof submission for each epoch covered this way. A node with `PROVER_NODE_DISABLE_FULL_EPOCH_PROVING` set still proves only the epochs requested through `startProof`.

Stopping a prover node no longer waits out its checkpoints' tx gathering, which could take up to `PROVER_NODE_TX_GATHERING_TIMEOUT_MS`: a stop cancels the gathering's retries and waits between them. A request already sent to a tx source still has to settle first, so a stalled node RPC can still delay the stop. A gather cut short by a stop or a prune logs `Retrieved N out of M txs for block` at `verbose` with `aborted: true` instead of at `warn`, and its missing txs no longer count toward `aztec.tx_collector.missing_txs_count`.

**Migration**: none.

### Startup L1 logs check reads from the node's latest checkpoint ([#683](https://github.com/aztec-labs-eng/aztec-node/pull/683))

At startup the archiver asked every URL in `ETHEREUM_HOSTS` for the Rollup's deployment event, and refused to start if any URL returned nothing or an error. A node on L1 full nodes needed `ARCHIVER_SKIP_HISTORICAL_LOGS_CHECK=true` even when restored from a recent snapshot.

It now asks each URL for the event of the latest checkpoint the node already holds, and only asks for the deployment event on a node with no checkpoints yet. A URL that answers with an error, including JSON-RPC error 4444 for pruned history, now only logs a warning, since requests move past it to the next URL. Startup still fails when a URL returns an empty result from a block it holds: such a URL hides logs from sync without an error, even alongside good URLs. A full node passes as long as it keeps logs back to the node's latest checkpoint, roughly the last 12 hours with a recent snapshot.

**Migration**: none required. If you set `ARCHIVER_SKIP_HISTORICAL_LOGS_CHECK=true` only to start against full nodes or a provider that answers 4444 for old ranges, you can remove it. If startup fails naming a URL, that L1 node returns empty results for logs it has pruned: upgrade it (Reth 2.8.0 and later answer with an error, including on snapshot-synced nodes), keep the Rollup and Inbox logs with Reth's `prune.segments.receipts_log_filter` (plus the Registry on sequencers and validators, whose slasher reads its deployment logs), or remove the URL.

### Max-gas gossip rejections no longer disconnect the relayer ([#582](https://github.com/aztec-labs-eng/aztec-node/pull/582))

The gossip max-gas check measures a transaction against this node's own read of the rollup's mana limit. In the minutes after governance raises that limit, a node that has not read the raise yet rejects transactions an updated peer is relaying honestly, and each rejection cost that peer a mid-tolerance penalty — six of them disconnected it. The penalty is now high tolerance, matching the other checks that fail on stale local state.

Only reachable around a governance change to the mana limit, and nothing to configure. Lagged rejections still count briefly against a peer's gossipsub score; they no longer get it dropped or banned.

### Validators check a checkpoint's opening block fees against L1 ([#517](https://github.com/aztec-labs-eng/aztec-node/pull/517))

The block that opens a checkpoint was re-executed with the gas fees from the proposal's own header, so nothing compared those fees with L1's mana minimum before the block was stored. Validators now price that block themselves, the way the proposer does, and compare.

Two rejection reasons are new in validator logs. `gas_fees_mismatch` means the proposal's fees differ from the price this node computes. `gas_fees_unavailable` means the price could not be read before the attestation deadline. Neither is slashable, since both rest on this node's own view of L1.

A node that lacks the data waits through forced archiver syncs until the deadline rather than attesting against an approximate price, so a node with a slow or lagging L1 endpoint may now withhold attestations where it used to give them. A run of `gas_fees_unavailable` points at your L1 endpoint, not at the proposer.

### Proving jobs retry when the machine fails, not only when the circuit does ([#532](https://github.com/aztec-labs-eng/aztec-node/pull/532))

Witness generation runs `noir-execute` as a child process. A child killed by the OOM killer, a child that could not be spawned, and an OS-level file error all surfaced as plain errors, which the proving agent counted as permanent: the broker failed the job after a single attempt, that failure sank the checkpoint prover, and the node never proved the epoch. These are now classified as retryable, so `PROVER_BROKER_JOB_MAX_RETRIES` applies and any agent can pick the job up again. A genuine constraint failure is still permanent after one attempt, as before.

A prover that was losing whole epochs to memory pressure will now work through them. The memory pressure is still worth fixing — retries make it survivable, not free.

### An invalid checkpoint on L1 no longer costs the honest proposals behind it ([#527](https://github.com/aztec-labs-eng/aztec-node/pull/527), [#529](https://github.com/aztec-labs-eng/aztec-node/pull/529))

A checkpoint with invalid attestations, posted at the number an honest proposer was about to use, did two kinds of damage. Every archiver compared it against the local proposed checkpoint of that number and evicted that proposal — and every proposal after it — before getting as far as rejecting the invalid one, so the next proposer built on the wrong parent and a slot was lost. Separately, a proposer that had built without a proposed parent never invalidated the bad checkpoint, so its own proposal could not land and the cleanup fell to a later slot.

Archivers now keep a proposed checkpoint from a later slot than the L1 one, and a proposer invalidates the bad checkpoint standing in its way. Visible as slots no longer lost after someone posts a checkpoint every node rejects. Nothing to configure.

### Relayers are no longer penalized for transactions that expire at a slot boundary ([#480](https://github.com/aztec-labs-eng/aztec-node/pull/480))

A gossiped transaction is checked for expiry against the receiver's own next-slot timestamp, which advances a full slot at each boundary. A relayer a slot behind could be penalized for a transaction it had seen as valid, and repeated hits pushed honest peers past the gossip, publish and graylist thresholds. A transaction that expired within the last slot is now ignored with no penalty; one expired by more than a slot is still rejected and its sender penalized.

Expect fewer peers scored down or dropped around slot boundaries.

### A node that restarts at a new address is reachable again ([#631](https://github.com/aztec-labs-eng/aztec-node/pull/631))

Peers replace a stored ENR only when they see a higher sequence number. A node that kept its peer ID but came back at a new IP published a sequence starting from zero, so peers kept the old record, kept dialling the old address, and the node drew no inbound connections until every peer expired it. The sequence is now seeded from the wall clock, so a restart always advertises a record peers accept. Bootnodes too.

Worth knowing if you run on a scheduler that hands a rescheduled node a new address, or on a dynamic IP. Nothing to configure.
