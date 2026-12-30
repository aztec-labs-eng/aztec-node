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

### Relayers price executions with `RELAYER_EXECUTION_PRIORITY_FEE_PERCENTILE` and `RELAYER_EXECUTION_PRIORITY_FEE_BLOCK_COUNT`

The relayer and SDK use the median of the 25th-percentile tips from the last eight Ethereum blocks, with the RPC suggestion as a minimum. Settlement and collection use the RPC suggestion alone. Sequencer and prover pricing is unchanged.

**Migration**: none for default settings. To tune execution bids, use the two relayer settings above. The node-wide priority fee bumps and minimum no longer apply to relays. The node-wide total gas price limit still applies.

### Relayers skip the request format conversion after it succeeds

The relayer records completion separately for each deployment and retries an interrupted conversion on restart. Requests subsequently written by an older binary can still be read and their pending claims recovered.

**Migration**: none.

### The new `aztec_getSuggestedRelayPrices` tells apps what the price of a relay request depends on

It is a method of the public API of every node, also without a relayer. It returns the L1 block that it read and when, its base fee, the execution priority fee (`priorityFee`), the RPC suggestion for settlement (`settlementPriorityFee`), the percentile and block count (`priorityFeeSettings`), the 10th percentile of the base fees of the last 7,168 L1 blocks, and the price of AZTEC in the rollup.

- **The node only reads L1 for it when somebody asks, and at most once per L1 slot**, with four requests, however many ask. If the L1 RPC fails, it returns the last prices until they are 120 seconds old, and then an error without the URL of the RPC.
- The historical low base fee takes up to seven `eth_feeHistory` requests of 1,024 blocks, about every 3 minutes while somebody asks. A relayer in the same node uses the same ones. If the L1 RPC does not have that history, the method returns the rest, with `null` for it.

**Migration**: none.

### `fundingAccount` works with several keystore files, and also tops up the accounts of a relayer

**A `fundingAccount` in a `KEY_STORE_DIRECTORY` with several files was ignored, and now works.** So if `PUBLISHER_FUNDING_THRESHOLD` and `PUBLISHER_FUNDING_AMOUNT` are set, such a node starts to spend from that account. Each file supplies its own funding account.

With both amounts set, the node now also tops up the L1 accounts of its [relayer](#relayer_mode-adds-an-optional-relayer-role-to-the-node-which-executes-l1-calls-that-l2-contracts-pay-for), with any `RELAYER_MODE` other than `off`. An account that something other than the relayer used gets nothing, since its key may be stolen. Nothing limits what the funding account pays over time.

For all roles:

- Each funding address has a single sender across all roles. Before, a node with a validator and a prover could use the same nonce twice, and any node could repeat a top-up that was not mined yet when it restarted. Now it waits for that one, or replaces it.
- The node only sends top-ups that leave enough for their gas in the funding account. If it cannot pay for all, the lowest balances go first.
- Top-ups are off, and the node logs an error, if only one of the amounts is set, or if one is not more than 0. **With a relayer, the node does not start** in those cases.
- A validator node whose keystore only has a relayer and a `fundingAccount` does not start any more, as without the `fundingAccount`.
- In the metrics of L1 transactions, those of the funding account have `funder` in `aztec.l1_tx.scope`, and not `sequencer` or `prover`.
- `aztec.l1_publisher.funding_count` is new, with `success`, `failed` or `unaffordable` in `aztec.status`. A node with a relayer also reports `aztec.l1_publisher.funder_balance` with the scope `relayer`.

**Migration**: look for `fundingAccount` in all the files of `KEY_STORE_DIRECTORY`. Give each file a dedicated payer or repeat a shared payer. Remove both amounts to disable all top-ups. Update the dashboards that look for the transactions of the funding account by scope. Use each funding account in one node only.

### A prover node logs a warning if it ignores keys in `PROVER_PUBLISHER_PRIVATE_KEYS`

Without `PROVER_ID`, a prover node only uses the first key in `PROVER_PUBLISHER_PRIVATE_KEYS`: its address gets the rewards and sends all the proofs. That does not change, but the node said nothing about the other keys. It now logs a warning with how many it ignores.

If its relayer has the [mode](#relayer_mode-adds-an-optional-relayer-role-to-the-node-which-executes-l1-calls-that-l2-contracts-pay-for) `prove` or `both`, which needs two L1 accounts or more for the prover, the node does not start with that configuration.

**Migration**: to use all the keys, set `PROVER_ID` to the address that gets the rewards. **To keep the one that gets them now, use the address of the first key.** Or remove the other keys.

### A node does not start if its relayer or its prover cannot read what it signed before

A signed L1 transaction can be mined much later, so a relayer or a prover that forgets it can pay twice. If one of these directories of `DATA_DIRECTORY` exists and cannot be read, the node now stops with an error that says which one it is and what to do. **That includes a node with a sequencer or a validator, which does not start either.** Run those in another node if they must not depend on this.

| Role | Directories |
|---|---|
| Relayer, with any `RELAYER_MODE` other than `off` | `l1-attempt-journal`, `relayer-exposure`, `relayer-requests` |
| Prover node | `private-proof-attempts` and `l1-bundle-journal`, also after you turn off the private routes and the bundles |

The cause can be the permissions, the disk, a bad record, or a directory that another version wrote. The node changes nothing in it. Fix the cause and start the node again. **Do not delete the directory to make the node start**, since that is what makes it forget. A directory that does not exist is a first start. Problems with the L1 RPC, the private endpoints or the screening still do not stop the node, and neither does the `relayer-l1-tx-utils` directory. Without that one, only the relayer does not run. The `relayer-accounting` directory does not stop the relayer either. It only has the sums for the `aztec.relayer.window.*` metrics, which start again if you delete it.

**Restore a backup only if there is no other way, and restore all these directories from the same one.** A backup from before the last transaction that the node signed makes it forget what came later, so it can pay twice.

**Migration**: none, if the user of the node can read and write `DATA_DIRECTORY`.

### A relayer uses the default relay vault of its release if `RELAYER_VAULT_ADDRESS` is not set

A release can now name the relay vault that relayers use on a rollup. If it has one for the exact L1 chain, rollup address and rollup version of the node, a relayer works with it without `RELAYER_VAULT_ADDRESS`, and a prover in the same node records its proofs there. **This release does not have any default yet**, so a relayer still needs the setting, and the node says so when it starts without it. `RELAYER_VAULT_ADDRESS` always wins, also with a vault that the release does not know.

- **Only a relayer has a default.** It does not turn on the relayer, and a prover node without one only records its proofs in the vault that you set.
- **An empty `RELAYER_VAULT_ADDRESS` is now an error with a relayer**, and never the default. Without a relayer it still counts as unset.
- **Another release can have another default.** After the update, a relayer without the setting then works with the new vault, and no longer settles or collects what the old one owes it. Its records stay on disk, and it logs a warning with both addresses each time that it starts, if the old vault may still owe it something. To not change vaults with an update, set `RELAYER_VAULT_ADDRESS` to the one that you use. To go back for what is left, keep `DATA_DIRECTORY`, set `RELAYER_VAULT_ADDRESS` to the old one and `RELAYER_MODE` to `collect`, and wait until `aztec.relayer.settlement.is_done` has been 1 for an hour. The [README](./yarn-project/relayer/README.md#collecting-from-an-old-vault) has the steps, and what the relayer misses meanwhile. **If the node also proves, [finish with the old vault first](./yarn-project/relayer/README.md#before-you-change-the-vault)**: it pays no latency tip for a proof that the node sends after the change, unless someone settles the request before the next epoch is proven.
- The log says which vault the relayer works with and where it comes from. So does the new `vault` field of `relayer_getStatus`, with its `address` and its `source`, which is `setting` or `default`. The other fields do not change.
- In the `aztec-prover-stack` chart, `relayer.vaultAddress` is optional with the relayer on, and so is `vault_address` in `PROVER_RELAYER`. The chart rejects an empty string.

**Migration**: none if `RELAYER_VAULT_ADDRESS` has an address. If it is an empty string in a node with a relayer, set it or remove it.

### `RELAYER_VANILLA_ENABLED` and `RELAYER_ALLOWED_OXIDE_PORTALS` limit the kinds of requests that a relayer executes

An operator can now turn off each kind of relay request, in any combination, and list the Oxide portals whose withdrawals the relayer finalizes.

| Environment variable | CLI flag | Value |
|---|---|---|
| `RELAYER_VANILLA_ENABLED` | `--relayer.vanillaEnabled` | Whether to execute the requests that bring all the arguments of their call. Defaults to `true`. |
| `RELAYER_ALLOWED_OXIDE_PORTALS` | `--relayer.allowedOxidePortals` | Comma-separated L1 addresses of the Oxide portals whose withdrawals the relayer finalizes. Only matters with `RELAYER_OXIDE_ENABLED`. Allows all of them if it is not set. |

To execute only withdrawals from Oxide through some portals:

```text
RELAYER_VANILLA_ENABLED=false
RELAYER_L1_RESOLVERS_ENABLED=false
RELAYER_APP_SERVERS_ENABLED=false
RELAYER_OXIDE_ENABLED=true
RELAYER_ALLOWED_OXIDE_PORTALS=<approved-L1-portal-addresses>
```

- **The list alone is not enough for that.** The call of a request of another kind can also reach a portal, so turn off the other three.
- **An empty list is an error, and so is an entry that is not an L1 address, or the zero address.** A node with a relayer does not start with them. To allow all the portals, unset the variable.
- **It only limits executions.** What the relayer proves, settles and collects does not change, also for what it executed before with other settings. A transaction that it had already signed can still be mined. The README says how to stop it.
- `aztec.relayer.execution.rejected_count` counts what the relayer leaves out for these settings as `payload-not-allowed`, and for `RELAYER_ALLOWED_APPS` as `app-not-allowed`.
- A kind of request that a later release adds is off until the operator turns it on.
- Requests with the type of an L1 resolver, an app server or Oxide are now left out while that type is off, also if they ask for no arguments. The `aztec` packages do not make such requests.

The [README of the relayer](./yarn-project/relayer/README.md#which-requests) has the details.

**Migration**: none. Nothing else changes unless they are set.

### `RELAYER_ALLOWED_HTTP_HOSTS` limits the servers of apps that a relayer sends requests to

By default, a relayer that executes requests sends HTTPS requests to URLs that apps and L1 contracts choose. `RELAYER_APP_SERVERS_ENABLED`, `RELAYER_CCIP_READ_ENABLED` and `RELAYER_OXIDE_ENABLED` turn them off. An operator can now list the hosts that those requests can go to. Another host does not even get a DNS query. Without the list, all the hosts on the public Internet are allowed.

| Environment variable | CLI flag | Value |
|---|---|---|
| `RELAYER_ALLOWED_HTTP_HOSTS` | `--relayer.allowedHttpHosts` | Comma-separated DNS names, such as `quotes.example.com,fleet.example.org`. Each one is exact: the names under it are not included, and there are no wildcards. Allows all of them if it is not set. |

**An empty list is an error, and so is an IP address, a URL, a port or a wildcard.** A node with a relayer does not start with them, so unset the variable to allow all the hosts. The list does not turn on those requests if they are off, and it does not apply to the L1 RPC, the private endpoint or any other server of the operator. A relay request that names another host is left out, with a verbose log. If an L1 contract names it as a gateway, `aztec.relayer.outbound.request_count` counts it with a new `aztec.status`, `host-not-allowed`. The [README of the relayer](./yarn-project/relayer/README.md#which-hosts) has the details.

**Migration**: none. Nothing changes unless it is set.

### `RELAYER_ALLOWED_APPS` and `PROVER_LATENCY_TIPS_ALLOWED_APPS` limit the L2 apps that a relayer works for

An operator can now list the L2 apps whose relay requests the relayer executes, and the ones whose latency tips can pay for a proof of part of an epoch. Without the lists, all the apps are allowed, as before.

| Environment variable | CLI flag | Value |
|---|---|---|
| `RELAYER_ALLOWED_APPS` | `--relayer.allowedApps` | Comma-separated addresses of L2 apps. The relayer ignores the requests of others. Allows all of them if it is not set. |
| `PROVER_LATENCY_TIPS_ALLOWED_APPS` | `--relayer.proverLatencyTipsAllowedApps` | Comma-separated addresses of L2 apps. Only matters with the modes `prove` and `both`. Defaults to `RELAYER_ALLOWED_APPS`. |

**An empty list is an error, and so is an entry that is not a whole L2 address.** A node with a relayer does not start with a variable that is set to an empty string, so unset it to allow all the apps. An app that leaves the list gets no more executions. The relayer still settles and collects what it is owed for it. The proofs that the node has to make do not change. The [README of the relayer](./yarn-project/relayer/README.md#which-apps) has the details.

**Migration**: none. Nothing changes unless one of them is set.

### `RELAYER_EXECUTION_TIMING` and `RELAYER_EXECUTION_TIMING_BY_APP` execute relay requests before their checkpoint is on L1, up to `RELAYER_MAX_IN_FLIGHT_WEI`

By default, the relayer executes a request that needs no proof once its L2 block is in a checkpoint on L1. It can do so earlier, and then **others can make it lose money**:

- With `l2-block`, once an L2 block has the request. A proposer can send a block with a request for its own call to the other nodes, and never publish its checkpoint.
- With `mempool`, also while its L2 transaction is in the mempool. The transaction may never be in a block, or do something else there. Anyone can do that on purpose, with new accounts and apps each time.

| Environment variable | CLI flag | Value |
|---|---|---|
| `RELAYER_EXECUTION_TIMING` | `--relayer.executionTiming` | `l1-checkpoint`, `l2-block` or `mempool`. Defaults to `l1-checkpoint`. |
| `RELAYER_EXECUTION_TIMING_BY_APP` | `--relayer.executionTimingByApp` | Another timing for some L2 apps, as comma-separated `<address>:<timing>` pairs. An empty list, an app that is there twice and a wrong entry are errors. Not set by default. |
| `RELAYER_MAX_IN_FLIGHT_WEI` | `--relayer.maxInFlightWei` | Most that the node can have committed at once to executions, with any timing, and to [partial proofs](#partial-proofs-count-in-relayer_max_in_flight_wei), in wei. Defaults to `200000000000000000`, which is 0.2 ETH, and has to be above 0. The relayer warns once about each execution that does not fit by itself. |

So you can take that risk only for the apps that you trust, such as with `RELAYER_EXECUTION_TIMING_BY_APP=<address>:mempool`. The timing does not allow an app that is not in `RELAYER_ALLOWED_APPS`, and does not skip the proof that a request needs. All the apps share the limit. The [README of the relayer](./yarn-project/relayer/README.md#a-timing-for-each-app) has the details.

An execution counts at the most that it can cost, from before it is signed until no transaction with its nonce can be mined. Once it is mined it counts at what it did cost, until its request is proven on L1, or until no L2 block can have the request any more. Then that part of the limit is available again by itself, without a restart or a final L1 block. An L1 reorg can bring it back. When the limit is reached, requests wait.

**It does not limit what the relayer can lose over time**, since what a call that reverted cost is available again once its request is proven. Watch the balances of its accounts too. No timing makes the payment certain before the proof: if an epoch is not proven in time, all its executions lose their payment at once. So the limit is for `l1-checkpoint` too.

The record is in a new directory of `DATA_DIRECTORY`, `relayer-exposure`. Do not delete it nor restore it from an old copy. It is for one L1 chain, and the relayer does not start with the record of another one. The limit is per data directory, so two nodes with the same accounts have one each.

#### Partial proofs count in `RELAYER_MAX_IN_FLIGHT_WEI`

The proofs of part of an epoch that the node sends share the limit with the executions, whether latency tips pay for them, [exits](#exits-can-pay-for-proofs-experimental) do, or you ask for them with `startProof`. **So the limit applies to a node with `RELAYER_MODE=prove` too.** Each one counts with the most that it can cost, until an L1 block uses its nonce. One that does not fit waits, and the log says why. The ordinary proofs of full epochs, the settlements and the collections do not count and never wait for it.

**The default of 0.2 ETH has no room for a proof with a maximum fee above about 57 gwei**, since a proof can use 3,500,000 gas. Set the limit to that gas at the highest fee that you accept, plus what the executions need. A prover node without a relayer has no limit.

The metrics `aztec.relayer.in_flight.*` say how much is committed, and `aztec.relayer.snapshot_valid` if that is up to date. The [README of the relayer](./yarn-project/relayer/README.md#what-the-relayer-has-in-flight) has the details.

**Migration**: none, unless you ran an unreleased version with `RELAYER_MAX_EXPOSURE_WEI` or `RELAYER_EXPOSURE_REFILL_ID`. Those do not exist any more, and a node does not start while one of them is set, also without a relayer:

1. Set `RELAYER_MAX_IN_FLIGHT_WEI`, if you want something other than its default. The old amount works, but it means something else: it limited all that could ever be lost until a refill, and the new one only what is committed at once.
2. Remove the two old variables, or their flags `--relayer.relayerMaxExposureWei` and `--relayer.relayerExposureRefillId`.
3. Keep the data directory. What is still open there goes on counting, and what was lost stops counting once its request is proven or can no longer be included.
4. Replace the metrics `aztec.relayer.exposure.amount` and `aztec.relayer.exposure.outcome_count` in dashboards and alerts with `aztec.relayer.in_flight.*`. Nothing replaces the status `lost`. `aztec.relayer.execution.outcome_count` and `aztec.relayer.execution.cost` have the reverts and what they cost.

### `PROVER_NODE_SAME_BLOCK_PUBLISH` offers a proof in the block of its last checkpoint (experimental)

A prover node can now offer a proof before L1 has the last checkpoint that it proves. It looks for the signed proposal of that checkpoint in the pending block of its L1 RPC, and offers the proposal and the proof to L1 builders as one private bundle, in that order. It is off by default. **It was never tried with a real builder.**

| Environment variable | CLI flag | Value |
|---|---|---|
| `PROVER_NODE_SAME_BLOCK_PUBLISH` | `--proverNode.proverNodeSameBlockPublish` | `on` or `off`. Defaults to `off`. With `on`, the node does not start without `PROVER_NODE_EARLY_BLOCK_PROVING`, `DATA_DIRECTORY`, `PROVER_NODE_FAST_PROOF_ROUTE=builders`, and an L1 builder with the `proof` and `proposal` uses. Does nothing without a relayer with the mode `prove` or `both` |

This is only for proofs that latency tips pay for. The proofs that the node has to send are sent as before. The L1 RPC has to give its pending block and `eth_getRawTransactionByHash` with the blobs, which many do not. Without them nothing is offered early. The first checkpoint of each epoch is never offered early either, since the node does not prove it before L1 has it. Each proof is offered once this way. If it does not land, it goes on as usual once L1 has the checkpoint.

With a relayer in the same node, the modes `prove` and `both` then also ask for proofs that end at that checkpoint, and with the mode `both` the bundle can have executions after the proof, also of requests in that checkpoint. With the default `RELAYER_EXECUTION_TIMING`, those only count if their app asked for the proof of their block with the `REQUIRE_PROVEN` flag. The executions need builders with the `joint` use too. The proof and the executions are priced with the price of AZTEC that the proposal leaves.

**Migration**: none. Nothing changes unless you set it to `on`.

### `PROVER_NODE_PROOF_ROUTE` and `PROVER_NODE_FAST_PROOF_ROUTE` offer proofs to a private RPC or to L1 builders (experimental)

A prover node can now offer each proof to private endpoints instead of its L1 RPC, so that others do not see it in the public pool. There is one route for the proofs that the node has to send, which are those of full epochs and the ones that you ask for with `prover_startProof`, and another for those that only latency tips pay for. Each offer is for the next L1 block. If that block does not have the proof, the node offers it again for the one after it, with the same account and nonce and the fees of that moment, until L1 has the proof, it is of no more use, or its window closes. It does not change the contract that proofs go to. **It was never tried with a real endpoint.**

**By default, the proofs that the node has to send go through its L1 RPC, as before, and those that latency tips pay for go to Flashbots Protect.** The latter only exist with a relayer with the mode `prove` or `both`, so nothing changes for a prover without one. With a relayer that executes requests, any proof can go first [with executions](#relayer_proof_bundles_enabled-offers-each-proof-to-l1-builders-with-the-relay-requests-that-wait-for-it-experimental) to L1 builders, and waits up to 4 seconds for them.

| Environment variable | CLI flag | Value |
|---|---|---|
| `PROVER_NODE_PROOF_ROUTE` | `--proverNode.proverNodeProofRoute` | For the proofs that the node has to send: `public` for its L1 RPC, `protect` for `PROVER_NODE_PRIVATE_RPC_URL`, or `builders` for the [L1 builders](#relayer_proof_bundles_enabled-offers-each-proof-to-l1-builders-with-the-relay-requests-that-wait-for-it-experimental) with the `proof` use. Defaults to `public`. The others need `DATA_DIRECTORY`, and a prover that publishes its proofs. |
| `PROVER_NODE_FAST_PROOF_ROUTE` | `--proverNode.proverNodeFastProofRoute` | The same for the proofs that latency tips pay for. Defaults to `protect`. Does nothing if the relayer does not ask for them. |
| `PROVER_NODE_PRIVATE_RPC_URL` | `--proverNode.proverNodePrivateRpcUrl` | URL with the API of Flashbots Protect. Defaults to the relay of Flashbots on mainnet and Sepolia. On other L1 chains, the route `protect` needs it, and so do the modes `prove` and `both` unless you set `PROVER_NODE_FAST_PROOF_ROUTE`. Refused if both routes are set to something else. Can hold credentials. |
| `PROVER_NODE_PRIVATE_RPC_FAST` | `--proverNode.proverNodePrivateRpcFast` | Whether to ask it for the fast mode, which shares each proof with all registered builders and with searchers in secure enclaves. Defaults to `true`. |
| `PROVER_NODE_FULL_PROOF_PUBLIC_AFTER_BLOCKS` | `--proverNode.proverNodeFullProofPublicAfterBlocks` | L1 blocks that go by before the proof of a full epoch that was only offered in private goes to the public pool, from 1. Defaults to `6`. Also for the proofs that went in a bundle with executions. |

**Of the proofs with a private route, only that of a full epoch goes to the public pool in the end**: after `PROVER_NODE_FULL_PROOF_PUBLIC_AFTER_BLOCKS` L1 blocks without it, or when only 2 minutes are left before its deadline. It then goes alone, with higher fees, and stays there. **No other one ever does**: neither one that only latency tips pay for, nor one of part of an epoch that you ask for with `prover_startProof`. If your endpoints do not work until its deadline, that proof is lost.

A transaction that reverts still pays for its gas. A proof that the node has to send fails after 3 of them, and one that only latency tips pay for is not offered again after 1.

Each offer is recorded in `DATA_DIRECTORY`, and there is only one for each L1 block, also after a restart or if you change the route. Until something uses its nonce, the account of a proof that only latency tips pay for sends no other proof like that, except those of the same epoch, which replace it. So give the prover three accounts or more. In the `aztec-prover-stack` chart, `PROVER_NODE_PRIVATE_RPC_URL` has to be in a Kubernetes Secret.

The requests to `PROVER_NODE_PRIVATE_RPC_URL` are signed with the same key as those of the relayer: `RELAYER_PRIVATE_RPC_AUTH_KEY`, or the one that the node keeps in the `relayer-private-rpc-key` file of `DATA_DIRECTORY`. When the node starts, its log says where each kind of proof goes, and which of these settings do nothing.

**Migration**: none, unless you ran an unreleased version. Change `PROVER_NODE_PROOF_ROUTE=ordinary` to `public`, and remove `PROVER_NODE_DISCRETIONARY_FALLBACK`. A node does not start with either. `PROVER_NODE_PROOF_ROUTE` is no longer for the proofs that latency tips pay for, so set `PROVER_NODE_FAST_PROOF_ROUTE` too if you do not want those to go to Flashbots.

### `RELAYER_PROOF_BUNDLES_ENABLED` offers each proof to L1 builders with the relay requests that wait for it (experimental)

A node that runs both a prover and a relayer that executes requests now tries to put a proof and up to 8 executions that need it in the same L1 block, instead of one block apart. It offers all the transactions for the next L1 block to one or more builders, as a private bundle, to all of them at the same time. If that block does not have the proof, the prover makes another bundle for the one after it, with the same account and nonce. If it has the proof without some of the executions, the relayer executes those requests afterwards. Each execution needs an account of the relayer of its own, so more accounts in `RELAYER_PUBLISHER_PRIVATE_KEYS` allow for more of them. **It was never tried with a real builder.**

**It is on by itself if the node has a builder for it, which on Ethereum mainnet needs no setting.** Set `RELAYER_PROOF_BUNDLES_ENABLED` to `false` to send proofs and executions apart.

**All proofs then wait up to 4 seconds for the relayer to prepare the executions, also those that the node has to send**, and go with the ones that are signed. With `PROVER_NODE_PROOF_ROUTE=public`, the default, a proof that gets none goes to the public pool after that wait. The proof of a full epoch does not wait in the last 2 minutes of its window. Set `PROVER_NODE_MAX_EXIT_PLANNING_MS` to `0` to have no wait.

| Environment variable | CLI flag | Value |
|---|---|---|
| `RELAYER_PROOF_BUNDLES_ENABLED` | `--relayer.proofBundlesEnabled` | Whether to offer these bundles. Not set by default, which offers them if the node can. They need `ENABLE_PROVER_NODE` in the same node, a prover that publishes its proofs, and a builder with the `joint` use, which can be a default one on Ethereum mainnet, and do not work with `RELAYER_SCREENING_METHOD=trace`. With `true`, the node does not start if something of that is missing. Only matters with the modes `execute` and `both`. |
| `RELAYER_BUNDLE_SIMULATION_MAX_GAS` | `--relayer.bundleSimulationMaxGas` | Most gas that the relayer asks the L1 RPC to simulate at once: the gas limits of the proof and of the executions after it. Defaults to `50000000`, which is what Geth takes. **If your L1 RPC takes less** (`--rpc.gascap` in Geth), set this to its limit, or the simulations fail and the proofs go without executions. If your proofs alone need more, there are no executions either, and the relayer logs a warning. |
| `PROVER_NODE_MAX_EXIT_PLANNING_MS` | `--proverNode.proverNodeMaxExitPlanningMs` | Most time that a proof waits for executions, in milliseconds, from 0 to 4000. Defaults to `4000`. |
| `PROVER_NODE_DISPATCH_LEAD_MS` | `--proverNode.proverNodeDispatchLeadMs` | Time before the next L1 block at which that wait ends in any case, in milliseconds. More than 0, and less than an L1 slot. Defaults to `2000`. It only limits the wait: a proof that is ready is offered at once for the next block, however little time is left before it. |

These environment variables have the builders. They have no CLI flags, since their names have the IDs that you choose. The node does not start if a required one is missing, if one is misspelled, or if two builders are on the same server. The list alone sends nothing.

**On Ethereum mainnet you do not need them.** If `L1_BUILDER_IDS` is not set, the bundles go to all the builders that the release knows: Titan, BuilderNet, Quasar, Bombora and Eureka.

- **All of them see each proof and execution before L1 has it**, signed and with their accounts, whether or not they build the block. You trust each one not to show them, copy them or keep them to mine them later. To trust fewer, list yours in `L1_BUILDER_IDS`, which replaces all the defaults, also with only one. With an empty `L1_BUILDER_IDS` there are no bundles.
- They never get a proof alone. The route `builders` for proofs needs a list.
- On any other chain there are no defaults. If the defaults get something, the node does not start if its L1 RPC is not on the chain of `L1_CHAIN_ID`.
- The node creates a key for each builder without one, also in your list, to sign the requests, in the `relayer-builder-key-*` files of `DATA_DIRECTORY`. The builders know the node by them, so keep them. If `DATA_DIRECTORY` does not last, [set the key by hand](./yarn-project/ethereum/src/private_bundles/README.md#keys).
- **The refunds of BuilderNet go to the payee of the relayer**, since each bundle for it names the payee in `refundIdentity`. No other builder gets that field. Without a relayer, as with the route `builders` in a prover alone, they go to the address of the key that signs the requests: [back it up](./yarn-project/ethereum/src/private_bundles/README.md#refunds).

The [README](./yarn-project/ethereum/src/private_bundles/README.md#default-builders) has their endpoints and documentation.

| Environment variable | Value |
|---|---|
| `L1_BUILDER_IDS` | Comma-separated IDs that you choose for the builders, such as `BUILDERNET`. In capital letters, digits and underscores. They are the only thing about a builder in the logs |
| `L1_BUILDER_<ID>_URL` | Required. URL of its endpoint, which has to support `eth_sendBundle` as BuilderNet documents it. Cannot be on the same server as one of the `ETHEREUM_HOSTS` or `ETHEREUM_DEBUG_HOSTS`. Can hold credentials |
| `L1_BUILDER_<ID>_AUTH_KEY` | A private key that no account of the node has. It only signs the requests to the builder, and needs no ETH. The node creates and keeps one if it is not set |
| `L1_BUILDER_<ID>_USES` | Required. What the builder can get, separated by commas: `joint` for proofs with exits, `proof` for a proof alone, `exit` for an exit alone, `proposal` for the checkpoint proposal that a proof needs, `guarded` for [proofs that only pay with their exits](#exits-can-pay-for-proofs-experimental). `exit` needs [`RELAYER_EXECUTION_ROUTE=builders`](#relayer_execution_routebuilders-sends-executions-to-l1-builders-experimental). `proposal` only has an effect with [`PROVER_NODE_SAME_BLOCK_PUBLISH`](#prover_node_same_block_publish-offers-a-proof-in-the-block-of-its-last-checkpoint-experimental). `proof` needs the route `builders` in [`PROVER_NODE_PROOF_ROUTE` or `PROVER_NODE_FAST_PROOF_ROUTE`](#prover_node_proof_route-and-prover_node_fast_proof_route-offer-proofs-to-a-private-rpc-or-to-l1-builders-experimental) |
| `L1_BUILDER_<ID>_DROPPING_TX_HASHES` | Whether the builder supports `droppingTxHashes`, to leave out an exit that fails. `false` by default. `joint` and `proposal` need it. The relay of Flashbots does not support it |
| `L1_BUILDER_<ID>_BLOBS` | Whether the builder takes blob transactions with their blobs. `false` by default. `proposal` needs it |

The proof of a full epoch goes alone to the public pool after `PROVER_NODE_FULL_PROOF_PUBLIC_AFTER_BLOCKS` L1 blocks without it, 6 by default, or when only 2 minutes are left before its deadline, and with higher fees. A proof without executions goes by its route, `PROVER_NODE_PROOF_ROUTE` or `PROVER_NODE_FAST_PROOF_ROUTE`. A builder that keeps an execution and mines it before its proof makes the relayer pay for one transaction that reverts. The prover keeps its attempts in two new directories of `DATA_DIRECTORY`, `private-proof-attempts` and `l1-bundle-journal`. Keep them when you move or resync the node, and also if you turn the bundles off: the prover still reads them, so that its next proofs replace what a builder could have. After a bundle that misses and whose proof nobody needs any more, one account of the prover sends no optional proofs, except a longer one of the same epoch, until the next proof that the node has to send.

The metrics `aztec.prover_node.private_proof_attempt.count`, `aztec.relayer.exit_plan.count` and `aztec.l1_builder.offer_count` say how it goes. The last one counts what each builder answered, by its ID, with the reason of its errors in `aztec.reason`: `replacement-fee`, `nonce` or `other`. In the `aztec-prover-stack` chart, the URLs and the keys of the builders have to be in a Kubernetes Secret.

**Migration**: none, unless you ran an unreleased version. Remove `RELAYER_PROOF_BUNDLES_MIN_WINDOW_SHARE`, since a node does not start with it. If you had `RELAYER_PROOF_BUNDLES_ENABLED` unset to not have bundles, set it to `false`.

### `RELAYER_EXECUTION_ROUTE=builders` sends executions to L1 builders (experimental)

The relayer can now send each execution straight to one or more L1 builders, to all of them at the same time, and not through Flashbots Protect. It works without a prover. Each transaction is only for the next L1 block. If it is not there, the relayer signs another one for the block after it, with the same account and nonce. **It was never tried with a real builder.**

- The executions go to the builders in `L1_BUILDER_IDS` with `exit` in their `L1_BUILDER_<ID>_USES`, and to nobody else.
- **On Ethereum mainnet, without `L1_BUILDER_IDS`, they go to all the builders that the release knows**: Titan, BuilderNet, Quasar, Bombora and Eureka. All five then see every execution before L1 has it, signed, whether or not they build the block. You trust each one not to copy it, show it or keep it to mine it later. To trust fewer, list yours in `L1_BUILDER_IDS`, which replaces all the defaults.
- The keys for the default builders are in `DATA_DIRECTORY`, and the node does not start if its L1 RPC is on another chain, as with [`RELAYER_PROOF_BUNDLES_ENABLED`](#relayer_proof_bundles_enabled-offers-each-proof-to-l1-builders-with-the-relay-requests-that-wait-for-it-experimental).
- `RELAYER_PRIVATE_RPC_URL`, `RELAYER_PRIVATE_RPC_FAST` and `RELAYER_PRIVATE_RPC_MAX_BLOCKS` are only for the `protect` route, and errors with this one.

**Migration**: none. The default is still `protect`.

### `node.node.relayer` runs the relayer in the `aztec-prover-stack` chart, and `node.node.oxideSidecar` is deprecated

The Helm chart of the prover can now turn on the relayer of the prover node, with its `mode` and with the L1 accounts of the relayer from the mnemonic of the prover node. In the Terraform module, the variable is `PROVER_RELAYER`. Both are off by default, and then the chart renders what it did before.

The scheduler of the relayer replaces the Oxide sidecar, which still works and will be removed in a later release. The modes `prove` and `both` turn the scheduler on. **Only one of them can be on**: the chart does not render with both, nor with the scheduler and `PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS`. It also rejects `RELAYER_*` variables in `node.node.env` and `global.aztecEnv`, since it does not check them there.

The mnemonic can also come from a Kubernetes Secret that already exists, with its name in `node.node.secret.mnemonicSecretName`, so that it is not in the values of the release.

**Migration**: none unless you use `node.node.oxideSidecar` or set `RELAYER_*` variables in `node.node.env` or `global.aztecEnv` of this chart. Move those variables to `node.node.relayer`. To replace the sidecar, turn it off and set `node.node.relayer` in the same change, once your network has a relay vault. The pending jobs of the sidecar are not migrated. The [README of the chart](./spartan/aztec-prover-stack/README.md#switch-from-the-oxide-sidecar-to-the-scheduler) has the steps.

### `RELAYER_MODE=prove` proves part of an epoch when latency tips pay for it

A node that runs both a relayer and a prover can now prove the first checkpoints of an epoch before the epoch ends, when the latency tips of relay requests are worth more than the L1 transactions. The modes `prove` and `both` of the relayer do it, and without them the prover works as before. The proofs of whole epochs and those of `prover_startProof` always go first, for the agents and for the L1 accounts.

| Environment variable | CLI flag | Value |
|---|---|---|
| `RELAYER_PARTIAL_PROOFS_MIN_PROFIT_WEI` | `--relayer.partialProofsMinProfitWei` | Least that a proof has to earn after the most that its L1 transactions can cost, in wei. Does not include the work of the prover, so choose one that pays for it. Defaults to `0`. |
| `RELAYER_PARTIAL_PROOFS_PROVING_TIME_S` | `--relayer.partialProofsProvingTimeS` | Time that your prover takes for a proof, in seconds. Tips with an earlier deadline do not count. Defaults to `1800`. |
| `RELAYER_PARTIAL_PROOFS_EXITS` | `--relayer.partialProofsExits` | `measure` to log and count the executions that more of these proofs would make possible, and what became of them, in the metrics `aztec.relayer.proof_exit.*`. It does not start any proof for them. `guarded` lets those executions pay for proofs, as [below](#exits-can-pay-for-proofs-experimental). Only matters with the mode `both`. Defaults to `off`. |
| `RELAYER_PARTIAL_PROOFS_EXIT_SHARE` | `--relayer.partialProofsExitShare` | How much of what those executions are worth counts to start a proof, above 0 and at most 1. Required with `RELAYER_PARTIAL_PROOFS_EXITS=guarded`, without a default. |

**The prover needs two publisher accounts or more**, with enough ETH for a proof each, because one always stays free for the other proofs. With `PROVER_PUBLISHER_PRIVATE_KEYS`, that also takes `PROVER_ID`. **The node does not start** with a single account, without `ENABLE_PROVER_NODE`, with a prover that is not in `RELAYER_PROVER_IDS`, or with settings that would keep the prover from earning tips: `PROVER_NODE_DISABLE_PROOF_PUBLISH`, `PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS`, or `PROVER_NODE_MAX_PENDING_JOBS` set to 1. It also needs the proof forwarder of the vault, which [records the proofs](#a-prover-node-with-relayer_vault_address-records-its-proofs-in-that-relay-vault). While proofs go straight to the rollup, the relayer logs a warning and asks for nothing, since no tip would be paid. The forwarder has to be the one of this version, which can make the transaction of such a proof fail if it does not add the checkpoints that pay for it. Deploy it again if yours is of an earlier build.

**If the proving broker runs apart from the prover node, update the broker first.** An older one does not keep the jobs of these proofs behind the others, so they can delay the proofs that the node has to send.

A proof that someone else beats in the last moment still pays for a transaction that fails, but not for its verification. There can be several of these proofs at once, each of which has to pay with the tips that the others do not win before. Nothing limits how many there are per epoch, but their jobs only take agents that have nothing else to do.

With `RELAYER_SCREENING_LIST_FILE` or `RELAYER_SCREENING_URL`, the tips of requests with a call count like the others. **If an address that you refuse executes such a request, the relayer does not settle it**, so you only get the tip that paid for the proof once somebody else does.

The relayer checks each proof on every L1 block, and gives up one that has not paid for 5 blocks in a row, whatever the reason. It is never sent while it does not pay. It ends at once if L1 already has its checkpoints, if they change, or if the time to prove the epoch is over. With the public route, it also ends at once if its pending transaction does not pay any more at the cost it was signed with, and the prover cancels that transaction.

#### Exits can pay for proofs (experimental)

With `RELAYER_PARTIAL_PROOFS_EXITS=guarded`, a proof that latency tips do not pay for can start if the executions that it makes possible pay for the rest, also if they could wait for a later proof. It only goes in a private bundle with them, and with a last transaction that fails if they did not pay. **L1 does not take the proof back if a builder includes it without the rest**, so you have to trust the builder with the whole cost. It needs:

- The submission guard of your vault on L1. Anyone can deploy it with `aztec relay-contracts deploy-guard`.
- An L1 builder with `guarded` in its `L1_BUILDER_<ID>_USES`. No default builder has it.
- `RELAYER_PARTIAL_PROOFS_EXIT_SHARE`.
- Prover accounts without code, such as from an EIP-7702 delegation.
- Enough `RELAYER_MAX_IN_FLIGHT_WEI`. The proof, its check and its executions count there together, which **can be more than the default of 0.2 ETH**, and the other executions and partial proofs share that limit.

If L1 ever has only a part of such a bundle, also because of a reorg, the node logs an error with the transaction and its block. It offers no other one until you start it once with `RELAYER_PARTIAL_PROOFS_EXITS` set to `off` or `measure`.

The metrics `aztec.relayer.partial_proof.started_count`, `ended_count` and `expected_income` say how they go, with `latency_tips` or `exits` in `aztec.reason` for what pays for them. In `ended_count`, `aztec.status` is `published`, `unprofitable`, `superseded`, `replaced` or `failed`. **If you ran an earlier build of this feature**, `unprofitable` takes the place of `tips` and `gas`, and a proof whose checkpoints L1 already has counts as `superseded`, so update the panels and alerts that use those. The jobs of `prover_getJobs` have a new optional field: `isDiscretionary`, which is `true` for them.

**Migration**: nothing changes unless `RELAYER_MODE` is `prove` or `both`. Before you set it, update the proving broker to this version.

### A relayer in a node that also proves looks up arguments before the proof lands

Relay requests whose arguments come from a server or from an Oxide enclave now have them ready when their proof is on L1, if the prover is in the same node. Nothing is executed before the proof. The servers get the same number of requests as before at most, and some of them earlier. With `RELAYER_PROOF_BUNDLES_ENABLED`, the servers of apps are asked while the prover makes the last part of the proof, so that those requests can go in the same block. A relayer without a prover in its node does not change.

New metrics: `aztec.relayer.lookup.at_proof_count` says how many lookups were `ready`, `running` or `missing` when the proof landed, and the histograms `aztec.relayer.proof.wait` and `aztec.relayer.execution.proof_delay` have the L1 blocks from a checkpoint to its proof and from there to the execution. `aztec.relayer.outbound.request_count` has a new `aztec.status`, `preempted`, for early requests that gave their place to another.

**Migration**: none. There is no setting for this.

### A prover node follows a proof that its L1 RPC never answered to

If none of the L1 RPCs of a prover node answers when it sends a proof, one of them can still have the transaction. The node now logs a warning that starts with `No L1 node answered to tx`, and follows that transaction, and replaces it if it does not land. Before, it counted as a failure, so the node could give up a proof that was on its way.

**Migration**: none.

### `prover_getJobs` returns the range of checkpoints that each job proves

Each job in the answer of the `prover_getJobs` admin JSON-RPC method can now also have `kind`, which is `full` or `partial`, `fromCheckpoint`, `toCheckpoint` and `endArchiveRoot`, the root of the archive after the last of those checkpoints. They are optional, and `aztec prover get-jobs` prints them too.

**Migration**: none. Clients of earlier versions ignore the new fields, and the new client accepts answers without them.

### A prover node with `RELAYER_VAULT_ADDRESS` records its proofs in that relay vault

A relay vault pays latency tips to a prover only if it learns of its proof before the next epoch is proven. If `RELAYER_VAULT_ADDRESS` is set, a prover node now sends its proofs through the `RelayProofForwarder` of that vault, which submits each one to the rollup and records it in the vault in the same transaction. This does not need the relayer role. The node computes the address of the forwarder from the vault, and first checks its code, its rollup and its vault. **Without `RELAYER_VAULT_ADDRESS`, nothing changes.**

| Environment variable | CLI flag | Value |
|---|---|---|
| `PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS` | `--proverNode.relayProofForwarderAddress` | Optional. Address of another `RelayProofForwarder` to use instead, also without `RELAYER_VAULT_ADDRESS`. The node then cannot check its vault, and logs which one it is. |

`PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS`, which the Oxide sidecar uses, works as before and wins over both. Proofs are then not recorded. Set it to the address of the rollup to not use a forwarder.

**The accounts of the prover pay for the record.** It adds about 65,000 gas to a proof, or 155,000 with the gas costs of Amsterdam. The gas limit goes up by about 455,000 with the default `L1_GAS_LIMIT_BUFFER_PERCENTAGE`, so keep more ETH in those accounts: for a proof to be recorded, its account needs 25% more than that limit can cost.

**A proof never waits for the forwarder.** It goes straight to the rollup if the forwarder is not deployed, fails a check or the estimate of its gas, or if the account does not have enough ETH for it. The node logs why, and checks the forwarder again every minute and before each proof. A proof that goes straight to the rollup, or that the vault fails to record, can lose its latency tips: the node logs a warning, and nothing sends another transaction to record it. Anyone can still call `recordProvenCheckpoint` of the vault until a later epoch is proven.

**A transaction that succeeds without a proof no longer counts as published**, also with `PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS` and in private bundles. The receipt needs the `L2ProofVerified` event of the rollup for that proof. Without it, the node logs an error that starts with `No proof in the rollup`, and sends the proof straight to the rollup, unless it is one that only latency tips paid for. If you see that error more than once, check the address of the submission target.

**Without the relayer**, the `aztec-prover-stack` chart also gives the prover `relayer.vaultAddress` and `relayer.proofForwarderAddress`, or `vault_address` and `proof_forwarder_address` of `PROVER_RELAYER`, if they are set.

**Migration**: if you set `RELAYER_VAULT_ADDRESS` in a prover node, check that the forwarder is deployed before you update. `aztec relay-contracts deploy-forwarder`, with the manifest of the vault, deploys it from any account, or finds it if it is there, and prints its address. `aztec relay-contracts verify` then checks it. Once the node runs, look for `Sending proofs through the relay proof forwarder` in its log.

Builds from before this change could also record proofs from the accounts of the relayer, with `RELAYER_RECORD_PROOFS`, `--relayer.relayerRecordProofs`, `recordProofs` in the `aztec-prover-stack` chart and `record_proofs` in `PROVER_RELAYER`. None of these exists now, and those accounts no longer spend anything on that. Remove them: the node ignores the variable and Terraform its field, but the node does not start with the flag, and the chart rejects its setting. A relayer that collects the tips of a prover in another node needs that prover to use the forwarder. Keep the `l1-attempt-journal` directory as it is.

### `RELAYER_MODE` adds an optional relayer role to the node, which executes L1 calls that L2 contracts pay for

A node can now run a relayer, which finds the relay requests of the L2 chain and sends an L1 transaction for each one that earns enough. The role is off by default, and works on any full node, with or without a validator or prover. **It spends the ETH of its accounts, and collects the AZTEC that the vault owes it later**, when it is worth 0.1 ETH or after a week, and gas is cheap, so keep the relayer and its data directory until it has collected everything. It keeps the executions that it may be owed above the limits of its store, and stops taking new work meanwhile. Latency tips take at most half of the store, the highest first, and `relayer_collectPending` finds the others again. It also remembers the payees and provers that it had, and still collects for them if you change them.

`RELAYER_MODE` alone says what it does. No key, amount, URL or vault starts any work by itself:

| Mode | Executes requests | [Asks for proofs that latency tips pay for](#relayer_modeprove-proves-part-of-an-epoch-when-latency-tips-pay-for-it) | Settles and collects |
|---|---|---|---|
| `off`, the default | No | No | No |
| `execute` | Yes | No | Yes |
| `prove` | No | Yes | Yes |
| `both` | Yes | Yes | Yes |
| `collect` | No | No | Yes |

To stop some of the work, change only the mode. The settings of the work that it does not have do nothing, and the log lists them when the node starts.

| Environment variable | CLI flag | Value |
|---|---|---|
| `RELAYER_MODE` | `--relayer.mode` | `off`, `execute`, `prove`, `both` or `collect`. Defaults to `off`. |
| `RELAYER_VAULT_ADDRESS` | `--relayer.vaultAddress` | L1 address of the relay vault. Required, unless the release has [a default](#a-relayer-uses-the-default-relay-vault-of-its-release-if-relayer_vault_address-is-not-set) for the rollup. The node warns if it knows others. Check it first with `aztec relay-contracts verify`. |
| `RELAYER_ID` | `--relayer.id` | Name of the relayer in its metrics, with up to 64 letters, digits, dots, hyphens and underscores. By default, one that depends on the rollup, the vault, the payee and the prover IDs. |
| `RELAYER_ACCOUNTING_ENABLED` | `--relayer.accountingEnabled` | Whether to add up what the operator earned and paid in the last 7 and 30 days, for the metrics. Turn it off in all but one of the nodes that have the same payee or prover ID, since each one would count the same earnings. Defaults to `true`. |
| `RELAYER_PAYEE_ADDRESS` | `--relayer.payeeAddress` | L1 address that receives what the relayer earns. With `execute` and `both`, required unless the keystore sets it. With `prove` and `collect`, defaults to the ID of the prover of the node. |
| `RELAYER_PUBLISHER_PRIVATE_KEYS` | `--relayer.publisherPrivateKeys` | Private keys of its L1 accounts, comma-separated. |
| `RELAYER_PUBLISHER_ADDRESSES` | `--relayer.publisherAddresses` | Its L1 accounts if they sign with `WEB3_SIGNER_URL`, comma-separated. |
| `RELAYER_EXECUTION_ROUTE` | `--relayer.executionRoute` | `protect` to send executions only to `RELAYER_PRIVATE_RPC_URL`, `builders` to send them only to [L1 builders](#relayer_execution_routebuilders-sends-executions-to-l1-builders-experimental) (experimental), or `public` to send them through `ETHEREUM_HOSTS`. Defaults to `protect`, and cannot be `public` on mainnet. |
| `RELAYER_PRIVATE_RPC_URL` | `--relayer.privateRpcUrl` | Endpoint with `eth_sendPrivateTransaction`, for the `protect` route, and rejected for the others. Defaults to the relay of Flashbots on mainnet and Sepolia, and is required on other L1 chains. An empty value is an error. Cannot be on the same server as one of the `ETHEREUM_HOSTS` or `ETHEREUM_DEBUG_HOSTS`, or have a user or password, and has to use `https` on mainnet. |
| `RELAYER_PRIVATE_RPC_FAST` | `--relayer.privateRpcFast` | Whether to use the fast mode of Flashbots Protect, which gives each transaction to all its registered builders and to searchers in secure enclaves, not only to the builder of Flashbots. It is mined sooner, more parties could copy it, and MEV refunds are 50% instead of 90%. Rejected for the other routes. Defaults to `true` for the `protect` route. Set it to `false` to turn it off. |
| `RELAYER_PRIVATE_RPC_MAX_BLOCKS` | `--relayer.privateRpcMaxBlocks` | In how many consecutive L1 blocks, from the next one on, that endpoint can include each execution. From `1` to `25`, which is how long Flashbots tries and not a limit of L1, so other endpoints can have others. Rejected for the other routes. Defaults to `3` for the `protect` route. |
| `RELAYER_PRIVATE_RPC_AUTH_KEY` | `--relayer.privateRpcAuthKey` | Private key that identifies the relayer to that endpoint. Use a new one without funds, which no account of the node has. Rejected for the other routes. If it is not set, the relayer creates one and keeps it in `DATA_DIRECTORY`. |
| `RELAYER_PRIVATE_RPC_DELEGATE_REFUNDS` | `--relayer.privateRpcDelegateRefunds` | Whether to ask Flashbots to pay the gas refunds of that key to the payee, in place of whoever got them before. Rejected for the other routes. If it is not set, the relayer only asks for a key that it created. |
| `RELAYER_MIN_PROFIT_WEI` | `--relayer.minProfitWei` | Least that an execution has to earn after its gas and that of its settlement, in wei, also if its call uses all the gas that the request pays for. The settlement counts as 230,000 gas at the price that the relayer waits for, up to `RELAYER_SETTLEMENT_MAX_GAS_PRICE_GWEI`. Defaults to `0`, which only covers those costs. |
| `RELAYER_EXECUTION_TIMING` | `--relayer.executionTiming` | When to execute a request. Defaults to `l1-checkpoint`, once its L2 block is in a checkpoint on L1. See the entry of this setting for the others, which can lose money, and for how to choose one for each app. |
| `RELAYER_MONITORING_WINDOW_S` | `--relayer.monitoringWindowS` | How long to try to execute a request, in seconds. Defaults to `86400`, and can be up to `604800`. |
| `RELAYER_EXECUTION_AUTHORITY_IDS` | `--relayer.executionAuthorityIds` | IDs of the executors in the vault to use, comma-separated. Defaults to `0`. |
| `RELAYER_VANILLA_ENABLED` | `--relayer.vanillaEnabled` | Whether to execute the requests that bring all the arguments of their call. See the entry of this setting. Defaults to `true`. |
| `RELAYER_L1_RESOLVERS_ENABLED` | `--relayer.l1ResolversEnabled` | Whether to execute the requests whose arguments come from an L1 contract. It is called through `ETHEREUM_HOSTS`, without a transaction. Defaults to `true`. |
| `RELAYER_CCIP_READ_ENABLED` | `--relayer.ccipReadEnabled` | Whether such an L1 contract can ask for data from gateways that it chooses, as in ERC-3668. Those servers see the IP address of the node and which requests it is about to execute. Defaults to `true`. |
| `RELAYER_APP_SERVERS_ENABLED` | `--relayer.appServersEnabled` | Whether to execute the requests whose arguments come from a server that their app chooses. That server sees the IP address of the node and which requests it is about to execute. Defaults to `true`. |
| `RELAYER_OXIDE_ENABLED` | `--relayer.oxideEnabled` | Whether to execute the requests that finalize withdrawals from Oxide, which need a signature of an enclave at a URL that their app chooses. That server sees the IP address of the node and which withdrawals it is about to finalize. Does not need `RELAYER_APP_SERVERS_ENABLED`. Defaults to `true`. |
| `RELAYER_OXIDE_ATTESTATION_TIMEOUT_MS` | `--relayer.oxideAttestationTimeoutMs` | Time to get the keys of an enclave of Oxide, in milliseconds. Defaults to `15000`, and can be up to `30000`. |
| `RELAYER_OXIDE_FINALIZATION_TIMEOUT_MS` | `--relayer.oxideFinalizationTimeoutMs` | Time for an enclave of Oxide to sign the finalization of a withdrawal, in milliseconds. Defaults to `90000`, and can be up to `180000`. |
| `RELAYER_SETTLEMENT_MAX_AGE_S` | `--relayer.settlementMaxAgeS` | How long the relayer can be owed something before it settles or collects it, in seconds. Defaults to `604800`. |
| `RELAYER_SETTLEMENT_AMOUNT_WEI` | `--relayer.settlementAmountWei` | Settles or collects earlier once what it is owed is worth this much, in wei. That includes the gas of its executions. Defaults to `100000000000000000`, which is 0.1 ETH. |
| `RELAYER_SETTLEMENT_MAX_GAS_PRICE_GWEI` | `--relayer.settlementMaxGasPriceGwei` | Most to pay per gas for that, in gwei, with the priority fee. It waits while gas costs more, and also until the base fee is as low as in the cheapest 10% of the L1 blocks of the last day. Defaults to `20`. |
| `RELAYER_PROVER_IDS` | `--relayer.proverIds` | IDs of the provers whose latency tips it settles and collects, comma-separated. Defaults to the prover of the node, if it has one. |
| `RELAYER_SCREENING_LIST_FILE` | `--relayer.screeningListFile` | File with L1 addresses, one per line. The relayer does not execute a request if one of them takes part in its call, nor settles one that pays one of them. Read when the node starts, which fails if an address is wrong. Not set by default. |
| `RELAYER_SCREENING_URL` | `--relayer.screeningUrl` | URL of a service that has to clear each of those addresses, with one `POST` per address. If the list is also set, both have to accept a call. Not set by default. |
| `RELAYER_SCREENING_API_KEY` | `--relayer.screeningApiKey` | Key for the service, sent in the `x-api-key` header. |
| `RELAYER_SCREENING_CHAIN` | `--relayer.screeningChain` | Value of `chain` in the requests to the service, which do not have it by default. |
| `RELAYER_SCREENING_VERIFICATION_HASH` | `--relayer.screeningVerificationHash` | Value of `verification_hash` in the requests to the service, which do not have it by default. |
| `RELAYER_SCREENING_METHOD` | `--relayer.screeningMethod` | How to find the addresses of a call: `simulateV1` for the target and those in logs and transfers, or `trace` for also every other address that is called. Defaults to `simulateV1`. |
| `RELAYER_SCREENING_MAX_ADDRESSES` | `--relayer.screeningMaxAddresses` | Most addresses that a call can have. Calls with more are not executed. Defaults to `64`, and can be up to `256`. |
| `RELAYER_SCREENING_TRACE_MAX_GAS` | `--relayer.screeningTraceMaxGas` | Only for `trace` with an L1 RPC that does not run JavaScript tracers. Most gas of a transaction to trace. A trace can take 0.9 GB of memory in geth with 100000, and more than 4 GB with 300000. Not set by default. |

**By default, executions go to Flashbots Protect in its fast mode**, on mainnet and Sepolia. Flashbots, all the builders that it has registered and the searchers in its secure enclaves then see each call before it is mined, and other searchers only see its hash. Set `RELAYER_PRIVATE_RPC_FAST` to `false` to share the calls only with Flashbots, `RELAYER_PRIVATE_RPC_URL` to use another endpoint, or `RELAYER_EXECUTION_ROUTE` to choose another route. The log says the route, and whether it is fast, when the node starts. With `RELAYER_MIN_PROFIT_WEI` at its default of `0`, an execution only has to cover its gas and its settlement. The proofs of a prover have [their own route](#prover_node_proof_route-offers-proofs-to-a-private-rpc-or-to-l1-builders-experimental), which does not change.

**The relayer sends requests to servers that strangers choose, unless you turn that off.** They have the arguments of some relay requests, and they see the IP address of the node and which requests it is about to execute. Unreleased builds only did so with `RELAYER_APP_SERVERS_ENABLED` or `RELAYER_OXIDE_ENABLED` set to `true`. Now `RELAYER_APP_SERVERS_ENABLED`, `RELAYER_CCIP_READ_ENABLED` and `RELAYER_OXIDE_ENABLED` are all `true` by default, and each one only turns off its own servers: `RELAYER_APP_SERVERS_ENABLED=false` does not turn off the gateways of L1 contracts any more. Set all three to `false` for a relayer that calls none of them, or list the ones that it can call in [`RELAYER_ALLOWED_HTTP_HOSTS`](#relayer_allowed_http_hosts-limits-the-servers-of-apps-that-a-relayer-sends-requests-to).

**The endpoint can include each execution in any of the next three L1 blocks**, counting the last one. The relayer uses fewer if the fees, the account, `RELAYER_MAX_IN_FLIGHT_WEI` or the deadline of the request do not allow three. If the endpoint accepted the transaction and none of the blocks has it, the relayer makes another one at once with the same account and nonce, without waiting longer each time. An account is busy until the last block, even if someone else executes the request first, and the transaction can pay up to 26.6% more base fee than in the next block. Set `RELAYER_PRIVATE_RPC_MAX_BLOCKS` to `1` for transactions that are only for the next block. The [README of the relayer](./yarn-project/relayer/README.md#several-blocks-for-each-transaction) explains when to change it.

Flashbots knows the relayer by a key that signs its requests, which is not that of its L1 accounts. The relayer creates it on its first start, in the file `relayer-private-rpc-key` of `DATA_DIRECTORY`, and logs its address. **Back up that file.** If it cannot be read, the relayer logs an error and uses a temporary key until the node restarts, without changing the file. The relayer asks Flashbots to pay the gas and MEV refunds to `RELAYER_PAYEE_ADDRESS`. For a key that you set in `RELAYER_PRIVATE_RPC_AUTH_KEY`, it only asks for the gas refunds with `RELAYER_PRIVATE_RPC_DELEGATE_REFUNDS=true`, since that replaces what any other node set for the same key. Refunds are never counted as income. The [README of the relayer](./yarn-project/relayer/README.md#identity-and-refunds) has the details.

With `KEY_STORE_DIRECTORY`, set the accounts in the new `relayer` field of the keystore instead, in either schema version. Only one file can have it, and earlier releases do not load a keystore that has it, so remove it before a downgrade:

```json
{ "schemaVersion": 1, "relayer": { "payee": "0x...", "publisher": ["0x..."] } }
```

The `payee` can be missing in the same modes as `RELAYER_PAYEE_ADDRESS`.

The relayer also needs `DATA_DIRECTORY`: it records there the L1 transactions that it sends, so that it does not repeat them after a restart, and the relay requests. The node does not start without it if the relayer is on. Keep the `l1-attempt-journal`, `relayer-l1-tx-utils` and `relayer-requests` directories, and the file `relayer-private-rpc-key`, when you move or resync the node. If the relayer cannot read the `l1-attempt-journal` or `relayer-requests` directory, [the node does not start](#a-node-does-not-start-if-its-relayer-or-its-prover-cannot-read-what-it-signed-before).

The L1 RPC has to support `eth_simulateV1` with overrides of the time and the base fee, since the relayer only signs what works and earns enough in a simulation on the last L1 block. It pays at most `L1_GAS_PRICE_MAX` per gas. It can execute a request whose L2 block is never proven, and then it is not paid. It also pays for transactions that revert because someone else executed the request first.

The relayer checks `eth_simulateV1` before it tries any request, and its state is `retrying` while the RPC does not have it. Screening with `simulateV1` also needs its `traceTransfers` option. With `trace`, it needs `debug_traceCall` with `callTracer` and JavaScript tracers, and `eth_getCode`, on `ETHEREUM_DEBUG_HOSTS`, or on `ETHEREUM_HOSTS` if that is not set. Hosted RPCs usually do not have those tracers, so use a separate node of your own. If a check cannot give a clear answer, the call is not sent and the relayer tries again later. Settlements that also pay another relayer are screened for its payee. If it is not accepted, the operator does not get the latency tip of that request until someone else settles it. The transactions that collect are not screened, and the state of L1 can still change between the check and the block.

To settle and collect, the relayer also needs `eth_feeHistory` on `ETHEREUM_HOSTS`, for 1,024 blocks at a time and up to 7,168 blocks back. Without it, the relayer executes requests but does not get paid for them, and logs a warning.

What the vault owes does not expire. The transactions that settle and collect it go through `ETHEREUM_HOSTS`, also on mainnet, since nobody gains by copying them. They use the same accounts as the executions, so set at least two. New executions go first, and then settlements. An execution that missed its block keeps its account, but not from an overdue settlement if it cannot be in the next L1 block, or if the private endpoint had accepted its transaction: it is then tried again about 15 minutes later. A settlement that is older than `RELAYER_SETTLEMENT_MAX_AGE_S` waits for 10 more executions at most, or for 25 L1 blocks. To retire a relayer, first set `RELAYER_MODE` to `collect`, stop the prover whose tips it collects if there is one, and then leave it on until the new `aztec.relayer.settlement.is_done` metric has been 1 for an hour. Do not go by `aztec.relayer.settlement.owed`, which is 0 while the requests that it executed are not proven yet.

Two new methods of the admin API help to retire a relayer. `relayer_getPendingCollection` says what the vault owes, what of that can be collected now and what the rest waits for. `relayer_collectPending` settles and collects all that can be now, once, without waiting for enough of it or for cheap gas. **It also gets what is worth less than its gas, so compare `value` and `gasCost` in the first one before you call it.** `L1_GAS_PRICE_MAX` still applies. The [README of the relayer](./yarn-project/relayer/README.md#collecting-on-request) has the details. `aztec.relayer.settlement.is_done` is 1 only if the first method says that nothing is left, however little it is worth.

The metrics that start with `aztec.relayer.` say what the relayer does, what it is owed and at what prices. All of them have its name in `aztec.relayer.id`. If you do not set `RELAYER_ID`, the name changes with the payee or a prover ID, and the series in your dashboards start again. A gauge that the relayer cannot update keeps its last value, so check `aztec.relayer.snapshot_valid` too. The [README of the relayer](./yarn-project/relayer/README.md#its-name-in-the-metrics) has all of them.

The `aztec.relayer.window.*` metrics say what the operator earned and paid in the last 7 and 30 days, also for the proofs if the node has a prover, so that a dashboard can show a margin. They come from the final L1 blocks after the first start of the relayer, so `aztec.relayer.window.complete` is 1 for the first time after 7 and 30 days. It is 0 whenever something can be missing, for example if something else uses the L1 accounts of the relayer or of the prover, or if the relayer collects the tips of a prover in another node. The relayer needs `eth_getLogs`, `eth_getTransactionReceipt` and the state of the last final L1 blocks for this, up to about 100 blocks ago. It keeps the sums in a new `relayer-accounting` directory, which you can delete to start them again. The [README of the relayer](./yarn-project/relayer/README.md#what-it-earns-and-pays) says how to calculate the margin. Refunds of Flashbots and BuilderNet go to the payee as ETH and are not in it, so the real one is higher if there are any. An L1 account that you replace still counts until everything that it signed is final. The sums are of the vault that the relayer works with, and leave out what the node sent for another one. Use a different payee in each node that pays for its own transactions, since nodes with the same one each count all of its earnings, but only their own costs.

**The relayer keeps what the operator spent something for, and may give up other latency tips.** It never drops a request that it may have executed, nor one whose latency tip paid for a proof of part of an epoch, until a final L1 block says that nothing is owed for it. Proofs also win other tips, such as all those of the proofs that the node has to send. The relayer collects them too, but if its `relayer-requests` directory is full, it drops the lowest ones and does not look for them again, also if they were won. `relayer_getPendingCollection` does not count those.

**The relayer does not send transactions to record proofs.** The vault only pays the latency tip of a request to the prover that proved it first if it learns of the proof before the next epoch is proven. The prover node does that when it [submits the proof](#a-prover-node-with-relayer_vault_address-records-its-proofs-in-that-relay-vault), and the relayer collects the tips later, with the rest. For the tips of a prover in another node, set `RELAYER_VAULT_ADDRESS` in that node too.

The relayer needs its own L1 accounts, with ETH, which nothing else may use, not even another node. If a transaction that the relayer does not know uses one of them, it logs an error and may stop using that account. Set another one in its place. With the relayer on, the node does not start if they are missing or repeated, or if a validator (as attester or publisher), the prover, the slasher or the funding account uses one of them. Problems found later, such as a vault for another rollup or an L1 RPC that is down, only affect the relayer and not the health endpoint. To see them, call the new `relayer_getStatus` method of the admin API, or use the new `aztec.relayer.state` metric, which is 1 for the current state and 0 for the others.

The first time that it runs, the relayer starts looking for requests at the last final L2 block. **It does not capture earlier ones**, nor those that became final while its `relayer-requests` directory was missing. After a restart, it goes on from where it was. The directory holds up to 1 GiB of request payloads, or less with a low `DATA_STORE_MAP_SIZE_KB`. If the relayer cannot write to it, for example because the disk is full, its state is `retrying` until it can, and the node continues to sync. The new `aztec.relayer.request.*` metrics count the requests that it finds, those that it cannot execute, and what the store holds. The new `aztec.relayer.execution.*` metrics count the transactions, their outcomes, what they cost and what the vault owes, the new `aztec.relayer.settlement.*` metrics what it is owed, for how long, and what it costs to get it, and `aztec.relayer.account.*` the accounts that are free or held by a transaction that was not mined. The balances of the accounts are in `aztec.l1_publisher.balance`, and how many executions they can pay for in `aztec.l1_publisher.sends_affordable`, with `relayer` in `aztec.l1_tx.scope`. If the requests that it still has to settle fill the directory by themselves, the relayer takes no new ones until some are settled. Its state is then `retrying`, it logs a warning, and the metric `aztec.relayer.request.store_retained_ratio` is 1 or more.

**Migration**: none, unless you ran an unreleased version with a relayer. Nothing changes until you set `RELAYER_MODE`.

For an unreleased version, change these. The node does not start while one of the old variables, flags or routes is set, and the chart does not render with its old values:

| Before | Now |
|---|---|
| `RELAYER_ENABLED=false`, `--relayer-enabled`, or `enabled` in the chart and in `PROVER_RELAYER` | `RELAYER_MODE=off`, `--relayer.mode`, `mode` |
| `RELAYER_ENABLED=true`, with a route other than `none` | `RELAYER_MODE=execute`, or `both` if you had `RELAYER_PARTIAL_PROOFS_ENABLED` |
| `RELAYER_ENABLED=true`, with the route `none` | `RELAYER_MODE=collect`, or `prove` if you had `RELAYER_PARTIAL_PROOFS_ENABLED`. Remove the route |
| `RELAYER_PARTIAL_PROOFS_ENABLED`, `partialProofs.enabled` in the chart, `partial_proofs.enabled` in `PROVER_RELAYER` | Nothing. The mode says it |
| The routes `private` and `ordinary` | `protect` and `public` |
| `RELAYER_RETRY_INITIAL_DELAY_MS`, `RELAYER_RETRY_MAX_DELAY_MS` | Nothing. The waits after a failure start at 1 second, and double up to 15 minutes |
| The flags `--relayer.relayer<Name>`, such as `--relayer.relayerVaultAddress` | `--relayer.<name>`, such as `--relayer.vaultAddress` |
| `executor`, `fast_prover`, `combined` and `settler` in `aztec.role`, in `aztec.relayer.info` | `execute`, `prove`, `both` and `collect` |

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
