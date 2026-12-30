# Relayer

Optional role of an Aztec node that executes relay requests: L1 calls that L2 contracts pay for. It is off by default. It finds the requests in the L2 chain, and sends an L1 transaction for each one that [earns enough](#what-is-worth-it). In a prover node, it can also ask for [proofs that latency tips pay for](#proofs-of-part-of-an-epoch). It pays for those transactions with its own ETH, and the vault owes it AZTEC for them. The relayer [settles](#getting-paid) what it is owed later, when there is enough or after a week, so **it has to keep running, or come back, to get paid**.

The relayer runs inside the node, next to its other roles, and works on a node that is neither a validator nor a prover. The other roles do not depend on it.

To run a relayer, start with the [guide for operators](docs/operator-guide.md). If you have an app that wants to pay for relaying, read the [guide for app developers](docs/app-developer-guide.md).

## Modes

`RELAYER_MODE` says what the relayer does, and nothing else turns any of it on:

| Mode | Executes requests | Asks for proofs that latency tips pay for | Settles and collects |
|---|---|---|---|
| `off`, the default | No | No | No |
| `execute` | Yes | No | Yes |
| `prove` | No | Yes, with the prover of the same node | Yes |
| `both` | Yes | Yes, with the prover of the same node | Yes |
| `collect` | No | No | Yes |

**No key, amount, URL or vault starts any work by itself.** `collect` is for an operator that stops: it starts nothing new, and finishes what an earlier mode left. See [how to retire a relayer](#how-to-retire-a-relayer).

**To stop some of the work, change only the mode.** The settings of the work that the mode does not have do nothing, and the log lists them when the node starts. Only a value that the node cannot read, such as a route that does not exist, is an error in every mode, and so are the settings that [do not exist any more](#settings-that-do-not-exist-any-more).

The node checks everything that the mode needs before it starts, and an error names the setting to fix:

| Mode | Needs |
|---|---|
| All but `off` | `DATA_DIRECTORY`, L1 accounts of its own, a vault, and a payee, which only `prove` and `collect` can [take from the prover](#who-gets-paid) |
| `execute`, `both` | On L1 chains other than mainnet and Sepolia, a route or an endpoint |
| `prove`, `both` | A prover that [can earn the tips](#proofs-of-part-of-an-epoch). On L1 chains other than mainnet and Sepolia, also a [route or an endpoint for those proofs](../prover-node/README.md#private-attempts), in `PROVER_NODE_FAST_PROOF_ROUTE` or `PROVER_NODE_PRIVATE_RPC_URL` |

## Settings

| Comes from | What |
|---|---|
| Operator | What it does, the vault address if it is not the default, the payee, the publisher accounts, how to send transactions, and which requests to execute |
| Vault contract | The L2 ledger |
| Node | L1 chain and RPC, L1 fee and monitoring settings (`L1_*`), data directory, rollup address and version, Inbox, Outbox, fee asset, governance, telemetry |

| Environment variable | CLI flag | Keystore field | Notes |
|---|---|---|---|
| `RELAYER_MODE` | `--relayer.mode` | | `off` by default, `execute`, `prove`, `both` or `collect`. See [Modes](#modes) |
| `RELAYER_VAULT_ADDRESS` | `--relayer.vaultAddress` | | The default of the release for the rollup, if there is one, and required otherwise. An empty value is an error. See [Which vault](#which-vault) |
| `RELAYER_ID` | `--relayer.id` | | Name of the relayer in its metrics. By default, one that depends on the rollup, the vault, the payee and the provers. See [Its name in the metrics](#its-name-in-the-metrics) |
| `RELAYER_ACCOUNTING_ENABLED` | `--relayer.accountingEnabled` | | Whether to add up what the operator earned and paid in the last 7 and 30 days, for the metrics. `true` by default. See [What it earns and pays](#what-it-earns-and-pays) |
| `RELAYER_PAYEE_ADDRESS` | `--relayer.payeeAddress` | `relayer.payee` | L1 address that receives what the relayer earns. Required with `execute` and `both`. Otherwise, the ID of the prover of the node by default. See [Who gets paid](#who-gets-paid) |
| `RELAYER_PUBLISHER_PRIVATE_KEYS` | `--relayer.publisherPrivateKeys` | `relayer.publisher` | Comma-separated |
| `RELAYER_PUBLISHER_ADDRESSES` | `--relayer.publisherAddresses` | `relayer.publisher` | Comma-separated. Sign with `WEB3_SIGNER_URL` |
| `RELAYER_EXECUTION_ROUTE` | `--relayer.executionRoute` | | `protect` by default, `builders` or `public`. Cannot be `public` on mainnet. See [Routes](#routes) |
| `RELAYER_PRIVATE_RPC_URL` | `--relayer.privateRpcUrl` | | Endpoint of the `protect` route, and rejected for the others. The relay of Flashbots by default on mainnet and Sepolia. Required on other L1 chains. An empty value is an error |
| `RELAYER_PRIVATE_RPC_FAST` | `--relayer.privateRpcFast` | | `true` by default for the `protect` route: the fast mode of Flashbots Protect, which [shares the transactions with more](#fast-mode). Set it to `false` to turn that off. Rejected for the other routes |
| `RELAYER_PRIVATE_RPC_MAX_BLOCKS` | `--relayer.privateRpcMaxBlocks` | | `3` by default for the `protect` route: in how many consecutive L1 blocks the endpoint can include [each transaction](#several-blocks-for-each-transaction). From `1` to `25`, which is how long Flashbots tries and not a limit of L1. Rejected for the other routes |
| `RELAYER_PRIVATE_RPC_AUTH_KEY` | `--relayer.privateRpcAuthKey` | | Private key that [identifies the node](#identity-and-refunds) to its private endpoints, for executions and for proofs. The node creates and keeps one if it is not set |
| `RELAYER_PRIVATE_RPC_DELEGATE_REFUNDS` | `--relayer.privateRpcDelegateRefunds` | | Whether to ask Flashbots to pay the gas refunds of that key to the payee. If it is not set, only for a key that the node created. `true` is rejected if something goes to private endpoints and none is the relay of Flashbots |
| `RELAYER_MIN_PROFIT_WEI` | `--relayer.minProfitWei` | | Least that an execution has to earn after its gas and that of its settlement, in wei. `0` by default, which only covers those costs. An empty value is an error. See [What is worth it](#what-is-worth-it) |
| `RELAYER_EXECUTION_PRIORITY_FEE_PERCENTILE` | `--relayer.executionPriorityFeePercentile` | | Percentile (0–100) of per-block L1 rewards from `eth_feeHistory` used for the execution priority fee. `25` by default. Settlement and collection use the raw RPC suggestion |
| `RELAYER_EXECUTION_PRIORITY_FEE_BLOCK_COUNT` | `--relayer.executionPriorityFeeBlockCount` | | Number of recent L1 blocks (1–1024) queried via `eth_feeHistory` for the execution priority fee. `8` by default |
| `RELAYER_EXECUTION_TIMING` | `--relayer.executionTiming` | | `l1-checkpoint` by default. `l2-block` and `mempool` execute earlier, and others can then make the relayer lose money. See [When a request is executed](#when-a-request-is-executed) |
| `RELAYER_EXECUTION_TIMING_BY_APP` | `--relayer.executionTimingByApp` | | Comma-separated `<address>:<timing>` pairs, for the L2 apps with a timing other than `RELAYER_EXECUTION_TIMING`. See [A timing for each app](#a-timing-for-each-app) |
| `RELAYER_MAX_IN_FLIGHT_WEI` | `--relayer.maxInFlightWei` | | Most that the node can have committed at once to executions, with any timing, and to proofs of part of an epoch, in wei. 0.2 ETH by default, and has to be above 0. It is not a limit on what it can lose over time. See [What the relayer has in flight](#what-the-relayer-has-in-flight) |
| `RELAYER_MONITORING_WINDOW_S` | `--relayer.monitoringWindowS` | | How long to try a request. 24 hours by default |
| `RELAYER_EXECUTION_AUTHORITY_IDS` | `--relayer.executionAuthorityIds` | | Comma-separated IDs of the executors to use. `0` by default |
| `RELAYER_ALLOWED_APPS` | `--relayer.allowedApps` | | Comma-separated addresses of the L2 apps whose requests the relayer executes. All of them if it is not set. See [Which apps](#which-apps) |
| `RELAYER_VANILLA_ENABLED` | `--relayer.vanillaEnabled` | | Whether to execute the requests that bring all the arguments of their call. `true` by default. See [Which requests](#which-requests) |
| `RELAYER_L1_RESOLVERS_ENABLED` | `--relayer.l1ResolversEnabled` | | Whether to execute the requests whose arguments come from an L1 contract. `true` by default. See [Arguments from elsewhere](#arguments-from-elsewhere) |
| `RELAYER_CCIP_READ_ENABLED` | `--relayer.ccipReadEnabled` | | Whether those L1 contracts can ask for data from the gateways that they choose. They see the IP address of the node. `true` by default |
| `RELAYER_APP_SERVERS_ENABLED` | `--relayer.appServersEnabled` | | Whether to execute the requests whose arguments come from a server that their app chooses. It sees the IP address of the node. `true` by default. See [Arguments from elsewhere](#arguments-from-elsewhere) |
| `RELAYER_OXIDE_ENABLED` | `--relayer.oxideEnabled` | | Whether to finalize [withdrawals from Oxide](#withdrawals-from-oxide), with the enclaves at the URL that each request has. They see the IP address of the node. Does not need `RELAYER_APP_SERVERS_ENABLED`. `true` by default |
| `RELAYER_ALLOWED_OXIDE_PORTALS` | `--relayer.allowedOxidePortals` | | Comma-separated L1 addresses of the Oxide portals whose withdrawals the relayer finalizes. All of them if it is not set. See [Which requests](#which-requests) |
| `RELAYER_ALLOWED_HTTP_HOSTS` | `--relayer.allowedHttpHosts` | | Comma-separated DNS names of the servers of strangers that the relayer can send requests to, also for Oxide. All of them if it is not set. See [Which hosts](#which-hosts) |
| `RELAYER_SETTLEMENT_MAX_AGE_S` | `--relayer.settlementMaxAgeS` | | How long the relayer can be owed something before it settles or collects it. A week by default. See [Getting paid](#getting-paid) |
| `RELAYER_SETTLEMENT_AMOUNT_WEI` | `--relayer.settlementAmountWei` | | Settles or collects earlier once what it is owed is worth this much, in wei, with the gas of its executions. 0.1 ETH by default |
| `RELAYER_SETTLEMENT_MAX_GAS_PRICE_GWEI` | `--relayer.settlementMaxGasPriceGwei` | | Most to pay per gas for that, with the priority fee, however long it takes. 20 by default. It also waits for a [low base fee](#when-it-settles) |
| `RELAYER_PROVER_IDS` | `--relayer.proverIds` | | Comma-separated IDs of the provers whose latency tips the relayer settles and collects. The prover of the node by default, if it has one |
| `RELAYER_PARTIAL_PROOFS_EXITS` | `--relayer.partialProofsExits` | | What the executions that such proofs would make possible do, with the mode `both`. `off` by default. `measure` [counts them](#exits-that-a-proof-would-make-possible) and starts no proof. `guarded` lets them [pay for a proof](#exits-that-pay-for-a-proof), and needs more trust in a builder than anything else here |
| `RELAYER_PARTIAL_PROOFS_EXIT_SHARE` | `--relayer.partialProofsExitShare` | With `RELAYER_PARTIAL_PROOFS_EXITS=guarded` | How much of what those executions are worth counts to start a proof, above 0 and at most 1. The rest is for what others win or what is lost until the proof is done. There is no default |
| `RELAYER_PARTIAL_PROOFS_MIN_PROFIT_WEI` | `--relayer.partialProofsMinProfitWei` | | Least that a [proof of part of an epoch](#proofs-of-part-of-an-epoch) has to earn after its L1 costs, in wei. `0` by default, which does not count the work of the prover. An empty value is an error |
| `RELAYER_PARTIAL_PROOFS_PROVING_TIME_S` | `--relayer.partialProofsProvingTimeS` | | Time that the prover takes for such a proof, in seconds. 30 minutes by default |
| `PROVER_LATENCY_TIPS_ALLOWED_APPS` | `--relayer.proverLatencyTipsAllowedApps` | | Comma-separated addresses of the L2 apps whose latency tips can pay for such a proof. The ones in `RELAYER_ALLOWED_APPS` by default, or all of them if neither is set. See [What it counts](#what-it-counts) |
| `RELAYER_PROOF_BUNDLES_ENABLED` | `--relayer.proofBundlesEnabled` | | **Experimental.** Whether the prover of the node offers each proof to L1 builders together with requests that wait for it. If it is not set, it does so whenever it can, which on Ethereum mainnet is also without a list of [builders](../ethereum/src/private_bundles/README.md#builders). All the proofs of the node then wait up to 4 seconds for those requests. `true` is an error if it cannot. See [Exits in the block of the proof](#exits-in-the-block-of-the-proof) |
| `RELAYER_BUNDLE_SIMULATION_MAX_GAS` | `--relayer.bundleSimulationMaxGas` | | Most gas that the relayer asks the L1 RPC to simulate at once for those bundles: the gas limits of the proof and of the executions after it. 50,000,000 by default, which is what Geth takes. Set it to the limit of your L1 RPC if that is lower (`--rpc.gascap` in Geth). See [How many go with a proof](#how-many-go-with-a-proof) |
| `RELAYER_SCREENING_LIST_FILE` | `--relayer.screeningListFile` | | File with the L1 addresses that no executed call can have, and that no settlement can pay. Not set by default. See [Screening](#screening) |
| `RELAYER_SCREENING_URL` | `--relayer.screeningUrl` | | URL of a service that has to clear every address of a call, and every [payee of another relayer](#screening-of-settlements). Not set by default |
| `RELAYER_SCREENING_API_KEY`, `RELAYER_SCREENING_CHAIN`, `RELAYER_SCREENING_VERIFICATION_HASH` | `--relayer.screeningApiKey`, `--relayer.screeningChain`, `--relayer.screeningVerificationHash` | | What to send to that service besides the address. Rejected without its URL |
| `RELAYER_SCREENING_METHOD` | `--relayer.screeningMethod` | | How to find the addresses: `simulateV1`, the default, or `trace` |
| `RELAYER_SCREENING_MAX_ADDRESSES` | `--relayer.screeningMaxAddresses` | | Most addresses that a call can have. 64 by default, and up to 256 |
| `RELAYER_SCREENING_TRACE_MAX_GAS` | `--relayer.screeningTraceMaxGas` | | Only for an L1 RPC [without JavaScript tracers](#what-a-trace-costs) |

If `KEY_STORE_DIRECTORY` is set, the accounts and the payee come from the keystore. The publisher variables are then rejected, and `RELAYER_PAYEE_ADDRESS` can only repeat the payee of the keystore. See an [example keystore](../node-keystore/examples/v1/simple-relayer.json).

The relayer needs `DATA_DIRECTORY`, since it records its L1 transactions and the requests there. See [L1 accounts](#l1-accounts) and [Requests](#requests).

**Configure and fund at least two dedicated relayer publisher accounts for continuous operation.** This lets one account execute requests while another settles or collects payments. With a single account, those transactions [compete for the same nonce](#which-work-gets-an-account). The node can [top them up](#top-ups).

The relayer never borrows an account from another role. The node does not start if a validator, the prover, the slasher or the funding account of its keystore uses a relayer publisher. This includes the attesters of validators that have their own publishers.

### Who gets paid

The payee gets what the executions earn, so a relayer with `execute` or `both` does not start without one. The latency tips go to the ID of the prover that won them, whoever the payee is.

With `prove` and `collect`, the payee is the ID of the prover in the accounts of the node if you set none, and the log says so. If the node has no prover, set it. The payee is part of [the name of the relayer in the metrics](#its-name-in-the-metrics), and the vault still pays the executions of an earlier mode to the payee that they had.

### Settings that do not exist any more

The node does not start if its environment has one of these, also with the relayer off, since it would not do what the operator asked for. None of them was in a release:

| Setting | In its place |
|---|---|
| `RELAYER_ENABLED`, `RELAYER_PARTIAL_PROOFS_ENABLED` | `RELAYER_MODE` |
| `RELAYER_MAX_EXPOSURE_WEI`, `RELAYER_EXPOSURE_REFILL_ID` | `RELAYER_MAX_IN_FLIGHT_WEI` |
| `RELAYER_PROOF_BUNDLES_MIN_WINDOW_SHARE` | Nothing. A bundle that misses is offered again for the next L1 block. Only the proof of a full epoch goes to the public pool in the end, after `PROVER_NODE_FULL_PROOF_PUBLIC_AFTER_BLOCKS` L1 blocks or when only 2 minutes are left before its deadline |
| `RELAYER_RETRY_INITIAL_DELAY_MS`, `RELAYER_RETRY_MAX_DELAY_MS` | Nothing. The waits after a failure start at 1 second, and double up to 15 minutes |
| The routes `private`, `ordinary` and `none` | `protect`, `public`, and the mode `prove` or `collect` |

## Which vault

The relayer spends ETH that only its vault pays back, so somebody always chooses that vault:

1. The operator, with `RELAYER_VAULT_ADDRESS`. It can be any vault of the rollup, such as an older one or one that the release does not know.
2. If that is not set, the release, with the default that `@aztec-labs/relay-lib` [names](../relay-lib/README.md#the-default-deployment-of-a-rollup) for the exact L1 chain, rollup address and rollup version of the node. It is never a vault just because it is the newest or the only one that the release knows. **No rollup has a default yet.**

The node does not start if there is neither, or if the setting is empty. It resolves the vault once, before the relayer and the prover start, so a prover in the same node [records its proofs](../prover-node/README.md#recording-proofs-in-a-relay-vault) in the same one. A default does not turn on the relayer, and a prover without a relayer does not get it.

Check the vault first with [`aztec relay-contracts verify`](../../l1-contracts/README.md#deploying-the-relay-contracts), which compares its code with the release. The relayer only checks that it belongs to the deployment of the node, whether it is the default or not. The log and `relayer_getStatus` say which vault it is, and if it comes from the `setting` or is the `default`.

A rollup can have several vaults, as each release of the relay contracts has its own, and apps keep their balances in the one that they started with. A relayer works with one of them. When it starts, it logs a warning with the others that `@aztec-labs/relay-lib` knows for its rollup.

**An update of the node can bring another default.** The relayer then works with the new vault, and leaves what the old one owes it:

- The requests and balances of the old vault stay in the `relayer-requests` directory, which keeps those of each vault apart. Nothing moves them to the new one, and nobody settles or collects them for the operator meanwhile. The relayer also remembers which executions failed for the old vault, so it does not pay for them again if it goes back. What a vault owes does not expire, but [the tips of later proofs can be lost](#before-you-change-the-vault).
- Each time that it starts, the relayer logs a warning with both addresses if it had something to settle or collect in the old vault. It says what it knew when it last worked with that one, without asking L1.
- To stay with a vault, set `RELAYER_VAULT_ADDRESS` to its address before the update. Apps can go on using the old vault, so this can be worth more than moving. To go back only for what is left, [collect from the old vault](#collecting-from-an-old-vault).

The same happens if the operator changes the setting.

### Before you change the vault

**If your node also proves, you can lose latency tips.** A proof is only recorded in the vault that the node works with when it sends the proof. After a change, the old vault does not know what the node proves, and pays you a tip only if someone settles a request of that epoch, or records the proof, before a later epoch is proven. After that, the tip is lost, and going back does not get it.

| What you have in the old vault | After the change |
|---|---|
| Executions, proven or not | Safe. They are paid whoever proves them |
| Tips of proofs that the node sent and the vault recorded | Safe. They wait there until you [collect them](#collecting-from-an-old-vault) |
| **Tips of requests that the node has not proven yet** | **At risk** |

**The relayer does not show the tips at risk.** `relayer_getPendingCollection` only has a tip once the node is about to send its proof, with the reason `tip-undecided`. Nor can you settle them first: the vault pays nothing for a request before its proof, so `relayer_collectPending` leaves them out. What you can do is let the node prove them:

1. Keep the old vault, with `RELAYER_VAULT_ADDRESS`, before an update that brings another default. Set `RELAYER_MODE` to `collect` and restart, so that the relayer starts nothing new. The prover goes on, and records its proofs there.
2. Wait until the epochs with the requests that you care about are proven, and `aztec.relayer.proof_recording_count` has grown with `forwarded` for each proof. Those tips are now safe.
3. Change the vault, and set `RELAYER_MODE` to what it was. To also have everything collected before that, wait until `aztec.relayer.settlement.is_done` has been 1 for an hour.

**While apps go on using the old vault, no moment is without risk**: there can always be requests in the epoch that is not proven yet. Nothing in the node saves those tips. After the change you can only record each proof in the old vault by hand, with a call to its `recordProvenCheckpoint()` from any account, before a later epoch is proven, which can be minutes later. If they are worth more than what you would get from the new vault, stay with the old one.

### Collecting from an old vault

After an update to a release with another default, or after a change of `RELAYER_VAULT_ADDRESS`, do this if the relayer warns that the old vault may still owe it something:

1. **Keep `DATA_DIRECTORY` as it is, with `relayer-requests`.** The records of what the old vault owes are only there. An update does not delete them, nor does the work with the new vault, however long it lasts. A release that cannot read them does not start the node, and leaves them as they are.
2. Take the address of the old vault from the warning. Set `RELAYER_VAULT_ADDRESS` to it and `RELAYER_MODE` to `collect`. Leave the other settings as they are, with the same accounts, payee and `RELAYER_PROVER_IDS`. If you set `PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS`, it has to be the one of the same vault.
3. Restart the node. The log says that it works with the old vault. It now warns about the new one, if that already owes something. The relayer executes nothing, and settles and collects by itself [when gas is cheap](#when-it-settles).
4. To not wait for that, call [`relayer_collectPending`](#collecting-on-request), and again once what was `waiting` can be collected. It also gets what is worth less than its gas, at a loss.
5. **It is finished when `aztec.relayer.settlement.is_done` has been 1 for an hour**, or `completion` is `done` in `relayer_getPendingCollection` for as long. [That](#when-nothing-is-left) needs final L1 blocks, and the proof of each execution.
6. Go back to the new vault: remove `RELAYER_VAULT_ADDRESS` to use the default, or set it to the new address. Set `RELAYER_MODE` to what it was, and restart. **The relayer no longer warns about the old vault.** If it does, something is left there.

#### What you miss meanwhile

A relayer works with one vault at a time, and so does the prover in its node:

- **While it works with the old vault, it executes nothing in the new one**, nor settles or collects there. The requests of the new vault stay in the same directory. When it goes back, it also finds those of the L2 blocks that it missed, but it can only execute the ones whose deadline has not passed and whose transaction the node still has.
- **A proof is only recorded in the vault that the node works with.** So you can [lose the latency tips](#before-you-change-the-vault) of what you prove meanwhile for the new one.
- The metrics of [what it earns and pays](#with-more-than-one-vault) are those of the old vault.
- The [name of the relayer in the metrics](#its-name-in-the-metrics) changes with the vault, unless `RELAYER_ID` is set.

## Failures

A mistake that can be found by looking at the configuration alone stops the node before it starts anything, with an error that names the setting. So do [stores that cannot be read](#stores-that-the-node-needs). Any other problem only affects the relayer:

| State | Meaning |
|---|---|
| `starting` | Checking the vault and the remote signers, waiting for the node to sync with L1, or starting components |
| `retrying` | L1, a remote signer or a component failed, before or after it started, or the store is [full of requests to settle](#a-store-full-of-requests-to-settle). Tries again later |
| `misconfigured` | The vault belongs to another deployment, is not a vault, or does not exist. Tries again only in the last two cases |
| `running` | The vault and the accounts are usable, and every component has started and works |
| `failed` | A component failed to start and then did not stop. Needs a restart of the node |
| `stopped` | The node is stopping |

The `relayer_getStatus` method of the admin API returns the state, the last error, the vault and where it comes from, the verified deployment, the publishers and the payee. [Two others](#collecting-on-request) say what the vault owes, and collect it. The `aztec.relayer.state` metric is 1 for the current state in its `aztec.status` attribute, and 0 for the others. The health endpoint of the node does not include the relayer.

### Stores that the node needs

The relayer has to know what it signed before, so `createRelayer` opens its stores before the node goes on. **The node does not start if it cannot read one**, also if it has a sequencer, a validator or a prover. The cause can be the permissions, the disk, a bad record, or a store that another version wrote. A directory that does not exist is a first start.

| Directory | What it has | What the node reads before it starts |
|---|---|---|
| `l1-attempt-journal` | The transactions that the relayer signed | All its records |
| `relayer-exposure` | [What is in flight](#what-counts) | All its records, and that they are of the same L1 chain |
| `relayer-requests` | The relay requests | Only that it can be opened. With a bad record, the relayer is `retrying` and signs nothing, and the rest of the node works |

The error says which directory it is and what to do, and nothing in it changes. The stores stay open until the node stops, so one that breaks while the node runs needs a restart. With the mode `off`, nothing looks at them.

**`relayer-accounting` is not one of them**, since it only has [the sums for the metrics](#what-it-earns-and-pays). If it cannot be read, the node and the relayer run without those metrics, and the relayer logs a warning and keeps trying. You can delete it, and then the sums start again.

**Restore all these directories from the same backup**, with [those of the prover](../prover-node/README.md) if the node has one. A backup from before the last transaction that the node signed makes it forget what came later, so it can pay twice.

## L1 accounts

The relayer sends ordinary L1 transactions, and others through private endpoints that do not show them until they are mined. A signed transaction cannot be revoked, so no answer, error or timeout proves that it will not land. The `RelayPublisherPool` therefore records each transaction in a journal before it is sent, and decides from the L1 chain alone when an account can be used again. The journal is the `L1AttemptJournal` of `@aztec-labs/ethereum`. It has the hashes of the transactions, and never the signed bytes.

- When the relayer starts, it first finds out what became of the recorded transactions. Until then it does not lease accounts or replace earlier transactions.
- An account is not used while a transaction that it signed can land in its target block. After that, its nonce can be used again, even for other work, because at most one of the transactions can be mined.
- Work that was attempted stays tied to its account and nonce until another transaction uses the nonce in a finalized block. Otherwise it could be done twice.
- If L1 cannot be read, the relayer keeps what it knows and tries again on the next head. If the journal cannot be read, [the node does not start](#stores-that-the-node-needs).

**Do not delete the `l1-attempt-journal` and `relayer-l1-tx-utils` directories**, and do not use the accounts for anything else, not even from another node. If a transaction that the relayer does not know uses a nonce that it had signed for, it logs an error with the account and stops using it for good, since it cannot tell what that transaction did. The executions that it had attempted at that nonce stay blocked too, while settlements go on with another account. Set another account in its place.

A component gets an account by leasing it, which never waits:

```ts
using lease = await pool.tryAcquireLease({ requirement, expiresInMs });
if (lease) {
  // For a private endpoint. Send the bytes there, and nowhere else.
  const { attempt, serializedTransaction } = await lease.signPrivate({ role, work, target, provider, ...tx });
  // Or through the RPC of the node without speed-ups. On mainnet, only for calls to the vault.
  const signed = await lease.signForMempool({ role, work, target, ...tx });
  // Or through the RPC of the node, with speed-ups. Not for executions.
  const { receipt } = await lease.sendOrdinary({ role, work }, utils => utils.sendAndMonitorTransaction(request));
}
```

A lease is for one transaction. The pool releases it, and only if it was not used does it end with its scope or at its expiry. Automatic cancellation is off for these accounts, because a cancellation costs a fee and the nonce can be used again without one.

Whoever decides what to send has two duties:

- **Remember what work is done.** The pool only prevents repeating work until its outcome is final. After that, it accepts the same work again.
- **Call `pool.attempts.forget`** for attempts with an irreversible outcome that are no longer needed. The pool keeps them until then, since it cannot tell when that is.

### Top-ups

The node can send ETH to the accounts of the relayer when they have little left, from a funding account that it also uses for its prover and its validators. It is off by default, and works with every [mode](#modes) but `off`. It needs these three settings:

| Setting | What it is |
|---|---|
| `fundingAccount` in a keystore of `KEY_STORE_DIRECTORY` | The account that pays, next to `relayer` or in the file of another role. If several files have it, it has to be the same one. No variable can set it |
| `PUBLISHER_FUNDING_THRESHOLD` | An account with less than this, in ETH such as `0.1`, gets a top-up |
| `PUBLISHER_FUNDING_AMOUNT` | What it gets each time, in ETH |

A node with a relayer does not start if one of the amounts is missing or is not more than 0, if there are amounts and no funding account, or if the funding account is also a publisher of any role. A node without a relayer logs an error in those cases, and does not top up anything.

The node checks the balances when it starts and every minute. It sends one transaction for all the accounts that need it, and no other one until that one is mined or dropped. After a restart, it replaces the one that was on its way instead of adding another. If it cannot read L1, it sends nothing. The relayer never waits for a top-up, and its accounts get none until it finds its vault on L1 and starts.

- **Nothing limits what the funding account pays over time.** An account that keeps losing ETH gets more until the funding account is empty. Keep in it only what you can afford to lose.
- **An account that something else used is never refilled.** If L1 has a transaction with a nonce that the relayer had signed for, and the relayer did not send it, someone else may have the key. The relayer stops using the account, and logs once that it gets no top-ups. Check who sent that transaction, and give the relayer another account.
- **Use a funding account in one node only**, and send nothing else from it. Two nodes would compete for its nonces.
- If the funding account cannot pay for all the top-ups and their gas, it pays for the accounts with the lowest balances, and the node logs an error. Add ETH to it by hand, or to the accounts if they are needed sooner.
- [What the relayer earns and pays](#what-it-earns-and-pays) has neither the top-ups nor their gas.

Watch `aztec.l1_publisher.funder_balance`, and alert if `aztec.l1_publisher.funding_count` goes up with `failed` or `unaffordable` in `aztec.status`.

## Requests

The `RelayRequestTracker` follows the L2 chain of the node and saves its relay requests. On a node that never ran a relayer, it starts at the last final block. **It does not look for earlier requests, so this relayer never executes or settles them.** If the relayer lost its data directory, the vault still owes it for the requests before that, but somebody else has to settle them. It saves that block before it takes any proof, so a restart before the first block that it saves does not skip any. After that it goes on from the last block that it saved, however old, one block at a time.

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
| `aztec.relayer.request.store_retained_ratio` | Share of the limits of the store that requests to settle take, from 0. From 1 on, the relayer takes [no new optional work](#a-store-full-of-requests-to-settle) |

The `RelayRequestStore` keeps the requests in the `relayer-requests` directory, together with the last block that it took them from. **Do not delete that directory**, or the relayer forgets the requests of the blocks that are already final. It has two parts for each request:

| Part | Used to | Kept |
|---|---|---|
| The five words of the request, its payment message, where the chain has it, and [why it may be owed](#what-may-be-owed) | Settle it | Until it is settled. Without its payload, a request whose block is pruned is removed, and comes back if another block includes it |
| Its payload, which only the full transaction has | Execute it | Until its deadline passes in a final L2 block, also if its block is pruned |

A payload can be missing, for example because the node never got the transaction. The request then says why, and can still be settled. A payload is only valid with the transaction that it came from, since it can refer to other messages of that transaction.

Whoever uses the requests reports what the store cannot know:

- **`retain`** before executing a request. It returns the request as it is at that moment, to check that it can still be executed, or nothing if the store [has no room](#a-store-full-of-requests-to-settle) for it. From then on, nothing but `forget` removes it. `release` undoes it.
- **`selectTips`** before asking for a [proof of part of an epoch](#proofs-of-part-of-an-epoch), with the latency tips that pay for it. `unselectTips` undoes it if the prover refuses. `setTipProver` says later who won the tips.
- **`closeExecution`** when nobody can execute a request any more, such as when someone else already did.
- **`forget`** once a request is settled in a final L1 block.

Anyone can send many requests with large payloads for the fee of an L2 transaction, so the store has limits: 1 GiB of payloads and 100,000 requests, or less with a low `DATA_STORE_MAP_SIZE_KB`. When it is full, it first drops requests that are past all their deadlines or whose block was pruned, and then the ones with the lowest tips that can still be earned. If the payloads still do not fit, it drops the ones with the lowest relay tip for their size and keeps their requests. It never drops [what the operator may have spent something for](#what-may-be-owed), and it can drop [the other latency tips](#latency-tips-that-the-store-can-drop).

#### What may be owed

Two marks keep a request in the store when it is full. They are apart, so that nothing that ends one of them ends the other:

| Mark | Says that | Set | Taken away |
|---|---|---|---|
| `attempted` | The relayer may have signed an execution. It also keeps the payload, above any limit | Before the signature | If nothing was signed |
| `isTipSelected` | The relayer asked the prover for a [proof that it does not have to make](#proofs-of-part-of-an-epoch), and the [latency tip](#latency-tips) was one of those that paid for it. It does not keep the payload, nor stop an execution | Before the prover is asked for the proof, and before each signature for the tips that pay for the transaction by then | If the prover refuses to start, except for the tips that another proof counts. Otherwise, once a final L1 block says that another prover was first |

Neither depends on deadlines, on the price of gas, on [what is in flight](#what-the-relayer-has-in-flight), on a reorg or on a restart. Both are above any limit of the store. A request with a mark is only [forgotten](#when-it-forgets-a-request) once a final L1 block says that nothing is owed for it. What it needs for that is small: the relayer has where the payment message is, and asks the node only for the witness of that message. It reads neither the payload, nor the transaction, nor the L2 block.

If the relayer gives up a proof, or stops, the marks stay, since a transaction that was signed before can still land.

#### Latency tips that the store can drop

A proof can also win tips that did not pay for it. All the tips of the proofs that the node has to send are like that, and those that arrive after a proof starts. **They are extra: the relayer settles and collects them as the others while it has them, but a full store can drop them, also if the operator already won them.** Then the relayer gives them up. It writes how many to its log, but does not look for them again, and they do not count as owed. The vault still has them, and anyone can settle those requests. If someone does, the relayer collects the tip as usual.

Those with the lowest tips go first, by their amount of AZTEC. A tip that was won does not count as past its deadline. Anyone can make many requests with a tip that is worth less than its settlement, so without this they would fill the store and stop the relayer.

**A proof that the node has to send does not depend on the store**, whether it is full or fails. The prover does not tell the relayer about it before it sends it.

The relayer finds out who won a tip that did not pay for a proof from L1, once L1 has the proof. So `completion` can be [`done`](#when-nothing-is-left) for some minutes while such a proof is on its way.

#### After an update from an earlier version

Builds from before this one saved other things, which the first start converts. It keeps all the tips that a prover of the operator had won or could win with a proof that was on its way, as if they had paid for it, above any limit. For such a proof, that includes the tips in blocks that the relayer reads later, until all the blocks of the proof are final. It also includes the tips that had no room, of which only the number of the L2 block was saved: the relayer reads those blocks from the node, once.

If the node does not have one of those blocks, the relayer logs a warning with its number, and `relayer_getPendingCollection` has it in `problems`, with `unknown` as `completion`. It tries again every 10 minutes, and at each start. **The vault still owes those tips.** If the node never gets the block, start the relayer on a node that has it, with the same data directory.

#### A store full of requests to settle

**When what may be owed reaches one of the limits by itself, the relayer executes nothing new**, neither from blocks nor from the mempool, and asks for no [proof of part of an epoch](#proofs-of-part-of-an-epoch), until some of it is settled in a final L1 block. Latency tips that did not pay for a proof do not count. A request that is there for its tip can still be executed. Otherwise the store would grow without a limit, since it cannot drop those requests without losing what they pay. The rest goes on without an operator: executions that missed their block are tried again, and the relayer settles and collects as usual.

The state of the relayer is `retrying` meanwhile, `lastError` says why, and there is a warning in the log. `aztec.relayer.request.store_retained_ratio` says how close it is. That can happen with many executions whose epochs are not proven, or if settlements have waited for long, such as for a lower gas price. The new requests that arrive meanwhile may be dropped, as in any store that is full.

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

None of the steps decide if a call is worth it, which is up to the [sender](#sending). `estimateRelayPrice` says what a call pays if it uses all its gas, without assembling or simulating it, and `PreparedRelayCall.price` what it cost and paid in the simulation. Both have the amounts in AZTEC and in wei, with the exchange rate and its L1 block.

Only `CanonicalL1State.latest` throws, if it cannot read the block or its prices. The other steps return a rejection with a `code`, a short `message` for logs, and when to try again:

| `retry` | Meaning |
|---|---|
| `never` | Only another L2 block with the request can change it, such as with an invalid payload or a final receipt |
| `when-proven` | The L2 block in `awaitedBlock` has no proof yet. Also try again after any prune, which can move the message to an earlier block |
| `new-state` | A later L1 block can change it, such as when the target reverts. A request past its deadline is here too, until the store closes it |
| `after-error` | L1, the node or the screener failed. Wait longer after each failure |

The L1 RPC needs `eth_simulateV1` with overrides of the time and the base fee. The worker checks that with a harmless call before it tries any request, and so does it check what the [screening](#screening) needs. If something is missing, it executes nothing, the state of the relayer is `retrying`, and it checks again after 1 second, then 2, up to 64. The settlements do not wait for that, but they need [`eth_feeHistory`](#when-it-settles). If the RPC loses the method later, calls are rejected with `simulation-unsupported`.

## Arguments from elsewhere

Some requests leave part of the arguments of their call to the relayer, such as a price or a proof, and say where to get them. A handler for each payload type does that:

| Payload type | Handler | Option |
|---|---|---|
| Plain HTTP | `HttpHandler` sends one POST with the request as JSON to the URL in the payload, and takes the hex string in `data` of a JSON response with status 200 | `RELAYER_APP_SERVERS_ENABLED` |
| L1 resolver | `L1ResolverHandler` calls `resolveRelayRequestExtraArgs` in the L1 contract in the payload, and follows its lookups in gateways ([ERC-3668](https://eips.ethereum.org/EIPS/eip-3668)) | `RELAYER_L1_RESOLVERS_ENABLED`, and `RELAYER_CCIP_READ_ENABLED` for the gateways |
| Oxide withdrawal | `OxideHandler` has an enclave of the fleet at the URL in the payload sign the finalization of the withdrawal. See [below](#withdrawals-from-oxide) | `RELAYER_OXIDE_ENABLED` |

Calls to resolvers only go to the L1 RPC of the node, which executes them without a transaction. **All of this is on by default, and requests to servers tell strangers the IP address of the node and what it is about to execute.** To stop them, set `RELAYER_APP_SERVERS_ENABLED`, `RELAYER_CCIP_READ_ENABLED` and `RELAYER_OXIDE_ENABLED` to `false`: each one only turns off its own servers. `RELAYER_ALLOWED_HTTP_HOSTS` [limits](#which-hosts) all of them to some hosts. A payload type that is off [is left out](#which-requests). With only the gateways off, the relayer still calls the resolvers, and one that asks for a gateway fails without any request.

**The inputs are the same for all handlers.** `RelayCallAssembler.prepareLookup` makes them from the blocks where the node has the request and each of its messages, once L1 has the roots that they need. [In a prover node](#lookups-before-the-proof), a lookup can also start earlier. Before it makes them, it does all the checks of a call that do not need the arguments, including that the longest ones fit. `relay-lib` encodes the inputs as JSON or for the contract.

**All the calls of a lookup in L1 are pinned to one block**, by its hash. A resolver can ask for gateways four times. The relayer checks that each lookup is of that contract and for the data that it was called with before it sends anything. It tries the gateways in order, up to 8. A status of 4xx ends the lookup, and after another error comes the next one, also if the operator does not allow the host. Each call has a limit of 16 million gas, and up to 256 KiB of result.

`ArgsLookups` runs the lookups in the background, up to 32 at once and 30 seconds each. They hold no account, no reservation and no turn to execute, so **a slow server delays only its own request**, until all 32 are busy. Then other requests that need a lookup wait, and the rest go on. A handler can have `limits` of its own, and then its lookups do not take the places of the others.

**The result is only for the inputs that it was asked with.** When it arrives, the worker makes the inputs again and compares them. If the request or a message moved to another block, or a witness changed, it looks up again. If not, it assembles, simulates and sends the call with that result, and what it simulates is what it sends.

| What happens | The result |
|---|---|
| The transaction misses its block, or the simulation fails | Is used again until a minute after the lookup started. Later attempts look up again. A handler can set another time, and check the result again on each L1 block |
| The account speeds up a transaction | Is the same, since the transaction has the same data |
| The relayer restarts | Is lost, since it is only in memory. The request has the attempts that it had left |

A lookup that fails never leads to a transaction. All failures have the code `lookup-failed`:

| Failure | `retry` |
|---|---|
| Server: timeout, connection, busy, or status 408, 425, 429 or 5xx | `after-error`, and not before the server or the client say |
| Server: any other status, a redirect, a host or an address that is not allowed, or a response that is malformed or longer than the request accepts | `never` |
| Resolver: it reverts, or returns something malformed or longer than the request accepts, or its lookup is not valid | `new-state` |
| Gateways: none gave a response, and one can later | `after-error` |
| Gateways: none gave a response, and none can later | `new-state` |
| No attempts left | `never` |
| The lookup took over 30 seconds, or the time of its handler | `after-error` |

If L1 itself fails during a lookup, the code is `unavailable` as for any other call, and the resolver is not to blame.

To add a handler, implement `ArgsHandler` and register it by payload type in `createArgsLookups`. `lookUp` gets the request, the inputs, the L1 block and a signal, and returns the arguments, with an optional check that they are still valid, or throws a `RelayRejectedError`. It has to check their length with `assertArgsFit`. If it sends anything to a server of an app, it has to be through the `OutboundClient` of the relayer.

### Lookups before the proof

A request that needs a proof can wait for it for a long time, and its lookup would only start once the proof is on L1. **If the node also runs a prover, the relayer looks up the arguments while the proof is being made**, so that the request can be executed as soon as it lands. There is no setting for this. A relayer without a prover in the same process works as if it did not exist: it does not ask other provers for their jobs, although the answer of `prover_getJobs` has all that it would need for that.

`EarlyLookups` follows the jobs of the prover. For each request that waits, it takes the job that ends first among those that cover the last message that is not proven yet, or the request itself if it needs that. It computes the witnesses for exactly the checkpoints of that job, and only if they are on L1, their last archive is the one of the job, and their root is the one in the header of the last checkpoint.

**None of this can reach a transaction.** These `ProjectedWitnesses` have a type that nothing that builds a call takes, and they only go into the inputs of the lookup. After the proof, the worker prepares the request from the start, with the root that is on L1. It uses what was looked up only if its inputs are the same, and if the handler still accepts it on that L1 block. If a shorter or a longer proof lands first, or a reorg changes any block, the inputs are others and the worker looks up again.

| Handler | Can start |
|---|---|
| Oxide withdrawal | Once the checkpoints of the job are on L1. An enclave signs for any archive, and the portal only takes one that is proven |
| Plain HTTP | Once the prover has the proof and is sending it, since the result can only be used for a minute. With [proof bundles](#exits-in-the-block-of-the-proof), once the prover makes the last part of the proof and all its checkpoints are on L1 |
| L1 resolver | Never. Its contract may read the roots, and they are not there before the proof |

**With proof bundles, the server of an app learns of the request earlier**, by as long as the last part of the proof takes. A request that goes in the same block as its proof needs its arguments before the proof is sent, and there is no time to ask for them then. Only one of the two early lookups can be that early. The other one is for when the proof is ready, if the first one failed or its result got too old. If the operator refuses the target of a request with `RELAYER_SCREENING_LIST_FILE`, its server is never asked.

The relayer looks at the requests each time that a job makes progress, and once per second. With proof bundles, it also reads the L2 blocks that the witnesses of the requests with the highest tips need, whatever their arguments are, since a checkpoint with many transactions takes the node a good part of a second. It keeps the messages of the last 8 checkpoints. That is all that it does for a request with fixed arguments, and nothing leaves the node for it.

An early lookup does the same checks as any other first, and never takes something from the requests that can be executed:

- **Attempts.** There are up to 2 early lookups for a request, and they always leave the reserved ones. All of them count in the 8 of the request.
- **Lookups at once.** They only start in places that nobody uses, up to half of those of the handler. If the worker needs a place, it stops one of them. If it needs the same lookup, it waits for the one that is running, and starts another only if that one fails.
- **Requests to servers.** They lose their place in the limits as soon as another request needs it, and only use half of the burst of a destination.
- **Results.** They have 32 of the 128 places in memory.
- **Work.** Up to about 32 units per L1 block, apart from those of the worker, and 32 requests per second to look at.

So the worst that someone can do with them is to delay the requests to one destination by the 2.5 seconds that 5 requests take from its rate, or their own request by the time limit of a lookup, if their server does not answer.

### Withdrawals from Oxide

An Oxide portal pays a withdrawal with a signature of an enclave that its registry on L1 has. The request calls `OxideWithdrawalAdapter`, and the relayer adds the witness of the message and the signature. The [client](../oxide-relay/README.md) has the protocol of the enclaves.

**This was only tested with a fake enclave and a fake portal.** The tests of the client compare its messages with those of the original code, but no end-to-end test covers a withdrawal, and none used a real enclave or portal.

**Any portal works, without a list of them in the node.** The request, the portal, its registry and its fleet are all of strangers, so the handler checks everything itself on one L1 block, in this order:

1. The call is to the adapter that the relayer knows and to its only function, and the arguments fit.
2. The portal is of the rollup, the version and the Outbox of the node, and has not paid the withdrawal. If it is frozen, the message is from before that.
3. The L2 token of the portal authorized that withdrawal in the transaction of the message, and that message is the one of the request.
4. The node has the witnesses that the enclave needs, for the archive after the last proven checkpoint, or the one where the portal was frozen. Before a proof, it is the archive after the last checkpoint of that proof, and L1 has to have it already.
5. The signing and encryption keys that the fleet returns are the ones in the registry of the portal. A fleet of another portal does not get further, and until here it has received nothing about the withdrawal.
6. What the enclave signs is that withdrawal and archive, and the signature is of that enclave.

A signature has no deadline. It is valid while L1 has the same archive after the checkpoint and the registry has the enclave, so the relayer uses it again for all the attempts of the next hour, and checks both on the block of each one, and that the checkpoint is proven. While it waits for an enclave, it looks at the archive every 12 seconds. If L1 replaces it, the request to the enclave ends, and the next lookup asks for a signature of the new one.

| Limit | Value |
|---|---|
| Time for the keys | `RELAYER_OXIDE_ATTESTATION_TIMEOUT_MS`, 15 seconds by default and 30 at most |
| Time for the signature | `RELAYER_OXIDE_FINALIZATION_TIMEOUT_MS`, 90 seconds by default and 180 at most |
| Requests at a time | 8, with 2 for the same app and 2 to the same destination. They also count for the limits of all apps |
| Size of a request | 1 MiB. Only the effects of the L2 transaction change it. With the most that one can have, it is under a quarter of that |
| Attempts | The 8 of the relay request. A lookup needs two at most: one for the keys and one for the signature. An early lookup leaves two |

The keys of an enclave are remembered for 5 minutes, for the same portal, registry and exact URL, and compared with the registry before each use. After a failure, the next lookup tries the same enclave once more, and then asks the fleet for another. If the fleet says that it no longer has that enclave, or if the enclave refuses or signs something else, it asks at once. All those failures are `after-error`, with a wait of at least a minute if the fleet has no enclaves or its answer is not valid. So is any status or redirect that is not of its router, with a wait of ten minutes, since the attempts of the request are the limit.

## Requests to servers of apps

Some requests need arguments from a server, and the app chooses its URL, directly or through an L1 contract. **All those HTTPS requests go through one `OutboundClient`**, which trusts neither the URL nor the server. The [handlers](#arguments-from-elsewhere) share it, and it only exists if one of them needs it. The L1 RPC, the private endpoint and the remote signer of the operator never go through it, and it does not have their URLs or credentials.

`send` makes one request for a relay request, and returns the response if its status is a success. `createFetch` returns a function like `fetch`, for a library that takes one. Each request has its own connection.

| What | Rule |
|---|---|
| URL | HTTPS with a host name and the default port, without user or password. IP addresses are rejected in all their forms. `parseServerUrl` in `relay-lib` has the rule, so the builders for apps reject other URLs too. The client also rejects a URL over 16 KiB |
| Host | One of `RELAYER_ALLOWED_HTTP_HOSTS`, if it is set. See [below](#which-hosts) |
| Address | Every address that DNS gives for the name has to be a unicast one of the public Internet. They are checked as the socket takes them, so a name cannot change in between. IPv6 addresses that contain an IPv4 one, such as those of NAT64, are rejected, so **on a network that only has IPv6 and uses NAT64, servers without IPv6 cannot be reached** |
| Redirects | Never followed |
| Headers | A fixed `user-agent` and `accept-encoding`, and from the handler only `content-type` and `x-oxide-tee`. There are no cookies, credentials or proxies |
| Certificate | Always verified, also with `NODE_TLS_REJECT_UNAUTHORIZED=0` |
| Time | 5 seconds from the DNS lookup to the last byte of the response |
| Size | 256 KiB for the body to send, 256 KiB for the one of the response, also if it is an error, and 16 KiB for its headers. The connection closes if it receives 32 KiB more than the body can have. Compressed bodies are never read, so a compressed success is rejected, and a compressed error only has its status and headers. Responses are small, and there is nothing to gain from decompressing what a stranger sends |

**Attempts.** A relay request has 8 in its whole life, over all its servers, retries and callbacks. The store records each before the request leaves, so neither a crash nor a reorg gives more. A lookup [before the proof](#lookups-before-the-proof) of the relay request leaves one for later. A handler can send its requests with a profile that has another time, size and number of attempts to leave, and places of its own among the 32. The record goes away with the relay request, so one that the store dropped because it was full starts again if another block includes it.

**Limits for all apps together.** There are 32 requests at a time at most, 4 for the same app and 8 to the same destination, and each destination gets 2 per second after a burst of 10. The client never waits: a request over a limit fails with `busy`, says when to come back, and does not use up an attempt. A destination is a registrable domain, since whoever has a domain can make any number of names under it. It comes from the public suffix list, with its private suffixes too:

| Host name | Destination |
|---|---|
| `a.example.com`, `b.example.com` | `example.com` |
| `a.example.co.uk` | `example.co.uk` |
| `alice.github.io`, `x.alice.github.io` | `alice.github.io` |
| A suffix itself, such as `github.io` | That name alone, without the names under it |

The list is the one in the pinned version of `tldts`, and the relayer never downloads another. The customers of a provider that is not in it share their limits.

**Errors.** An `OutboundError` has a `reason`, and `retryAfterMs` if the same request can have another result later: after a timeout, a failure of the connection, or a status of 408, 425, 429 or 5xx. That is 5 seconds after the first attempt and three times as long after each one, up to an hour, with a random part. A longer `Retry-After` of the server counts, up to an hour too. Whoever calls decides if it tries again. Error messages have nothing that the app or the server chose.

| Metric | What it counts |
|---|---|
| `aztec.relayer.outbound.request_count` | Requests to the servers of apps, with `ok` or the reason of the error in `aztec.status` |

An attacker can still:

- Use up the slots with many apps and domains, each with slow servers. The names that hosting and dynamic DNS providers in the list give away count as domains. An attempt takes one for 5 seconds at most, and each 8 attempts cost a relay request. Withdrawals from Oxide take one for up to 90 seconds by default, but only 8 of the 32. So the slow fleets of four apps can delay all the withdrawals from Oxide, and nothing else.
- Slow down the lookups of other apps at the same destination, by making requests to it.
- Make the relayer open connections to port 443 of any public address, including those of the operator. It only sends something after it verifies a certificate for the name in the URL.
- Send useless TLS records for the 5 seconds of an attempt, since the limits of size count what is in them. They take bandwidth, and no memory.
- Learn the IP address of the relayer, and which requests it is trying to execute.

### Which hosts

With `RELAYER_ALLOWED_HTTP_HOSTS`, the requests only go to the hosts in the list, whoever chose the URL: an app, an L1 contract with its gateways, or a withdrawal from Oxide. The client checks it before anything else happens for the request, so another host gets no DNS query, no connection, no place and no attempt. The list does not turn on the kinds of servers that are off, and all the rules above also hold for the hosts in it.

- **Names are exact.** `example.com` does not allow `api.example.com`, and there are no wildcards. Upper case, a dot at the end and the two forms of an international name do not matter.
- **An entry is only a name.** The node does not start with an empty list, nor with an IP address, a scheme, a port, a path or a name without a dot.
- **A URL that points to another host is refused, not changed.** A request that names such a server itself, for HTTP or for Oxide, is left out before it takes a turn, a wait for a proof, a place for a lookup or one among the exits of a bundle, and a restart with another list executes it. It can still be settled. The gateways of a resolver are only known when it is called: it can name other gateways in a later block, so it is called again as after any [failure of its gateways](#arguments-from-elsewhere).
- **It limits names, not who is behind them.** Whoever controls the DNS of a name in the list still decides where it leads, within the public Internet.

## Screening

An operator can have the relayer look at the L1 addresses that take part in each call before it executes it. This is off by default, and there is no list or service by default. **If a check that is on does not give a clear answer, the call is not sent.** The relayer never skips a check, and never changes to another method.

| Who checks | Setting | How |
|---|---|---|
| List | `RELAYER_SCREENING_LIST_FILE` | A file with one address per line. Empty lines and what follows a `#` are ignored. The node reads it when it starts, and does not start if it cannot read it, if it has no addresses or if one is wrong. To change the list, restart the node |
| Service | `RELAYER_SCREENING_URL` | One `POST` per address, with the body `{ "from": "0x...", "chain": ..., "verification_hash": ... }`. The last two are only there if they are set. The key goes in the `x-api-key` header |

With both, the two have to accept the call. The list goes first, and the service learns nothing about a call that the list refuses. With only the list, no address leaves the node.

The service clears an address with an HTTP status 2xx and a JSON object that has `is_compliant: true`. With `false` it refuses it, and anything else is a failure, including redirects. Its URL is used as it is, can be on a private network, and does not need `https`. The relayer does not show the URL or the key in its logs, errors, metrics or status.

### Which addresses

| `RELAYER_SCREENING_METHOD` | Finds | Needs |
|---|---|---|
| `simulateV1` (default) | The target, the contracts that emit logs, and who sends and receives ETH and ERC-20, ERC-721 and ERC-1155 tokens | `eth_simulateV1` with `traceTransfers` on `ETHEREUM_HOSTS` |
| `trace` | All of those, and every other address that is called or created, or whose code runs, even if it leaves no log. This includes the one that a called account delegates to with EIP-7702 | `debug_traceCall` with `callTracer` and JavaScript tracers, and `eth_getCode`, on `ETHEREUM_DEBUG_HOSTS`, or on `ETHEREUM_HOSTS` if that is not set. In practice, [a node of the operator](#what-a-trace-costs) |

The addresses are those of the exact transaction: same sender, gas, fees and L1 block as in the simulation that decides whether to send it. They include contracts that take part in all calls, such as the executor, so the service has to clear those too. When the relayer prepares a call again, it looks for its addresses again.

A log counts as a transfer if it has the shape of one, so a contract can add addresses that did not receive anything. It cannot remove any.

### What happens to a refused call

| Reason | Next try |
|---|---|
| The target itself is refused, the call needs more gas than `RELAYER_SCREENING_TRACE_MAX_GAS`, or the request used up its answers of the service | None, unless another block includes the request or the node restarts |
| Another address is refused, there are too many, the trace is too large, or the call works in the simulation and fails in the trace | In a later L1 block, since the call can do something else then. Waits longer after each one |
| The service or the trace failed | After 1 second, then 2, up to 15 minutes. While the last call could not be screened, the state of the relayer is `retrying` and `lastError` says why |

A target can cause such a failure, for example with so many addresses that a slow service does not answer about all of them in time. The failure only holds back the request that found it: L1 counts as working, the other requests go on, and so do the settlements, the sync of the node and its other roles. The metric `aztec.relayer.execution.rejected_count` has the refusals as `screened-out` and the failures as `screening-failed`.

The relayer does not ask the service anything at startup, so a wrong URL or key only shows with the first call.

### Screening limits

Calls are code of strangers, who can want to use up the quota of the service or the time of the others. So a call is only traced and screened if it earns enough in its simulation, and there are these limits:

- **Addresses per call**: `RELAYER_SCREENING_MAX_ADDRESSES`. A call with more is not sent, and the service is not asked about it.
- **Per address**: 5 seconds, and one more try if the service could not be reached, took too long, or answered 429 or 5xx. Up to 64 KiB of answer.
- **Per call**: 12 seconds, with 4 addresses at once.
- **Per request**: 16 times `RELAYER_SCREENING_MAX_ADDRESSES` answers in all. The request is not tried again after that.
- **Per L1 block**, there is no limit for the service alone. The [work of the worker](#limits) allows for 32 calls, with up to `RELAYER_SCREENING_MAX_ADDRESSES` new addresses each. That is 2,048 with the default, if every call offers enough and one of its addresses is refused last.
- **Answers are used again for 5 minutes**, also in other calls, and up to 2 more for a settlement. So the service can take that long to have an effect on an address that it had cleared. Failures are not remembered.

### What a trace costs

`callTracer` copies the input and the output of each call, so a target can make a trace take much more memory than its gas suggests. In geth 1.16, a target with 300,000 gas needed more than 4 GB, and the timeout of geth did not prevent it. So the relayer first runs a small JavaScript tracer, which adds up what the trace would copy and keeps nothing, and only asks for the trace if that is below 24 MiB. There is one trace at a time.

**The 24 MiB is a limit on what the relayer asks for, and does not guarantee how much memory the L1 client takes.** With it, the most expensive calls that we tried in geth took 0.2 GB and 0.4 seconds. Another call, client or version can take more.

**So `trace` needs a node that the operator runs**, such as geth: hosted RPCs usually do not run JavaScript tracers, and many do not have `debug_traceCall`. Use a separate one for this, in `ETHEREUM_DEBUG_HOSTS`, with a limit on its memory, so that the Aztec node does not depend on the L1 client that traces.

For an RPC without JavaScript tracers, `RELAYER_SCREENING_TRACE_MAX_GAS` replaces that check with a limit on the gas of the transaction, and **the operator accepts what a trace with that gas can take**. In geth, a target took 0.3 GB with 50,000 gas, 0.9 GB with 100,000 and 2.6 GB with 200,000. The limit counts the whole transaction, with what the executor and the proofs of its messages take. So one that is low enough to be safe refuses most honest calls, for good.

### Screening of settlements

A [settlement](#getting-paid) can pay the relayer of someone else: a prover of the operator won the latency tip of a request that the other relayer executed, and both are paid when it is settled. So the same list and service also check that payee. This does not depend on `RELAYER_SCREENING_METHOD`, and applies in all the modes.

- **A request whose payee is refused, or without a clear answer, is left out**, and the others are settled. The payees in a batch are checked again in the events of its last simulation, right before it is signed.
- **What pays only the operator does not wait for the service**, which is asked in the background and only when the request would be settled otherwise. The payees of the operator are never checked.
- After a refusal or a failure, the relayer asks again after 5 minutes, then 10, up to 6 hours. A payee in the list is out until the node restarts with another list. None of this changes the state of the relayer.
- **The operator gives up the latency tip meanwhile.** It stays in the vault, and anyone else can settle the request. The relayer then collects the tip as usual. Until that, `aztec.relayer.settlement.owed` includes it and `is_done` stays at 0.

A stranger can make the relayer ask about new payees, but only with requests whose tip was won by a prover of the operator and is worth more than half of the gas to settle them. It asks about 20 payees at a time, 4 at once. These answers do not count for the limit of any execution.

### What it does not promise

- **The block can be different from the check.** Other transactions can come first, and a target can tell a simulation from a real block. The transaction that is mined can then reach addresses that nobody looked at. A route that is not `public` makes this less likely, not impossible.
- With `simulateV1`, an address that is called and leaves no log is not seen, if it is not in a transfer either. Nor is the one whose code runs in an account that delegates to it with EIP-7702.
- Neither method sees addresses that are only in the arguments or in the storage of a contract, or tokens that do not emit the standard events.
- Of the [settlements](#screening-of-settlements), only who else they pay is screened. A settlement can also give credit back to an app on L2, and count tips and fees as balances of others in the vault, which it does not send. The transactions that collect are not screened, since they pay the operator.
- The servers that give [arguments](#arguments-from-elsewhere) are asked before the call exists, and so before it is screened.

## Execution

The `RelayWorker` decides which requests to execute, when, and when to try again. It polls every second and does this:

1. Updates its queue with the requests that changed in the store, and looks at the tips of the L2 chain of the node.
2. If an account is free, takes the requests that are due, one at a time. If a request can pay enough, assembles its call. If the request leaves arguments to the relayer, looks them up in the background first, and takes the request again when they are there.
3. Simulates each call and gives it to the sender, in the background. There are at most 4 of these at once.

The worker runs apart from the sync of the node, sequencing and proving, and none of them waits for it.

### Who owns a request

A request must not be executed twice, and must not be lost. The first of these records that applies decides who can execute it:

| Record | Who owns the request | Until |
|---|---|---|
| Receipt of the executor on L1 | Nobody can execute it again, whoever did. In a final block, the worker closes the request | An L1 reorg undoes it |
| Transactions with the key `execute:<id>` in the journal of [L1 accounts](#l1-accounts) | The account and nonce that signed. Nothing else is signed while one can land in its target block, or while a reorg can undo its outcome. After a miss, only that account can try again | Another transaction uses the nonce in a final block |
| Mark `attempted` in the store, from `retain` | This relayer, which may be about to sign | The request is settled. If nothing was signed, the worker takes the mark away, except as described below |
| Reservation in `RequestReservations` | One part of the relayer, which is preparing the call | It ends the reservation, or the process stops |

The mark is saved before anything is signed, and the journal before any signed byte leaves the process. So this is what a crash or an error leaves behind:

| It happened | After a restart |
|---|---|
| Before the mark | The request is tried as if it were new |
| Between the mark and the journal | There is no transaction in the journal and no receipt. The worker takes the mark away and tries again |
| After the journal, whether or not the transaction was sent | The transaction may land. The worker waits until it does or misses its target, and then tries again with the same account |

If the process stops between the mark and the journal, and the request can no longer be executed after the restart, the mark stays. It takes up a place in the store until its deadlines are final on L1, when the [settlement](#getting-paid) finds that the vault owes nothing for it.

The worker does not trust the sender about this. It looks in the journal after each call, whether the sender answered or threw. If the sender says that it sent a transaction that is not in the journal, the worker logs an error and leaves the request alone until the relayer restarts or another block includes it.

If a transaction for a request reverts in a final block, the worker does not try that request again. Its target may only work in simulations, and each attempt costs gas.

**Every part of the relayer that executes requests has to reserve them in the same `RequestReservations`**, whatever the route, and use `getExecutionWorkKey` in the journal.

### When a request is executed

| Timing | A request can be executed once |
|---|---|
| `l1-checkpoint` (default) | Its block is in a checkpoint that was mined on L1. The sender checks that again right before it signs and right before it sends, by the hash of the block. It asks the node, which can take some seconds to notice an L1 reorg |
| `l2-block` | An L2 block of the node has it, even if it is not on L1. **Any proposer can make the relayer lose money**, up to a limit at once |
| `mempool` | Its L2 transaction is in the mempool of the node, or an L2 block has it. **Anyone can make the relayer lose money**, up to a limit at once. See [Executions from the mempool](#executions-from-the-mempool) |

**With `l2-block`, a proposer can get L1 calls for free.** It sends the other nodes a block with a request for a call of its own, waits until a relayer executes it, and never publishes the checkpoint. The block is gone, and nobody pays the relayer. It can do that again each time that it is its turn. With `l1-checkpoint`, it has to publish the checkpoint first, with the attestations of the committee.

**No timing makes the payment certain before the proof.** If an epoch is not proven in time, or an L1 reorg removes a checkpoint, all the executions of its requests that did not wait for the proof lose their payment at once. Their transactions can go in later blocks, but nothing forces that. So the [limit](#what-the-relayer-has-in-flight) counts them with `l1-checkpoint` too.

Whatever the timing, a request that needs a proof waits for it. This does not use L1, and the worker looks at the request again as soon as the node sees the proof or prunes a block.

A request is no longer tried after its deadline, nor 24 hours after the L2 block that its transaction was built on. `RELAYER_MONITORING_WINDOW_S` can change the second limit, up to 7 days, the longest that the ledger accepts. If a request leaves the L2 chain, the worker stops. If another transaction or block includes it, it starts over, but what the journal says still applies.

By default, only requests for the executor with ID 0 in the vault are executed. The others are ignored, since an operator should decide which executors to call with `RELAYER_EXECUTION_AUTHORITY_IDS`.

#### A timing for each app

`RELAYER_EXECUTION_TIMING` is for all the apps that are not in `RELAYER_EXECUTION_TIMING_BY_APP`. So an operator can take the risk of an early execution only for the apps that it trusts:

```text
RELAYER_EXECUTION_TIMING=l1-checkpoint
RELAYER_EXECUTION_TIMING_BY_APP=<L2-app-address>:mempool,<another-L2-app-address>:l2-block
```

- **It says when, and not if.** An app that is not in [`RELAYER_ALLOWED_APPS`](#which-apps) is not executed, whatever its timing is. The log says which apps have a timing for nothing. A request that needs a proof waits for it.
- **A timing can also be later than the general one**, such as `l1-checkpoint` for one app on a node with `mempool`.
- **All the apps share one [limit](#what-the-relayer-has-in-flight).** Those with an early timing can take all of it, and the others then wait.
- **The node only looks at its mempool if an app that is allowed has `mempool`**, and does not run a transaction there if all its requests are of other apps.
- The node does not start with an empty list, an app that is there twice, or an entry that is not an app and one of the three timings.

A change needs a restart. The relayer still follows and settles what it signed before that, and signs nothing else for a request until its new timing says so.

### Which apps

With `RELAYER_ALLOWED_APPS`, the relayer only executes the requests of the L2 apps in the list. An app is the contract that called the ledger, which authenticates it, so nobody can make a request in the name of another one. The L1 contract that the request calls does not matter. Without the setting, all the apps are allowed. **An empty list, or one with an entry that is not an app, stops the node when it starts.**

The requests of other apps are left out before the relayer spends anything on them: they are not priced, simulated or screened, no server or resolver gets a call for them, and they take no account, turn, attempt or part of the limit. The sender checks the app again right before it signs, whether the transaction goes alone or in a bundle with a proof.

**What the relayer is owed does not depend on the list.** If an app leaves it, the relayer still follows the transactions that it had sent, and settles and collects for all the apps. It signs nothing more for a call of that app. If one of its transactions was not mined, the next execution of another app can use the nonce. The request keeps its place in the store until its deadlines are final on L1, as after a [crash](#who-owns-a-request).

The requests of other apps stay in the store as the rest do, and a restart with another list executes those that are not too old. Two limits do not know about the list. A store that is full [drops the lowest tips](#requests), whatever their app is, so a flood of requests with high tips from other apps can push out those of the list. In the mempool, a transaction has to be read to know its apps, and all of them share the 2000 per slot.

### Which requests

The operator can turn each kind of payload on and off, in any combination:

| Payload type | Setting | Default |
|---|---|---|
| Vanilla, which brings all the arguments of its call | `RELAYER_VANILLA_ENABLED` | `true` |
| L1 resolver | `RELAYER_L1_RESOLVERS_ENABLED` | `true` |
| Plain HTTP | `RELAYER_APP_SERVERS_ENABLED` | `true` |
| Oxide withdrawal | `RELAYER_OXIDE_ENABLED` | `true` |

With `RELAYER_ALLOWED_OXIDE_PORTALS`, the relayer only finalizes the withdrawals from Oxide of the L1 portals in the list. The portal is the one in the call that the request commits to, which has to be exactly a withdrawal through the adapter. **An empty list, or one with an entry that is zero or not an L1 address, stops the node when it starts.**

**The list only limits that kind of payload.** The call of any other kind can also reach the adapter or a portal, directly or through another contract. To execute only withdrawals from Oxide through some portals, turn off the other kinds:

```text
RELAYER_VANILLA_ENABLED=false
RELAYER_L1_RESOLVERS_ENABLED=false
RELAYER_APP_SERVERS_ENABLED=false
RELAYER_OXIDE_ENABLED=true
RELAYER_ALLOWED_OXIDE_PORTALS=<approved-L1-portal-addresses>
```

Each token of Oxide has one L1 portal, and its notes only come from deposits in that portal and from other notes of the token. So the funds of such a withdrawal entered that token through its portal, however many private transfers there were. That depends on the contracts of the deployment, so list only portals that you trust. It says nothing about who made the deposit, nor about what the withdrawal does next.

`ExecutionPolicy` has these rules, those for the [apps](#which-apps) and the [hosts](#which-hosts), and the [timing](#a-timing-for-each-app) of each app. All the ways to an execution ask it, so what the section above says of the requests of other apps also holds for the requests that it does not allow. Nothing is asked for them, not even of the fleet that they name, nothing is signed, and what the relayer executed under other rules is still followed and settled. A request that cannot be decoded is left out too. If the store cannot be read, the relayer waits and tries again. A payload type without an entry in the policy is never executed, so a new one starts off until somebody adds a setting for it.

The relayer asks again each time that it starts, and keeps no answer. If you allow more later, it executes the requests that it had left out, if they are not [too old](#when-a-request-is-executed). `aztec.relayer.execution.rejected_count` has those that it leaves out, as `app-not-allowed` or `payload-not-allowed`.

**A transaction that was signed before you changed the rules can still be mined.** The relayer does not cancel it. If it was not mined, the next transaction of that account uses its nonce, and only one of the two can be. To stop it:

- With the route `protect` or `builders`, wait until its last block. That is the next L1 block, or the last of `RELAYER_PRIVATE_RPC_MAX_BLOCKS`. The endpoint and the builders were asked not to include it later.
- With the route `public`, the mempool can keep it. Stop the node, and send a transaction from that account to itself with the same nonce and fees at least 10% higher. Before you start the node again, put another account in its place, since the relayer [stops using an account](#l1-accounts) whose nonce was used by a transaction that it does not know. This also works for the other routes, and is the only way to be certain.

### When it tries again

| Result | Next try |
|---|---|
| `when-proven` | When the block is proven, or after a prune |
| `new-state`, or a transaction that missed its block | After 1 L1 block, then 2, then 3, up to 50, counted from the block that the last try was based on, or from the one before the last block that could have the transaction. A change of L1 block in the middle is forgiven once |
| A transaction that a private endpoint accepted, and that missed [all its blocks](#several-blocks-for-each-transaction) | At once, however many times it happens. While others are due, they take turns with it |
| `unprofitable`, which is a `new-state` | The same, or as soon as the base fee of the next L1 block is low enough for what the request pays. If no base fee is, only the same |
| `after-error` | After 1 second, then 2, then 4, up to 15 minutes, or longer if a server asks for it |
| `never` | Only if another transaction or block includes the request |
| L1 or a store does not answer, or the node does not say where its chain is | The whole worker waits, up to 64 seconds, and reports it in the status of the relayer. The requests are not penalized |

### Limits

Requests come from strangers, and one that fails costs them only an L2 transaction. So the work does not grow with the number of requests:

- **Per L1 block**, the worker does 32 units of work. Trying a request that pays enough is one, and each message to prove is one more, including its own if it needs that proof. If the relayer tried to execute it before, looking up what happened is one more. Starting a lookup of arguments is one more too, and the request counts again when it has them. The last request that starts can go over the limit.
- **Without enough payment**, a request is rejected before the worker looks for its messages. It is not work, unless only the fee of the protocol makes the payment too low, since that takes a read of L1 and counts as one. Nor does the worker notice then if someone else executed the request, unless the relayer had tried to. The store keeps it until it pays enough or its deadline passes. What a request pays is an upper bound here, so one can still pay too little in its simulation.
- **While it waits for a proof**, a request is not work either. [Lookups before the proof](#lookups-before-the-proof) have a limit of their own.
- **Per poll**, it looks at 32 requests, including those that turn out to wait for a proof or to pay too little. A flood of new requests can delay others by the time that it takes to look at each once.
- **Per request**, the wait after each failure is longer than the last.
- **Without a free account**, it does not read L1 or assemble calls.

Requests take turns in five orders: the highest relay tip, the earliest deadline, the longest wait, the longest wait among those that failed before, and the longest wait among those whose [arguments](#arguments-from-elsewhere) just arrived. The first three are only for requests that never failed. So requests with high tips or short deadlines cannot keep the others waiting for good, and requests that fail get at most one turn in four while there are others that never did. The queue is in memory, and a restart tries again the requests that were waiting.

## Sending

The `L1RelaySender` chooses the account and the fees, decides if a call is worth it, and signs and sends the transaction. Two rules have no exceptions:

- **On mainnet, an execution only goes to the private endpoint.** No error, timeout, restart or setting sends it anywhere else.
- **Nothing is signed that was not simulated on the last L1 block, or that does not earn enough there.** This includes each retry. The block is checked right before asking the signer, and again before sending, since another one can arrive while the signer works. The transaction is not sent then.

### Routes

| `RELAYER_EXECUTION_ROUTE` | Where the transactions go |
|---|---|
| `protect`, the default | Only to `RELAYER_PRIVATE_RPC_URL`, which has to have the API of [Flashbots Protect](https://docs.flashbots.net/flashbots-protect/overview) |
| `builders` | Only to the [L1 builders](#l1-builders) of the operator with the `exit` use. **Experimental** |
| `public` | To the L1 RPC of the node, where everyone can see them. Not available on mainnet, since anyone can copy the call, be first and earn the payment |

**If you set neither the route nor the endpoint, executions go to Flashbots Protect in its [fast mode](#fast-mode).** The endpoint is then the [relay of Flashbots](https://docs.flashbots.net/flashbots-auction/advanced/rpc-endpoint): `https://relay.flashbots.net` on mainnet, and `https://relay-sepolia.flashbots.net` on Sepolia. Other L1 chains have no default, so the node does not start there without an endpoint or another route. No default executes anything by itself, since that needs a [mode](#modes) that does. When the node starts, its log says the route, its server and whether it is fast.

The private endpoint gets each transaction with `eth_sendPrivateTransaction`, never with `eth_sendRawTransaction`. An ordinary RPC does not have the first method, so a wrong URL makes the request fail instead of showing the transaction to everyone. For the same reason, the URL cannot have the host and port of one of the `ETHEREUM_HOSTS` or `ETHEREUM_DEBUG_HOSTS`. On mainnet it has to use `https`. The request asks to include the transaction in one of [the next blocks](#several-blocks-for-each-transaction), and to show nothing but its hash to searchers.

#### L1 builders

**Experimental: it was never tried with a real builder.** With `RELAYER_EXECUTION_ROUTE` set to `builders`, each execution goes alone to one or more [builders](../ethereum/src/private_bundles/README.md#builders), to all of them at the same time, as a bundle with one transaction. No relay is in between. It needs no prover, and does not depend on `RELAYER_PROOF_BUNDLES_ENABLED`.

- **They are the ones in `L1_BUILDER_IDS` with `exit` in their `L1_BUILDER_<ID>_USES`.** The node does not start without any.
- **On Ethereum mainnet, without `L1_BUILDER_IDS`, they are all the [default builders](../ethereum/src/private_bundles/README.md#default-builders)**: Titan, BuilderNet, Quasar, Bombora and Eureka. **Each of them then sees every execution before L1 has it**, with its call, its payee and its account, also if another one builds the block. You trust all five not to copy it, show it to others, or keep it to mine it later. A list in `L1_BUILDER_IDS` replaces them all.
- **Each transaction is only for the next L1 block.** If none of those builders makes it, the relayer simulates the call again and signs another transaction for the block after it, with the same account and nonce. `RELAYER_PRIVATE_RPC_MAX_BLOCKS` and the other settings of the private endpoint are errors with this route.
- The bundle does not let its transaction revert, so a builder that follows it leaves out an execution that fails, which then costs nothing.
- An execution goes to nobody else, whatever the builders answer. If one accepts it, the relayer waits for the block. If none does, or the answer is not clear, it waits longer before each new try, as with the private endpoint.
- The refunds of BuilderNet go to [the payee](../ethereum/src/private_bundles/README.md#refunds).

#### Fast mode

Whoever sees the call before it is mined can copy it and earn the payment. `RELAYER_PRIVATE_RPC_FAST` changes who that is, as [Flashbots says](https://docs.flashbots.net/flashbots-protect/settings-guide#fast):

| `RELAYER_PRIVATE_RPC_FAST` | Who sees the call | Who sees only its hash |
|---|---|---|
| `true`, the default | Flashbots, **all the builders that it has registered**, and searchers that run in secure enclaves (TEEs). These searchers see everything but the signature, also of the transactions that failed | The other searchers |
| `false` | Flashbots and its block builder | Searchers |

The fast mode reaches more blocks, since the transaction can be in the block of any of those builders. You then trust all of them not to copy the call or show it to others. Without it, a transaction only gets mined when Flashbots builds the block, so it can take longer. **To turn it off, set `RELAYER_PRIVATE_RPC_FAST` to `false`.** Flashbots does not document which builders it reaches on Sepolia. An endpoint of someone else decides what this setting does, if anything.

It also changes the MEV refunds. If a searcher earns something from a transaction, Flashbots gives back 50% of it in the fast mode and 90% without it, and the rest goes to the block.

#### Several blocks for each transaction

A private transaction only lands if a builder that has it makes the block. So the relayer asks the endpoint to include each one in any of the next three L1 blocks. `RELAYER_PRIVATE_RPC_MAX_BLOCKS` changes that number. It is a maximum, and the relayer uses fewer blocks, down to one, if the request does not allow more:

- **Fees.** The base fee can go up by an eighth in each block, so the transaction can pay up to 26.6% more base fee in the third block than in the next one. That has to fit in `L1_GAS_PRICE_MAX` with the whole priority fee, in the balance of the account, and in what is left of `RELAYER_MAX_IN_FLIGHT_WEI`. The request also has to be [worth it](#what-is-worth-it) at that price.
- **Time.** The last block has to be expected before the deadline of the request and the end of `RELAYER_MONITORING_WINDOW_S`, and before the arguments that the relayer looked up and the answers of the screening service get too old. The relayer counts 12 seconds for each block.

**A block number is not a time.** If L1 misses slots, the last block can be later than all of those times. After the deadline of the request, the executor rejects the call. Flashbots says that it does not include transactions that revert. With an endpoint that does, the relayer pays for the gas and gets nothing.

There is one request to the endpoint for each transaction, whatever the number of blocks. The relayer still looks at each L1 block, so it sees at once if the transaction is mined in the first one. This is what it does if it is not:

| What the endpoint said | Next try |
|---|---|
| It accepted the transaction, and none of the blocks has it | At once, for the block after the last one, with the same account and nonce, a new simulation and new prices. This does not make later tries wait longer |
| It refused it, or there was no clear answer | It may have the transaction, so the account waits for the last block too. Then [each try waits longer](#when-it-tries-again) |
| Nothing, since the relayer did not send it, such as when L1 has another block by the time that it is signed | The account only waits for the next block. Then each try waits longer |

A restart tries again as soon as the last block passes, whatever the endpoint said.

**More blocks need fewer simulations, signatures and requests, but they have a cost:**

- **Each account is busy for longer**, up to the last block. Nothing takes a signed transaction back, so this is so even if someone else executes the request in the first block. The transaction of the relayer can also still be mined after that. It then reverts, and costs gas if the endpoint includes transactions that revert. With many requests at once, add accounts or use fewer blocks. With one account and 25 blocks, the relayer can warn that no account has been free for 5 minutes although nothing is wrong, since that is how long those blocks take.
- **Prices, L2 and the target have more time to change** after the only simulation. The relayer does not simulate again until the last block passes.
- **Each transaction takes more of `RELAYER_MAX_IN_FLIGHT_WEI`** until it is mined, since it counts at its highest price.

With `1`, each transaction is only for the next block, and the relayer makes another one for each block that it misses. Only executions that go alone to the private endpoint have several blocks. [Those that go with a proof](#exits-in-the-block-of-the-proof), the proofs, the settlements and the routes `builders` and `public` always have one.

#### Identity and refunds

The node has one identity for all its private endpoints, for the executions and for the [proofs](../prover-node/README.md#private-attempts) with the route `protect`. A prover without a relayer has one too. The builders have [other keys](../ethereum/src/private_bundles/README.md#keys).

Flashbots demands that each request is signed, and knows its sender by that key. It pays the gas refunds of the sender to it, and uses it for its statistics and to cancel transactions. The key is not that of the account that signs the transaction, and needs no funds. **Do not use this key for anything else.** It is, in this order:

1. `RELAYER_PRIVATE_RPC_AUTH_KEY`, if it is set. It cannot be the key of an account of the node.
2. The one in the file `relayer-private-rpc-key` of `DATA_DIRECTORY`, which only its owner can read.
3. A new one, which the node saves in that file. This only happens if there is no file.

When the node starts, its log says the address of the key and where it comes from. **Back up the file, or keep the key in the variable.** To change it, set the variable, or move the file away for the node to create another one. The node never writes in a file that exists.

If several nodes start at once for the first time with the same directory, all of them use the key that was saved first.

If the node cannot read the file, or cannot save a new one, it uses a temporary key until it restarts, so that the executions and the proofs go on. The latter also happens on a file system without hard links. An error in the log and in the status has the address of that key, and says that the one in the file is not used. Meanwhile **you lose the reputation of the saved identity at the endpoint, and nobody can cancel there what it sent**, unless they sign with the saved key. Fix or restore the file and restart the node. This is only for the file: with a wrong key in `RELAYER_PRIVATE_RPC_AUTH_KEY`, the node does not start.

These refunds go to the payee of the relayer, if Flashbots pays any. Without a relayer there is no payee, so they go to the key:

| Refund | How it goes to the payee |
|---|---|
| Gas, when a transaction could have been mined for less | The relayer asks once, when it starts, with [`flashbots_setFeeRefundRecipient`](https://docs.flashbots.net/flashbots-auction/advanced/rpc-endpoint#flashbots_setfeerefundrecipient). Flashbots does this for the key, not for each transaction |
| MEV, when a searcher earns something from a transaction | Each request names the payee, for the share that Flashbots gives in that [mode](#fast-mode) |

- **A key only has one recipient of gas refunds, wherever it is used, and the last request wins.** If two deployments with different payees share a key, or one has a copy of the key file of the other, the gas refunds of both go to the payee of whichever asked last. Give each its own key.
- Flashbots has no way to look up who the recipient is. So if you set `RELAYER_PRIVATE_RPC_AUTH_KEY`, the relayer warns and leaves it as it is. Set `RELAYER_PRIVATE_RPC_DELEGATE_REFUNDS` to `true` to send them to the payee instead.
- With `false`, the relayer never asks. The gas refunds then go to the key, or to whoever it delegated them to before. That does not change the MEV refunds.
- If the request fails, or Flashbots confirms another recipient, the relayer warns, shows it in its status, and tries again after a minute, then after twice as long each time, up to an hour. Meanwhile it is not confirmed who gets the gas refunds: the payee if only the answer was lost, or else the key, or whoever it delegated them to before. The executions, settlements and proofs do not wait for it, and nothing goes to another endpoint.
- **Refunds are not income.** They depend on Flashbots, so no check of what an execution earns counts them, and no metric has them. The margin in [What it earns and pays](#what-it-earns-and-pays) is lower than the real one by that much.
- With endpoints other than `relay.flashbots.net` or `relay-sepolia.flashbots.net`, the relayer does none of this, and the endpoint decides what it does with refunds.

### What is worth it

An execution earns the gas payment of the executor and the relay tip, without the fee of the protocol, at the price of AZTEC in the rollup. It costs the gas of the transaction, and later that of its [settlement](#what-it-costs). What is left has to be at least `RELAYER_MIN_PROFIT_WEI`, which is `0` by default, both with the gas of the simulation and with all the gas that the request pays for, which is its `maxTotalGasLimit`. If the transaction can be in [several blocks](#several-blocks-for-each-transaction), so it has to be in the next one and also in the last one, at the highest base fee that it can have. It does not include what the relayer loses when a transaction reverts, nor what the node costs, so set it above that.

**The settlement counts as 230,000 gas**, what a request takes [if it is settled alone](#what-it-costs) and its app and payee were paid before, after the Glamsterdam upgrade of L1. One more in a batch takes less, and so does any of them before the upgrade. That is at the price that the relayer [waits for](#when-it-settles): the low base fee plus the current `eth_maxPriorityFeePerGas` suggestion, and never more than `RELAYER_SETTLEMENT_MAX_GAS_PRICE_GWEI`. While it does not know the low base fee, it uses the one of the next L1 block. The gas payment only pays for the execution, so **a request without a tip is almost never worth it**, even with a minimum of 0. The [tip that the SDK suggests to apps](../relay-lib/README.md#what-to-offer) is for the same estimate, and leaves 25% more.

**The target decides how much gas it uses.** It can use little in the simulation and all of it in the block, for example if it looks at `block.coinbase`, or at something that another transaction changes first. The request pays for all of it, but only up to its own price caps. So if they are under the price of the transaction, the relayer loses the difference for each unit of gas. A tip can make up for that, but it has to be enough for all the gas of the request and for the settlement.

That is the worst case for a call that works. The executor never pays more per unit of gas than the transaction, so with less gas the relayer earns the same or more. What the executor cannot measure does not change that, since it charges an allowance that covers it, nor do the gas refunds of L1, which only make the transaction cheaper.

**A target that uses its gas and then reverts costs that gas and pays nothing.** The relayer does not try that request again, but anyone can make others. This is what limits the loss:

| Route | What limits it |
|---|---|
| `protect` | The [documentation of Flashbots Protect](https://docs.flashbots.net/flashbots-protect/quick-start) says that it only includes transactions that do not revert. L1 does not enforce that, and other endpoints may not do it |
| `public` | Nothing. Any transaction that reverts can be in a block |

With both, `RELAYER_MAX_IN_FLIGHT_WEI` [limits](#what-the-relayer-has-in-flight) what all of them can cost before their requests are proven, with any timing.

The sender checks the case with all the gas before the call is assembled, and again once it has an account, which can have higher fees. After the simulation and right before signing, it checks both. It also [reserves](#what-counts) the most that the transaction can cost at that point, and checks an L2 transaction of the mempool [again](#what-it-checks).

For execution, the relayer adds a priority fee to the next L1 block’s base fee. It asks `eth_feeHistory` for the 25th percentile of tips paid in each of the last eight blocks and takes the median, including zeros. It uses the L1 RPC suggestion if it is higher or the history is unavailable. The only margin is for [the later blocks](#several-blocks-for-each-transaction) that a private transaction can be in, and for replacements on the `public` route. `L1_GAS_PRICE_MAX` is the limit, and the request waits while the base fee is above it.

### After sending

Each transaction is offered once, for one block or for [a few in a row](#several-blocks-for-each-transaction). If it is not in any of them, the worker prepares the call again, and the same account signs it with the same nonce, so at most one of the transactions can be mined. On the `public` route the earlier one may still be in the mempool, so for about 3 hours the new one offers at least 10% more, up to `L1_GAS_PRICE_MAX`. If it is mined in a later block with a higher base fee, it can cost more than in the simulation.

If the signer does not answer in 5 seconds, the relayer goes on without the transaction. It does not ask any account to sign for that request again until the first signer answers or the node restarts, and never sends what a late signer returns.

**What the endpoint answers only changes when to try again.** A transaction that it refused or did not answer about may be mined anyway, so the relayer only believes L1.

The `ExecutionFollower` reports the outcome of each transaction once it is in a final L1 block, closes the requests that were executed, and forgets the transactions that nobody needs. A transaction that failed stays in the journal until the deadline of its request passes in a final L2 block, so that the worker does not try it again.

### Exits in the block of the proof

**Experimental: it was never tried with a real builder.** A request that needs a proof is usually executed one L1 block after it. The prover of the same node can offer the transaction with its proof and up to 8 executions to one or more builders as a bundle, so that all of them can be in the same block. **It does so by itself whenever it has all of this**:

- **A prover node in the same node** that publishes its proofs, and a relayer with the mode `execute` or `both`.
- **One or more [builders](../ethereum/src/private_bundles/README.md#builders)** with the `joint` use. They have to support `droppingTxHashes`. All of them get the same bundle at the same time. **On Ethereum mainnet, without `L1_BUILDER_IDS`, they are all the [default builders](../ethereum/src/private_bundles/README.md#default-builders)**: Titan, BuilderNet, Quasar, Bombora and Eureka. Each of them then sees every proof and execution of a bundle before L1 has it, also if another one builds the block. Set `L1_BUILDER_IDS` to trust fewer.
- The screening method `simulateV1`, if there is screening. A trace cannot show what a call does after a proof that is not on L1.

Each builder has [a key of its own](../ethereum/src/private_bundles/README.md#keys) for the requests to it, which the node creates. The [refunds of BuilderNet](../ethereum/src/private_bundles/README.md#refunds) go to the payee, not to the key.

| `RELAYER_PROOF_BUNDLES_ENABLED` | What it does |
|---|---|
| Not set | Bundles if the node can make them. If not, proofs and executions go apart, and the log says why |
| `true` | The same, but the node does not start if it cannot make them |
| `false` | Proofs and executions go apart |

In a mode without executions it does nothing, whatever its value is.

The prover decides which proof goes, when, and what happens after a miss. `RelayExitPlanner` only gives it signed executions. **All proofs wait the same for them**, up to `PROVER_NODE_MAX_EXIT_PLANNING_MS` and never past `PROVER_NODE_DISPATCH_LEAD_MS` before the block, and then go with those that are signed. The relayer executes the others after the proof. **So with bundles, a proof that the node has to send can go up to 4 seconds later**, also if it gets no execution and its route is `public`. The proof of a full epoch does not wait in the last 2 minutes of its window. Each request is checked as any other: what it pays, the screening, and a simulation after the proof, on the last L1 block, with the number and the earliest time of the block of the bundle. The profit of each one has to be at least `RELAYER_MIN_PROFIT_WEI` at the highest fee that its transaction can pay. Arguments from a server come from a [lookup before the proof](#lookups-before-the-proof). If one is still running, the relayer only waits for it while no other execution is ready, and never longer than the prover waits.

#### How many go with a proof

The relayer looks at the 16 requests with the highest tips among those that wait for that proof. It first takes those that would earn most, and goes on until there are 8 or something runs out:

- **Accounts.** Each execution has an account of its own, so that none depends on the nonce of another. With two free accounts, there are two executions at most.
- **`RELAYER_MAX_IN_FLIGHT_WEI`**. Each one counts with the most that it can cost, and stops counting on its own.
- **Gas of the simulation.** The gas limits of the proof and of all the executions have to fit in `RELAYER_BUNDLE_SIMULATION_MAX_GAS` and in an L1 block. One that does not fit is skipped for a smaller one. If the proof alone does not fit, there are no executions, and the relayer warns about it once.
- **Calldata**: 256 KiB for all of them.

One simulation runs the proof and then all of them, in that order, and there is no second one. Those that fail, do not pay or are screened out are left out, and the rest keep their order. All of them are screened before the first one is signed, so one is also left out if the answers about its addresses get too old by then. If the L1 RPC refuses the simulation, the proof goes without executions.

**Each execution is simulated after the ones before it, and those can be missing from the block.** The relayer or a builder can leave one out, or somebody else can execute its request first. Then the ones after it run on another state than in the simulation. The relayer accepts that, and does not simulate again without them. The checks of the executor and of the vault hold in any order, so a request is never paid for twice, and a builder leaves out an execution that would revert. But one that depends on another request, such as two that trade in the same pool, can use other gas or have another result than in the simulation, and so earn less.

#### With a checkpoint that L1 does not have yet

With [`PROVER_NODE_SAME_BLOCK_PUBLISH`](../prover-node/README.md#in-the-block-of-a-proposal), which is experimental and `off` by default, a proof of part of an epoch can end at the checkpoint that the node expects next on L1. The bundle then starts with the proposal of that checkpoint, which someone else signed, followed by the proof and the executions. The builders need the `joint`, `proof` and `proposal` uses.

- The simulation starts with the proposal too, and its gas limit takes part of `RELAYER_BUNDLE_SIMULATION_MAX_GAS`. If the proposal or the proof fails there, there are no executions.
- **The proposal changes the price of AZTEC**, by 1% at most. The executions and the proof are priced with the one that it leaves, which the rollup computes from what the proposal says. Everything else uses the price that the rollup has on the last L1 block, also to decide if a proof starts or goes on, and the operator takes the risk of later changes.
- If its app has the timing `l1-checkpoint`, a request of that checkpoint only counts if its payload has the `REQUIRE_PROVEN` flag. The executor then checks that the block of the request is proven, so the execution reverts if the L1 block does not have the proposal and the proof before it. **An app that wants its exit in that same block has to set the flag.** Without it, the only thing that would stop the call is its target, which can ignore the witnesses that it gets. Those requests wait until L1 has the checkpoint, as usual.
- For the apps with `l2-block` and `mempool`, all the requests of that checkpoint that wait for the proof count. Those timings already accept that L1 may never get the checkpoint, up to `RELAYER_MAX_IN_FLIGHT_WEI`.
- The flag does not make the bundle safe. A builder that does not respect it can include an execution without the proposal or the proof. It then reverts, and the relayer pays for its gas. The flag only prevents that the execution works without the proof that gets it paid.
- A request that leaves its arguments to the relayer is only there if they were found before. That is never the case for Oxide, whose signatures are for an archive that L1 has, nor for the requests of that checkpoint with the timing `l1-checkpoint`.

#### What happens after that

If there are no executions to add, or anything fails, the proof goes alone, by the [route for its kind](../prover-node/README.md#private-attempts): `PROVER_NODE_PROOF_ROUTE`, or `PROVER_NODE_FAST_PROOF_ROUTE` if latency tips pay for it. Each bundle is for one L1 block. If that block does not have the proof, the prover makes another bundle for the next one, with the fees, the executions and the simulation of that moment, for as long as the proof is of use. The relayer first makes sure that its journal has seen the block that was missed, so that it can sign the same executions again. A proof of part of an epoch also has to be worth it each time. Only the proof of a full epoch goes alone to the public pool in the end, after `PROVER_NODE_FULL_PROOF_PUBLIC_AFTER_BLOCKS` L1 blocks, 6 by default, or when only 2 minutes are left before its deadline. The [README of the prover node](../prover-node/README.md#after-a-miss) has the rules and what happens after a crash.

**The executions of a bundle never go to a public RPC as part of it.** Each request stays with its account and nonce until that nonce is final, whatever happens to the others. If the block has the proof without one of them, the relayer executes that request after the proof, with the same account and nonce unless [something that cannot wait](#which-work-gets-an-account) used them, through the route that the operator chose.

What it can cost:

- **Time**: while the builders do not include the proof, the executions that wait for it wait too. The proof of a full epoch goes to the public pool after 6 L1 blocks by default, or when only 2 minutes are left. Any other goes on for as long as there are executions for it. Without them it goes by its route, and with a private one it never goes to the public pool.
- **ETH**: a builder can keep a signed transaction and have it mined later. If that is an execution before its proof, it reverts and pays for its gas once. A proof that goes to the public pool after that pays higher fees, since it has to replace the transactions that were offered.
- **An account of the relayer for each execution**, which can do nothing else until the bundle passes.

| Metric | What it says |
|---|---|
| `aztec.prover_node.private_proof_attempt.count` | Offers of proofs to private endpoints, one for each L1 block, by `aztec.status`: `published`, `already-submitted` if L1 had the proof, `not-sent` if nobody could have it, for example because there were no executions, or why it missed: `refused`, `not-included`, `reverted` or `without-proof` |
| `aztec.l1_builder.offer_count` | Bundles sent to each builder, by its ID in `aztec.l1.builder_id` and its answer in `aztec.status`: `accepted`, `refused`, or `unknown` if there was none or it was not clear. If it was an error, `aztec.reason` is `replacement-fee` if the fees were too low to replace another transaction, `nonce`, or `other`. Also counts the proofs without executions that go to builders, and to `PROVER_NODE_PRIVATE_RPC_URL` as `private-rpc` |
| `aztec.relayer.exit_plan.count` | Times that the prover asked for executions, by `aztec.status`: `signed`, `none` or `failed` |
| `aztec.relayer.exit_plan.simulated_count` | Executions in the last simulation of a bundle, after its proof, by `aztec.status`: `passed`, or `dropped` if it left them out, also for what they would pay or by the screening. A simulation does not count if it has no result, as when a reorg takes its L1 block, or if the proof stopped waiting before the end of it |
| `aztec.relayer.exit_plan.free_place_count` | The part of the times in `exit_plan.count` when an execution failed in the simulation while another one had no room or no account, so its place was lost |
| `aztec.relayer.exit_plan.forgone_profit` | The most that those other executions would have earned in the lost places, in ETH |
| `aztec.relayer.exit_plan.time_left` | Time until the slot of the L1 block of the proof when the relayer starts to prepare the executions. The rest of an L1 slot is how old the last block is by then |

### Executions from the mempool

With the timing `mempool`, for all the apps or [for some](#a-timing-for-each-app), the relayer also executes requests whose L2 transaction is still in the mempool of the node. It is off by default. **It spends ETH before anything guarantees that the vault will pay for it**, and nothing can undo that:

- **The L2 transaction may never be in a block.** Its author can replace it, let it expire, or make it invalid with another one. The author can also agree with an L2 proposer to leave it out, or to put it in a block that never reaches L1.
- **It may do something else in its block.** Public calls can depend on what comes before them, so the transaction can revert, or issue a request with other terms. That request has another ID, and the receipt of the relayer is not for it.
- **The L1 call comes before the L2 transaction.** An app that expects the opposite order can break.

So an app can get L1 calls for free. New apps and accounts cost nothing, so a limit per app would not help, but a [list of the apps](#a-timing-for-each-app) with this timing does. `RELAYER_MAX_IN_FLIGHT_WEI` limits how much of that can happen at once, but **not the total over time**: what an execution cost is available again once no block can have its request.

#### What it checks

The L2 transactions come from strangers, so a request in the mempool has to pass more checks than the others:

1. The transaction has the debit call of the ledger for the request, with an app, an executor and a payment that this relayer accepts at that point.
2. A simulation of its whole public part, on the last L2 block, does not revert, and leaves the event and the message to the vault with the expected ID. For that, the app needs enough balance in the ledger.
3. Right before the relayer signs, the transaction is still pending. The simulation is done again if there is another L2 block or it is more than a few seconds old. The same goes for right before it sends, since the signer may have been slow.

After that, it goes through the same steps as any other: the simulation on L1, the screening, the minimum profit, the accounts and the route. These still wait for a block or a proof, whatever the timing says: requests with `REQUIRE_PROVEN`, those with a message of their own transaction, and those that leave arguments to the relayer. If a request has a message of another transaction, that one has to be proven.

The node simulates one of these transactions at a time, and at most 16 per L2 slot, 4 of which are only for the last checks. It reads each transaction of the mempool once, at most 2000 per slot, and remembers up to 64 with requests, those with the highest relay tips. While nothing is left of the limit, it reads and simulates none. **Someone can fill those places** with requests that offer high tips, and then the others wait for a block, as with `l2-block`. The gas of each simulation is limited by `RPC_SIMULATE_PUBLIC_MAX_GAS_LIMIT`.

The request is saved before anything is signed, as if its block had been pruned. When a block includes it, it goes on as any other, and is settled the same way. If the L1 transaction misses its block, the relayer tries again with the same account while the L2 transaction is pending, or once a block includes it.

### What the relayer has in flight

An execution spends ETH before the vault pays for it, and any execution can [revert](#what-is-worth-it) and pay nothing. `RELAYER_MAX_IN_FLIGHT_WEI` limits how much ETH can be committed to them at once, with all the accounts of the relayer. It is 0.2 ETH by default, whatever the [timing](#when-a-request-is-executed) of each app is, and all the apps share it. The [proofs of part of an epoch](#partial-proofs-in-flight) that the prover of the node sends are in the same limit. It applies in the modes `execute`, `prove` and `both`.

**It does not limit what the relayer can lose over time.** What an execution cost stops counting once its request is proven, also if it reverted or was paid less than its gas. So calls that revert on purpose can cost the limit again in each epoch. Watch the balances of the accounts, `aztec.relayer.execution.cost` and `aztec.relayer.execution.income`.

The limit has to have room for all the executions whose requests are not proven yet, or requests wait until there is. One that can cost more than the limit by itself is not executed while gas costs that much. The relayer warns about it once for each request, with the amount. The limit never makes an execution earlier than the [timing](#when-a-request-is-executed) says.

#### What counts

Before the relayer signs an execution, it reserves the most that the transaction can cost: its gas limit at its highest fee. It saves that to disk first, and does not sign if the total would go over the limit. That includes executions after the proof and exits in the block of their proof. A reservation is for one request ID, one account and one nonce:

| State | What counts |
|---|---|
| A transaction can still be mined. It does not matter if it missed its block, if the L2 transaction was dropped or if the request is proven | The most that it can cost |
| It was mined, and its request is not proven | What it cost, also if it reverted |

It stops counting in one of these cases, with its `aztec.reason` in the metrics:

| Reason | When |
|---|---|
| `proven` | The transaction was mined, and L1 has a proof of that exact request ID, in any order |
| `impossible` | The transaction was mined, and no L2 block can include the request any more, 24 hours after its last deadline in a final L2 block |
| `displaced` | Another transaction used the nonce |
| `unsigned` | Nothing was signed, because of an error or a crash |

None of them waits for a final L1 block, for the settlement or for the operator.

If the nonce was used and the relayer does not know by which transaction, for example because you sent one from the account yourself, that may still have been its own. Then the most that it can cost counts until the request is proven, no L2 block can include it, or the relayer finds the transaction.

**An L1 reorg can undo any of them**, and then it counts again. The relayer compares all its reservations with each new L1 block before it signs anything else, and after a restart too. So the total can go over the limit after a reorg, or if you lower the limit. The relayer then logs a warning and commits nothing more until enough of it stops counting. It can still replace a transaction with another one that does not cost more.

Reservations with the same account and nonce count once, at the highest, since only one of their transactions can be mined. All others add up. So a transaction that is not mined takes its part of the limit until its account uses the nonce for something else, and when the limit is short the relayer prefers that account for the next request.

For example, with a limit of 1 ETH, an execution that reverts and costs 0.2 ETH leaves 0.8 ETH available. Once its request is proven, 1 ETH is available again. If an L1 reorg removes that proof, it is 0.8 ETH until there is another one.

#### Partial proofs in flight

A proof of part of an epoch counts with the most that its transaction can cost, whoever pays for it: latency tips, [exits](#exits-that-pay-for-a-proof), or nobody, if you ask for it with `startProof`. That is saved to disk before the transaction goes out, by any route. **The ordinary proof of a full epoch never counts and never waits for room.**

- **What the proof has decides, not who asked for it.** One that you ask for with `startProof` does not count either if its epoch is over and it has all of its checkpoints. If the node cannot tell, it counts.
- **A proof that needs its exits always counts, with its check**, also if it has all of an epoch that is over, since it is not an ordinary full proof. The check has a nonce of its own.
- **It stops counting as soon as an L1 block uses its nonce**, with any transaction and any result, also if it paid nothing. It does not wait for a final block or for the tips. If a reorg takes the nonce back, it counts again before the node commits to anything new, also after a restart. That a transaction is late does not free anything.
- **If one does not fit, it waits**, and the node looks again with each L1 block. Meanwhile the full proofs go on. A replacement that does not fit is not sent, and the pending transaction stays. One with the same nonce only needs room for what it adds, and a cancellation needs none.
- **If the record cannot be written, or L1 cannot be read, no partial proof is sent.** Full proofs still are. With the mode `collect` there is no limit, and the node only records what the proofs can cost.

A proof can use 3,500,000 gas and more, so the default of 0.2 ETH has no room for one with a maximum fee above about 57 gwei per gas, even with nothing else in flight. The log then says so once for each proof. For a proof and executions at once, set at least:

```
gas limit of the proof × highest fee that you accept + what the executions can cost
```

For example, 3,500,000 gas at 100 gwei is 0.35 ETH.

#### The record

The relayer keeps the record in the modes that execute nothing too, so the limit of a later mode counts what is already in flight. The record is in `relayer-exposure`, in the data directory. If it is deleted, the relayer reserves again what its journal of L1 transactions still has, but not what it had already forgotten. **Do not delete it nor restore it from an old copy.** The limit does not include:

- The gas to [settle the requests](#what-it-costs) and to collect tips, that of the proofs of full epochs, and changes in the price of AZTEC.
- Other nodes or data directories with the same accounts. Each has a limit of its own.
- What a remote signer sends by itself. If it answers too late, the relayer throws away what it signed and counts it as not signed.

The record is for one L1 chain. With another one in the same data directory, the relayer does not start, and the error says so. Use a data directory for each chain.

### Metrics and alerts

| Metric | What it says |
|---|---|
| `aztec.relayer.lookup.at_proof_count` | Requests that waited for a proof and could have a [lookup before it](#lookups-before-the-proof), with how it was after the proof in `aztec.status`: `ready`, `running` or `missing` |
| `aztec.relayer.proof.wait` | Histogram of the L1 blocks from the checkpoint that an execution needed to the first proof that covers it |
| `aztec.relayer.execution.proof_delay` | Histogram of the L1 blocks from that proof to the execution. 0 if they are in the same block |
| `aztec.relayer.execution.queue_count` | Requests that may still be executed |
| `aztec.relayer.execution.rejected_count` | Times that a request could not be executed, with the code in `aztec.error_type`, such as `unprofitable`. Those that the [operator does not allow](#which-requests) count when the relayer reads them, and again after a restart |
| `aztec.relayer.execution.sent_count` | Transactions sent, with what the endpoint said in `aztec.status`: `accepted`, `refused` or `unknown` |
| `aztec.relayer.execution.outcome_count` | Final outcomes, in `aztec.status`: `included`, `reverted`, `lost` if someone else executed the request, or `missed` if another transaction used the nonce |
| `aztec.relayer.execution.cost` | ETH paid in fees, by outcome |
| `aztec.relayer.execution.income` | What the vault owes for the executions, in ETH at the price of AZTEC when they were final on L1. **It is a projection**: the vault pays nothing until the requests are proven and settled, and some may never be |
| `aztec.relayer.in_flight.enabled` | 1 if there is a [limit](#what-the-relayer-has-in-flight), 0 with the mode `collect` |
| `aztec.relayer.in_flight.committed` | ETH that [counts](#what-counts) as in flight, in any mode. It can be over the limit |
| `aztec.relayer.in_flight.limit`, `aztec.relayer.in_flight.available` | The limit and what is left of it, in ETH. Absent with the mode `collect`. With `available` near 0, requests and partial proofs wait |
| `aztec.relayer.in_flight.oldest_age` | Seconds since the oldest reservation that counts was made, or 0 if there is none. If it goes on growing, the network is not proving, or a transaction is stuck |
| `aztec.relayer.in_flight.blocked_count` | Times that an execution did not fit in the limit. Not for proofs, which have a log |
| `aztec.relayer.in_flight.released_count` | Reservations of executions that [stopped counting](#what-counts), by `aztec.reason`. One that a reorg brings back can be here twice |
| `aztec.relayer.snapshot_valid` | With `in_flight` in `aztec.source`: 1 if those amounts were compared with L1 in the last minute. If it is 0, they are old, or L1 or the node could not say what became of some executions, which then count in full |
| `aztec.relayer.account.free_count` | Accounts that can sign now |
| `aztec.relayer.account.unresolved_age` | L1 blocks since the target of the oldest transaction whose nonce is not used, or 0 if there is none |
| `aztec.l1_publisher.balance`, `aztec.l1_publisher.sends_affordable` | Funds of each account, with `relayer` in `aztec.l1_tx.scope` |
| `aztec.l1_publisher.required_balance` | ETH that an account needs for a transaction of 1,000,000 gas now, with the same scope |
| `aztec.l1_publisher.funder_balance` | ETH of the account that [tops up](#top-ups) the others, if there is one, with the same scope |
| `aztec.l1_publisher.funding_count` | Top-ups of the whole node, in `aztec.status`: `success`, `failed` if it could not check the balances or its transaction did not work, or `unaffordable` if the funding account could not pay for all of them |

The first three only have values in a node with a prover. The two histograms only count final executions of this relayer, and a log for each one has the exact L1 blocks and the positions in them.

A transaction that failed for good while the node was down is not in the outcomes. The relayer logs a warning when an execution fails, when no account has been free for 5 minutes, and when a nonce has had a transaction that was not mined for 50 L1 blocks. It logs an error when none of its accounts can pay for a transaction of 1,000,000 gas.

## Getting paid

An execution leaves a receipt on L1, and the vault pays for it once someone settles the request. Anyone can do that at any time after the request is proven, and the payment always goes to the same addresses. The `SettlementWorker` does it for the requests that owe something to the operator:

- Requests that the relayer may have executed, which are those with the [mark](#what-may-be-owed) `attempted`. The receipt says if the payee is one of the operator, including payees that it set earlier in this data directory.
- Requests with a [latency tip](#latency-tips) that a prover of the operator won, including provers that it set earlier in this data directory.

It does not settle requests that only give money back to others. **It does not know about executions that paid the operator from another relayer**, nor from before the `relayer-requests` directory was lost.

It needs neither the payload of a request nor its L2 transaction, so it also works after the node prunes them. It goes on with the mode `collect`, which is how to [retire a relayer](#how-to-retire-a-relayer).

### When it settles

It looks at each new L1 block, and starts to look for cheap gas when one of these is true:

- What it is owed, settled or not, is worth `RELAYER_SETTLEMENT_AMOUNT_WEI`. That is the gas of its executions and its tips, without the fee of the protocol, as in `aztec.relayer.settlement.owed`.
- The L2 block of one of its requests is older than `RELAYER_SETTLEMENT_MAX_AGE_S`.

Then it sends a batch if both of these are true for the next L1 block, however old the requests are:

- **Its base fee is low**: at most the 10th percentile of those of the last 7,168 L1 blocks, which is about a day, or of all of them if the chain is shorter.
- **The base fee and the RPC priority fee suggestion together are at most `RELAYER_SETTLEMENT_MAX_GAS_PRICE_GWEI`.**

The low base fee only matters when a transaction is sent. One that replaces another has higher fees, so if it stays in the mempool it can be mined later at a higher base fee, up to that same limit.

Payments do not expire, so nothing is lost if gas is expensive for long. The relayer logs an info message when it starts to wait for a low base fee, which is usual, and a warning if the base fee is low but gas still costs more than the limit. The ages come from what is on disk, so restarts do not reset them.

**The L1 RPC needs `eth_feeHistory` for 1,024 blocks at a time, up to 7,168 blocks back.** The relayer reads it again about every 3 minutes, and shares it with [the prices that the node tells apps](../relay-lib/README.md#what-to-offer). If the RPC does not have it or returns fewer blocks, the relayer does not settle or collect, logs why, and asks again after a minute. The executions go on.

`settle` pays the payee at once, and leaves latency tips in the vault until someone calls `collect`. The worker calls it for each payee and prover of the operator, under the same conditions, also if someone else settled everything.

### How it settles

| Step | What it does |
|---|---|
| `evaluateSettlements` | Simulates one transaction per request, one after another, on the last L1 block. The result says what it pays and to whom, that it is settled, or that the vault refuses |
| `SettlementTracker` | Keeps those results, and says when to look at each request again |
| `buildSettlementBatch` | Puts together up to 50 requests that take at most 10,000,000 gas, sorted by payee. If the batch reverts, looks by halves for the requests that make it fail, and leaves them for later. Drops the requests that pay less than their share |
| `VaultSender` | Chooses the account and the fees, simulates each call and then the exact transaction with its gas limit, and signs and sends one of those |

| What happened | When it looks at the request again |
|---|---|
| Its L2 block is not proven, which is usual for executions that do not wait for the proof | On the first L1 block after the node sees the proof, however long that takes. Until then it costs nothing. If a reorg moves the request, it starts over |
| L1 does not have the root that the node expects, such as when the node sees a proof before the relayer reads that L1 block | On the next L1 block. If that fails too, as below |
| The vault refuses it, or the node cannot prove its message although the block is proven | After 5 minutes, then 10, up to 6 hours, but not past its next deadline |

**The relayer does not repeat the rules of the vault**, such as when a latency tip has a winner. It asks the vault with a simulation. The rules only decide how long a request waits.

Each transaction is for the next L1 block. If it is not mined there, the worker checks the requests again, builds another batch without those that someone else settled, and signs it with the same account and nonce and higher fees. It waits longer each time, up to 16 blocks. There is one settlement at a time, with the key `settle@<account>` in the journal of [L1 accounts](#l1-accounts).

If the account cannot go on, because it was removed, something else used its nonce, an execution has to use it again, or it may be short of ETH and another has more, the worker continues with another account. Both transactions could then be mined. The vault pays each request once, so the second one fails and only costs gas.

These transactions go through the RPC of the node, also on mainnet, because nobody gains by copying them.

#### Which work gets an account

The executions and the calls to the vault use the same accounts. With one that is free, this is the order:

| | Work | When it gets the account |
|---|---|---|
| 1 | An execution that missed its block | If it is the one that it used and the execution can go in the next L1 block. It can only be tried again with the same account and nonce. What is overdue can go before it, as below |
| 2 | New executions | Whenever they are due |
| 3 | Settlements and collections | When no execution can use the account |

**What is older than `RELAYER_SETTLEMENT_MAX_AGE_S` does not wait forever.** Once a settlement or a collection is that old and has to wait for an account, it waits for 10 more executions, or for 25 L1 blocks if there are fewer. After that it goes before the new ones, once. It also goes before an execution that would be tried again at once because a private endpoint accepted its transaction and [none of its blocks had it](#several-blocks-for-each-transaction). After that call, the next turn is for the executions again. If it cannot be sent then for another reason, such as an error of the L1 RPC, it waits as long again. Those that were already sent keep their account until their last block, so each of these can take that much longer.

With two accounts or more, settlements and collections never take the last one that is free, unless the relayer does not execute requests or it is their turn as above. An execution prefers an account without a settlement in the mempool, and otherwise pays more than it. Have at least two accounts: with a single one, a settlement that missed its block can still be mined instead of the execution that uses its nonce. The execution is then tried again.

**An execution that missed its block and cannot go in the next one does not keep its account from what is overdue**, such as while gas costs more than the request pays, its call reverts, or it waits for its arguments. If no other account is free, a settlement or a collection whose turn has come uses its nonce. Those that can wait leave the account alone. A request with a close deadline is no exception, or requests could keep the accounts for themselves.

The old transaction stays in the journal, because its signature is valid until its nonce is used. The one that takes its place pays enough to replace it if it was public, and it [counts as in flight](#what-counts) while it can be mined. The request is only tried again once the nonce is used in a final L1 block, with another nonce, so it is never executed twice.

### When it forgets a request

| The request | Is forgotten once |
|---|---|
| Was settled, by anyone | That is in a final L1 block |
| Has nothing for the operator, such as when nobody executed it before its deadline | The vault says so on a final L1 block, and the journal has no transaction for it |
| Was pruned and not included again | No L2 block can include it any more: 24 hours after its last deadline, in final L2 blocks |

An L1 reorg can undo a settlement. The request is still in the store, so the worker settles it again. **A read of L1 that fails says nothing about a request**, so the worker does nothing until it works.

### What it costs

Each execution already had to earn enough for [its settlement](#what-is-worth-it), counted as 230,000 gas. This is what `settle` takes for each request with the gas prices of the Glamsterdam upgrade of L1, with the transaction and its calldata:

| | 1 request | 5 at once | 20 at once |
|---|---|---|---|
| All for the same app and payee, which were used before | 227,000 | 169,000 | 159,000 |
| Each for another app and payee, which were used before | 227,000 | 192,000 | 185,000 |
| All for the same app and payee, both new | 423,000 | 209,000 | 169,000 |
| Each for another app and payee, all new | 423,000 | 388,000 | 381,000 |

Each request is in an epoch of its own there, without a latency tip or a protocol fee, and its proof has 12 siblings. Before the upgrade, they take from 70,000 to 156,000. A forge test, `RelayVaultReuseGas.t.sol`, prints these and others.

- **Writing to an empty storage slot is the largest part**, about 98,000 gas more than changing one that is in use. The vault keeps the slot of an app or a prover in use after it pays out all of its balance, so only its first use costs that.
- The vault cannot avoid it for a payee without AZTEC, which costs that much again after it sends all of it elsewhere.
- Nor can it for the Outbox, which marks each settled message in a word of its epoch. The first message of a word costs that much, and the next ones do not: with the word in use, each request of the first row takes 126,000, 71,000 and 61,000.

**So the estimate is enough for apps and payees that were used before, also for a request that is settled alone, and too low for the first request of an app or a payee, and for a latency tip.** It is only used to choose what to execute, and which latency tips are worth a proof. The simulation of each batch decides what is worth settling, with the gas that it takes: a request that does not pay for its share waits for cheaper gas.

### Latency tips

A request can have a tip for the prover that first proves its block. The vault gives it to that prover if it saw the proof before the deadline of the tip, and it only sees a proof when someone settles a request of the epoch or calls `recordProvenCheckpoint`. **That has to happen before the rollup has a proof of a later epoch.** Otherwise nobody can earn the tip any more, unless the vault already saw another proof of the same epoch. Such a tip goes back to the app as soon as someone settles the request, so it does not delay the payment of the execution.

**The relayer does not make that call, however much the tips are worth.** A prover node records each proof in the transaction that submits it, if it has the vault in `RELAYER_VAULT_ADDRESS`, or from the relayer in the same node, and the proof forwarder of that vault is deployed: see [its README](../prover-node/README.md#recording-proofs-in-a-relay-vault). That also works for a prover in another node, whose tips a relayer collects with `RELAYER_PROVER_IDS`. Set the vault in that node too, since a prover without a relayer has no default.

A tip can be lost when a proof goes straight to the rollup, or when the vault fails to record it. It is still paid if someone else records the proof or settles a request of the epoch in time, but do not count on that: the next epoch can be proven a few minutes later, and the relayer settles after a week.

The relayer remembers all the provers and payees that it had with this data directory, and goes on collecting for them if you change them. List an old prover in `RELAYER_PROVER_IDS` only while it still sends proofs, or with a new data directory.

### Proofs of part of an epoch

With the mode `prove` or `both`, the relayer asks the prover of its node to prove the first checkpoints of an epoch before the epoch ends, if that wins latency tips worth more than it costs. It needs:

- **A prover node in the same node.** One in another process is not supported: its API cannot stop a transaction that does not pay any more.
- **Two publisher accounts or more for the prover**, with enough ETH for a proof each. One always stays free for the proofs that the node has to send. With a single account, the node does not start. In `PROVER_PUBLISHER_PRIVATE_KEYS`, several keys also need `PROVER_ID`: without it, the prover only uses the first one.
- **The proof forwarder of the vault**, which the prover [uses by default](../prover-node/README.md#recording-proofs-in-a-relay-vault) once it is deployed. While the prover can only send proofs straight to the rollup, no tip counts, and the relayer logs a warning and asks for nothing. With `PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS`, the node does not start.
- **Room for more than one job in the prover.** The node does not start with `PROVER_NODE_MAX_PENDING_JOBS` set to 1.
- **A proving broker of this version or later**, if it runs apart from the prover node. Update the broker first, and then the prover node. An older broker does not keep the jobs of these proofs behind the mandatory ones, so they can delay the proofs that the node has to send.

The proofs of whole epochs, and those that an operator asks for, do not depend on this and never wait for it. The [README of the prover node](../prover-node/README.md#discretionary-proofs) says how.

#### What it counts

At each L1 block, `PartialProofs` compares the proofs that end at each checkpoint with a tip, and asks for the one that adds the most to what the operator earns. Then it does the same with the others, until none is worth it. The checkpoints are those on L1. If the prover can offer a proof [with the proposal of its last checkpoint](#with-a-checkpoint-that-l1-does-not-have-yet), the next one that the node expects also counts as soon as the node has it. If L1 gets another one in its place, the relayer gives up that proof. It counts, for each proof:

| | What | Where it comes from |
|---|---|---|
| + | The latency tips of the checkpoints that the proof is the first to prove, without the fee of the protocol, at the price of AZTEC in the rollup, or the one that a proposal in front of the proof leaves | The requests in the store, and the vault |
| - | The most that the transaction with the proof can cost, with the record in the vault: its gas limit at its highest fee | The prover node: the exact transaction before it is signed. Until then, the gas limit of the last proof that it sent, or its default for a proof, and the fees of now |
| - | A settlement for each tip, unless the relayer executed the request and what it earned with that pays for the settlement now | 230,000 gas each. L1 says who executed the request, so a transaction that missed its block or reverted does not count |
| - | A collection | 250,000 gas |

The collection counts as more than what it takes with the gas costs of Amsterdam, and a settlement as what it takes [with an app and a payee that were used before](#what-it-costs). With those of Prague, both take less than half. They are priced as [for an execution](#what-is-worth-it), at the price that the relayer waits for.

Everything else counts as zero: the work of the prover, the reward of the rollup, and the executions that the proof makes possible. A tip only counts if the operator can collect it:

- The transaction with the proof also records it in the vault. The prover says so before each signature, so a proof that can only go straight to the rollup by then is not sent.
- Its deadline leaves time for the proof, by `RELAYER_PARTIAL_PROOFS_PROVING_TIME_S`, plus a minute to land. That counts from the slot of the next L1 block, or from now if L1 missed that slot.
- No proof on L1 has its checkpoint, nor one that the node makes and that lands before.
- The node still has the L2 block with the request, which a reorg can replace.
- `PROVER_LATENCY_TIPS_ALLOWED_APPS` has its app. By default, that is the same list as `RELAYER_ALLOWED_APPS`. With its own list, the prover can work for apps whose requests the relayer does not execute, also with the mode `prove`.
- It is worth more than its settlement, and the vault has the AZTEC for it.
- The request has no execution, or names the executor with ID 0. Another executor could keep the vault from paying.
- It is one of the 50 highest that the proof can win. The rest would only add to the profit.

Before it asks for the proof, the relayer saves which tips count for it, and [never drops them](#what-may-be-owed). If it cannot save that, or the store is [full](#a-store-full-of-requests-to-settle), it asks for nothing. It does the same with the tips that count when the prover asks if it can sign, and says no if it cannot save them.

A proof can also win tips that do not count, such as those of other apps. They never start it nor keep it going, and they are recorded, settled and collected as any other. The list does not change the proofs that the node has to make.

#### Several proofs at once

There can be several proofs of an epoch at once, each up to another checkpoint. A longer one does not stop a shorter one that is on its way. For example, L1 is proven up to checkpoint 5, a proof up to 7 is on its way, and a new tip in checkpoint 10 arrives:

- The relayer asks for a proof up to 10 if the tips of 8 to 10 alone pay for it. **Each tip counts for one proof**, the first one that is going to win it, and what the vault has for tips is shared between all of them.
- If someone else proves up to 6, the first proof goes on for the tip of 7, and the second one does not change.
- If the first proof fails, the second one counts the tips of 7 to 10.

To start, a proof has to add at least `RELAYER_PARTIAL_PROOFS_MIN_PROFIT_WEI` to what the others earn, and to earn that much by itself. It does not start if another one would stop paying.

The jobs of the shorter proofs of an epoch go first in the prover, always behind those that the node has to do. The proofs are sent one at a time, as soon as each one is ready, and those of an epoch before those of the next one. If two of the same epoch are ready, the longer one goes first, since it wins the tips of both with one transaction. If it does not pay by then, or cannot be sent, the other one is sent at once.

With private bundles, a proof that misses its block is [offered again](../prover-node/README.md#after-a-miss) for the next one, if its cost is still approved then. If a longer one of the epoch is ready by then and pays, that one takes its place. Only one of them can be mined.

A longer proof makes again the last steps of the checkpoints that a shorter one also has, since those jobs depend on the length of the proof. The proofs of the blocks are made once.

#### When it gives up

The relayer looks again at each L1 block, and **the prover asks it right before it signs each transaction**, with what that one can cost. Behind [the proposal of a checkpoint](#with-a-checkpoint-that-l1-does-not-have-yet), the tips count at the price of AZTEC that the proposal leaves. If the relayer says no, fails, or takes more than 5 seconds, the prover signs nothing. The relayer gives the proof up:

- After 5 L1 blocks in a row in which it does not pay, whatever the reason: gas costs too much, a request went away, or a deadline is too close. It goes on if it pays again before that. Meanwhile the relayer approves no transaction for it, and other proofs can count its tips.
- At once, if L1 already has a proof of all its checkpoints, if an L1 reorg changes them, or if the time to prove the epoch is over.
- At once too, if its transaction is in the public pool and the proof does not pay any more at the cost that was approved for that transaction, for example because its tips went away. That transaction could land at a loss at any time. If it still pays at that cost, and only a new transaction would cost too much, the 5 blocks count. An offer to builders or to a private endpoint has to be approved again for each L1 block, so it does not need this.

If a transaction is pending when the relayer gives the proof up, the prover cancels it. It also cancels one that does not land for some time and that the relayer does not approve any more.

To start, a proof also has to pay if its transaction costs 25% more, so it does not start and stop when the price of gas goes up and down. A proof that was given up or failed can start again on the next L1 block, if it pays, and others do not wait for that. Proving jobs that were done before are not done again.

#### What can be lost

- **ETH**: a proof that someone else beats in the last moment pays for its transaction and wins nothing. That is at most what the relayer approved for that transaction, or what cancelling it costs. A transaction that runs out of gas is tried again up to twice, each time only if the new one pays.
- **Work of the prover**: a requester can make tips that look good and then win them with its own proof, or let a reorg remove them. Each time, the prover does the last steps of a proof, from the checkpoints up, and **nothing limits how often that happens**. The proofs of the blocks are the same that the whole epoch needs. Those steps go behind all the other jobs of the prover, so they only take agents that have nothing else to do. `PROVER_NODE_MAX_PENDING_JOBS` limits how many proofs there are at once. To see that work, compare the proofs that started with the ones that were `published`.
- **Tips that a refused address keeps from you**: with `RELAYER_SCREENING_LIST_FILE` or a screening service, the tips of calls count like the others. Anyone can execute a call for an address that you do not accept. Then the relayer does not settle the request, so the tip that paid for the proof stays in the vault. It is yours once somebody else settles the request, and the relayer collects it then.

When a proof covers tips that the proof of the whole epoch would also win in time, it still counts them, since it wins them first. So `RELAYER_PARTIAL_PROOFS_MIN_PROFIT_WEI` is also the price of having them earlier.

| Metric | What it says |
|---|---|
| `aztec.relayer.partial_proof.started_count` | Proofs that the relayer asked for, by `aztec.reason`: `latency_tips` if those pay for it alone, or `exits` if it [needs them too](#exits-that-pay-for-a-proof) |
| `aztec.relayer.partial_proof.ended_count` | Those that are over, by the same reason and by `aztec.status`: `published`, `unprofitable` if the relayer gave it up because it did not pay, `superseded` by another proof, `replaced` because the checkpoints changed, the node had to prove the same ones or the time to prove the epoch was over, or `failed` |
| `aztec.relayer.partial_proof.expected_income` | What the latency tips were worth when the published proofs were sent, in ETH, by the same reason. It does not have what exits earned. **It is a projection**: the prover may win fewer of them, and the vault pays nothing until someone settles their requests |
| `aztec.relayer.proof_recording_count` | Proofs of the node that L1 accepted, also those of whole epochs, by how the vault got to know about them in `aztec.status`: `forwarded`, `failed` if the forwarder could not record the proof, or `bypassed` if it was sent somewhere else, such as straight to the rollup. The vault only pays latency tips for the first ones. A failed one is also in the log of the prover |

#### Exits that a proof would make possible

Some requests can only be executed once their own block is proven. A proof that latency tips do not pay for could pay with those executions, but the relayer does not count them, unless you let them [pay for it](#exits-that-pay-for-a-proof). With `RELAYER_PARTIAL_PROOFS_EXITS=measure`, it says how often that would matter. **It only counts**: the proofs that it asks for, and all that it signs and reserves, are the same as without it. It only does something with the mode `both`, and adds some reads of L1 per block.

At each L1 block, `ExitMeasurement` leaves out the checkpoints of the proofs that are coming, and of those that latency tips alone pay for. Then it looks at the proofs that end at each checkpoint with a tip or an exit. An exit counts if:

- Its request needs the proof of its own block, waits for it, and names the executor with ID 0. No other part of the relayer has it.
- A proof that starts now would land before its deadline, by `RELAYER_PARTIAL_PROOFS_PROVING_TIME_S`.
- It does not lose money by itself, at the fees of now and [as any other execution](#what-is-worth-it) before its simulation: what is paid back and what is spent are for all the gas that its request pays for. It also pays for its settlement, unless its latency tip does.

It counts exits whose arguments the relayer still has to look up, and does not look at how many accounts are free or if a builder would take them. So the numbers are the most that there could be.

Each exit is one of two kinds. It **would expire** if its deadline is before the end of its epoch plus the proving time, and otherwise it **can wait** for the proof of the epoch. That is an estimate, so the relayer follows each exit and also counts what became of it.

| Metric | What it says |
|---|---|
| `aztec.relayer.proof_exit.found_count` | Exits that a proof would make possible, by `aztec.reason`: `would_expire` or `can_wait` |
| `aztec.relayer.proof_exit.ended_count` | What became of them without that proof, by the same reason and by `aztec.status`: `earned` if the relayer executed it later for the same or more, `earned_less` if it was for less, `others` if someone else did, `expired`, or `dropped` if a reorg removed the request |
| `aztec.relayer.proof_exit.ended_value` | What those were worth when they were found, in ETH |
| `aztec.relayer.proof_exit.proof_count` | Proofs that would start if exits could pay for them, up to 8 for each one. `aztec.reason` is `all` with all the exits, and `would_expire` with only those |

The exits that would expire and end as `expired` or `others` are what the operator loses today. If many of them end as `earned`, the estimate is too strict. If those that can wait end as `others`, waiting has a price that it does not see. [`guarded`](#exits-that-pay-for-a-proof) takes both kinds. `earned` and `earned_less` compare the same estimate at the prices of both moments, and not what the transaction paid.

The log has each exit and each of those proofs, with what the proof lacks in `needed` and what its exits add in `income`. That is without what it would cost to make sure that they are paid. The relayer follows up to 1000 exits at once, and only in memory, so after a restart it counts again those that still wait.

#### Exits that pay for a proof

With `RELAYER_PARTIAL_PROOFS_EXITS=guarded` and the mode `both`, a proof that latency tips do not pay for can start if the executions that it makes possible pay for the rest. The prover then offers it only in a private bundle, never anywhere else, with these transactions in this order:

1. The proof, through the [submission guard](../../l1-contracts/README.md#deploying-the-submission-guard). It fails at a low cost if L1 is not as the relayer planned.
2. The executions, each from another account of the relayer.
3. A check, from the account of the proof and with its next nonce. It fails unless enough of the executions paid.

**L1 does not take the proof back if the check fails.** Only the builder makes the bundle all or nothing. One that includes the proof without the rest makes you pay for the whole proof, and for the executions that it includes. So this is off by default, and only goes to the builders that you choose with `guarded` in their [`L1_BUILDER_<ID>_USES`](../ethereum/src/private_bundles/README.md#builders), which none of the default ones has.

The node does not start without:

- `RELAYER_PARTIAL_PROOFS_EXIT_SHARE`.
- A builder with the use `guarded`, and [bundles with proofs and exits](#exits-in-the-block-of-the-proof).

The relayer reports an error, and looks again until both are right, if the submission guard of its vault is not on L1, or if an account of the prover has code, such as from an EIP-7702 delegation.

**What an execution adds.** It counts if this proof is the first one to make it possible, also if a later proof would be in time for it. **The relayer takes what pays now**, and does not work out what it could earn if it waited. One does not count if the relayer already makes another proof with its checkpoint, or if its deadline is more than 7 days ahead, since the protocol fee could change before.

It adds what the vault pays for it, less the gas of its transaction, its settlement and `RELAYER_MIN_PROFIT_WEI`. Before a simulation, its price is [that of any other execution](#what-is-worth-it): what is paid back and what is spent are for the same gas. So the gas alone never adds anything, and what the price limits of the request leave out is taken away. Then it is what the executor charged in a simulation after the proof, less the gas that the transaction used there. The check does not accept less than 90% of that charge. All of it is at the price of AZTEC on L1 now, which can change until the vault pays.

**When a proof pays.** What the executions and the latency tips add has to cover the most that the proof and the check can cost, what it costs to collect the tips, and `RELAYER_PARTIAL_PROOFS_MIN_PROFIT_WEI`. To start, only the share of the executions counts. All of this is worked out again before each signature, with the calls simulated after the proof. The ones that fail are left out if the others are enough.

**What it needs in flight.** The proof, the check and all the executions count in `RELAYER_MAX_IN_FLIGHT_WEI` with the most that they can cost, from before the first signature. The proof and the check each [stop counting](#partial-proofs-in-flight) once an L1 block uses their nonce, and the executions count like any other. **That can be more than the default of 0.2 ETH**, mostly because of the proof, and then none is ever sent: the log says so once, with the most that the proof and the check can cost. The other executions share the same limit, so they can wait while such a proof is offered. The limit is also the most that one of these offers can lose.

**One at a time.** For now, there is one of these proofs at once, also if exits would pay for another one, and no other is offered while it is not known what became of the last one. The proofs that latency tips pay for are not limited by this. It uses two nonces of an account of the prover, which needs ETH for both transactions, and it never takes the last account that the other proofs need.

**After a split.** If L1 has a part of a bundle and not the rest, the node offers no other of these proofs, also after a restart or a reorg, and logs an error with the transaction that it saw, its block and the builders, again at each start. The other proofs go on. **A builder does not have to be the cause**: after an L1 reorg, the transactions of a bundle can be mined apart. Look at what happened, start the node once with `RELAYER_PARTIAL_PROOFS_EXITS` set to `off` or `measure`, and then again with `guarded`. An execution counts by the hash of its transaction. So one that the relayer signs again after the proof is not a split, unless it is the very same transaction.

### Collecting on request

The admin API has two methods for what the vault owes to the operator. They work with all the modes but `off`.

```bash
curl -s http://localhost:8880 -H "x-api-key: $ADMIN_API_KEY" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"relayer_getPendingCollection","params":[]}'
curl -s http://localhost:8880 -H "x-api-key: $ADMIN_API_KEY" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"relayer_collectPending","params":[]}'
```

#### `relayer_getPendingCollection`

It answers with what the relayer found out on the last L1 block that it looked at, and changes nothing. Amounts of AZTEC are in its base units, and those of ETH in wei, all as strings.

| Field | What it says |
|---|---|
| `completion` | `done`, `pending` or `unknown`, as [below](#when-nothing-is-left) |
| `isComplete`, `problems` | Whether the answer has everything that the relayer tracks and is recent, and why not |
| `l1Block` | The L1 block that the amounts are from, and when it was read |
| `collectible` | What `relayer_collectPending` can get now: `balances` that the vault already has for the operator, and `settlements` that it would pay for requests. `amount` is the sum, `value` what it is worth in ETH, and `gasCost` about what the gas to get it costs now |
| `waiting` | What cannot be collected now, by `reason`. `amount` is what is known, `estimate` what others may pay, and `unknownCount` those about which nothing is known |
| `beneficiaries` | What there is for each payee and prover, including those that the operator does not use any more |
| `run` | The last collection that the operator asked for: its state, its transactions, and what holds it back |

A request is either in `settlements` or in `waiting`. When it is settled, its latency tip goes from there to `balances`, so nothing is counted twice. That also holds for a tip whose proof is not final yet, from the `RequestSettled` events of the vault in the last 96 L1 blocks, which take one `eth_getLogs` for each new L1 block. If L1 takes longer than that to have final blocks, an estimate can overlap with a balance. **An amount that is missing is not known, which is not zero**: read `problems` then.

| Reason | What it waits for |
|---|---|
| `not-proven` | A proof of its L2 block. The estimate is what its execution charged |
| `tip-undecided` | A proof that the relayer asked for because of the tip, or the proof of a prover of the operator to be final. **The operator may win nothing** |
| `execution-pending` | The outcome of a transaction that executes it |
| `refused` | The vault, for example until a deadline passes. It pays nothing for a request that nobody executed |
| `screening` | The [screening](#screening-of-settlements), which does not accept the other payee, or did not answer yet |
| `transaction-pending` | A transaction of the relayer that settles or collects it |
| `gas-price-limit`, `no-funds` | Gas to cost less than `L1_GAS_PRICE_MAX`, or ETH in the accounts of the relayer |
| `no-witness`, `not-in-chain`, `not-checked` | The node to prove its message, an L2 block to include it again, or the relayer to look at it |
| `not-final` | Nothing: it is paid or owes nothing, but an L1 reorg can still change that |

#### `relayer_collectPending`

**It pays for gas even if that costs more than what it gets.** It settles and collects everything that can be now, however little it is worth and whatever gas costs. Compare `value` with `gasCost` first, or call it when gas is cheap. Use it to retire a relayer, or to get what the relayer leaves for later because it is worth too little.

It answers at once with `accepted`, `already-running` or `nothing-to-collect`, and goes on in the background. Look at `run` to follow it:

| `state` | Meaning |
|---|---|
| `running` | It settles the requests that could be settled when it started, in as many batches as needed, and then collects once for each payee and prover |
| `finished` | Nothing of that is left. A balance that arrived after it collected waits for the usual conditions, or for another call |
| `incomplete` | Something is left, and `blockers` says why. It stops settling after 30 minutes without progress or after 5 settlements that revert, and then collects what there is. It ends after an hour without progress, or after 5 collections that revert |
| `interrupted` | The relayer stopped in the middle. It does not go on after a restart, but takes into account what it sent. Call it again |

It ignores `RELAYER_SETTLEMENT_AMOUNT_WEI`, `RELAYER_SETTLEMENT_MAX_AGE_S`, `RELAYER_SETTLEMENT_MAX_GAS_PRICE_GWEI` and the low base fee, so it does not need `eth_feeHistory` for a day of blocks. All the rest still applies: `L1_GAS_PRICE_MAX`, the simulation of each transaction, which has to pay the operator something, the screening, and the turns of the [accounts](#which-work-gets-an-account), where it counts as overdue. What it has to do is fixed when it starts, and progress is only a transaction in a block, so others cannot keep it going. A batch does not wait for the one before to be final, so after an L1 reorg one of them can revert and cost its gas.

A request that is refused does not hold back the others. Once it ends, the relayer goes back to [its usual conditions](#when-it-settles). An L1 reorg can undo what it did, and then `collectible` has it again.

#### When nothing is left

`completion` is `done` only if all of this is true, and `aztec.relayer.settlement.is_done` is 1 in the same cases:

- The vault owes nothing for any request in the store, in a final L1 block. That includes tips that are worth less than their gas.
- No proof that the relayer asked for can still win a tip that paid for it, and no prover of the operator won one that is not final.
- An earlier version left no L2 block [to read again](#after-an-update-from-an-earlier-version).
- The vault has no balance for any payee or prover that the operator has had, not even one that is worth less than a wei, on the last L1 block and on the last final one.
- The relayer read all of it a few minutes ago at most, and the node has all the L2 blocks that provers of the operator proved.

If it cannot find out, it is `unknown`. **It only knows about the requests in its data directory**: with a new one, it says `done` although the vault may still owe for requests from before. It says nothing about [the tips that the store dropped](#latency-tips-that-the-store-can-drop), and can be `done` before L1 has a proof that wins others. It is also `unknown` from the moment in which something new is saved, such as a tip that pays for a proof, until the relayer looks at it. A new request or an L1 reorg makes it `pending` again.

### Settlement metrics

| Metric | What it says |
|---|---|
| `aztec.relayer.settlement.is_done` | 1 if [nothing is left](#when-nothing-is-left) to settle or collect, and that is final on L1. 0 if something may be, however little, or if the relayer does not know: after a start, while it is stopped, and while it cannot read L1 or the store |
| `aztec.relayer.settlement.open_count` | Requests that may still owe something, until a final L1 block says that they do not. Includes those that are not proven, and those that the vault does not settle yet |
| `aztec.relayer.settlement.pending_count` | Those of them that could be settled now |
| `aztec.relayer.settlement.owed` | What the vault owes for the ones that could be settled now, and as balances to collect, in ETH. **It can be 0 while others are not proven** |
| `aztec.relayer.settlement.ready_aztec` | AZTEC that the operator gets if it settles now everything that it can. Unlike `owed`, it includes the tips that are worth less than their gas, and it has no balances |
| `aztec.relayer.settlement.claimable_aztec` | AZTEC that the vault already has as balances of the payees and provers of the operator |
| `aztec.relayer.settlement.collectible_age` | Seconds since the vault has the oldest of those balances, or 0 if there is none |
| `aztec.relayer.settlement.tip_count` | Latency tips that are in none of the amounts, by `aztec.status`: `awaiting_finality` if a prover of the operator may win them once a proof is final. Above 0, the operator may be owed more than the amounts say. It does not have the ones that [the store dropped](#latency-tips-that-the-store-can-drop) |
| `aztec.relayer.settlement.oldest_age` | Seconds since the L2 block of the oldest open request. An alert well above `RELAYER_SETTLEMENT_MAX_AGE_S` finds a request that is not proven or a relayer that cannot settle |
| `aztec.relayer.settlement.outcome_count` | Final outcomes in `aztec.status`: `included`, `reverted` or `missed`, by what the transaction does in `aztec.l1.tx_type`: `settle` or `collect` |
| `aztec.relayer.settlement.cost` | ETH paid in fees, by what the transaction does |
| `aztec.relayer.settlement.deferred_count` | Times that there was something to settle or collect and it had to wait, by `aztec.l1.tx_type` and `aztec.reason`: `not-low` if the base fee is above that of the cheapest blocks, `expensive` if gas costs more than the limit, or `busy` if it waits for an account or for its last transaction. It counts once per L1 block or so, not once per request |
| `aztec.relayer.settlement.max_gas_price` | `RELAYER_SETTLEMENT_MAX_GAS_PRICE_GWEI`, in wei |

While the relayer cannot read L1 or the store, the gauges about what is owed keep their last value, except `is_done`. **Check `aztec.relayer.snapshot_valid` with `settlement` in `aztec.source`**: if it is 0, they are old, or something is missing in them.

`ready_aztec` and `claimable_aztec` do not overlap: what is settled goes from the first to the second. Neither is what the relayer earned, since what it already collected is in none of them.

### How to retire a relayer

1. Set `RELAYER_MODE` to `collect` and restart the node, so that it starts no more executions or proofs. The other settings can stay. If it collects the tips of a prover, stop that prover too.
2. Leave the relayer on, with its accounts and its data directory, until `aztec.relayer.settlement.is_done` has been 1 for an hour. A tip that did not pay for its proof only counts once L1 has that proof, which can be some minutes after the prover stops, and any tip is only paid once that is final, about 15 minutes later.
3. To not wait for a week or for cheap gas, call `relayer_getPendingCollection` to see what is left and what it costs, and then [`relayer_collectPending`](#collecting-on-request). Call it again after what was `waiting` can be collected.

By itself, the relayer does not settle or collect what costs more gas than it is worth, nor what the [screening](#screening-of-settlements) leaves out, so `is_done` can stay at 0. `relayer_collectPending` gets the first, at a loss. If you stop before that, you give up what `relayer_getPendingCollection` has in `collectible` and `waiting`.

## Its name in the metrics

All the metrics that start with `aztec.relayer.` have the name of the relayer in the attribute `aztec.relayer.id`. By default, the relayer makes one up from the L1 chain, the rollup, the vault, the payee and `RELAYER_PROVER_IDS`, and logs it when it starts. So it is the same after a restart or in another machine, and it does not say who the operator is. **It changes if the payee or a prover does**, and dashboards then show a new relayer that starts from zero. Set `RELAYER_ID` to keep the name, or to pick one that you recognize. It can have up to 64 letters, digits, dots, hyphens and underscores.

Two nodes of an operator, such as one that executes and another one that proves, have the same name only if all of that is the same in both, or if both have the same `RELAYER_ID`. `aztec.relayer.info` says the [mode](#modes) of each one in `aztec.role`:

| `aztec.role` | Metrics that are 0 or absent |
|---|---|
| `execute` | `aztec.relayer.partial_proof.*` |
| `prove` | `aztec.relayer.execution.*` |
| `both` | |
| `collect` | Either of them |

These metrics say how it sees L1:

| Metric | What it says |
|---|---|
| `aztec.relayer.info` | Always 1. Has the mode, and the version of the rollup in `aztec.rollup_version` |
| `aztec.relayer.exported_at` | Unix time of the node when it read the metrics. If it stops, so did the node or its exporter |
| `aztec.relayer.eth_per_aztec` | ETH for one AZTEC on the last L1 block, at the price that the rollup has. The relayer decides with it what is worth it |
| `aztec.relayer.next_base_fee` | Base fee of the next L1 block, in wei |
| `aztec.relayer.low_base_fee` | Base fee that the relayer waits for to [settle and collect](#when-it-settles), in wei |
| `aztec.relayer.snapshot_valid` | 1 if the metrics of each `aztec.source` are up to date, 0 if they are old or not known |

**A gauge that the relayer cannot update keeps its last value**, so check its source in `aztec.relayer.snapshot_valid` before you use it:

| `aztec.source` | Metrics |
|---|---|
| `head` | `aztec.relayer.eth_per_aztec` and `aztec.relayer.next_base_fee`. 0 if the relayer has not read L1 for a minute |
| `history` | `aztec.relayer.low_base_fee`. 0 without a recent `eth_feeHistory` |
| `settlement` | The [gauges of what is owed](#settlement-metrics) |
| `in_flight` | The [amounts in flight](#metrics-and-alerts) |

The counters start at 0 when the node starts.

## What it earns and pays

The relayer adds up what the operator earned and paid in the last 7 and 30 days, from the final blocks of L1: the events of the vault that pay its payee and its provers, whoever settled the requests, and the receipts of the transactions of its accounts. If the node also proves, that includes the transactions with proofs. Each amount of AZTEC also has its value in ETH at the price that the rollup had in the block of its event.

These are gauges with the sums, so do not apply `increase` or `rate` to them. `aztec.window` is `7d` or `30d`, and both windows end at the last final block, about 15 minutes ago:

| Metric | What it says |
|---|---|
| `aztec.relayer.accounting.as_of` | Unix time of the last final block that the sums have |
| `aztec.relayer.window.complete` | 1 if the relayer knows everything about the window, 0 if something can be missing. **Do not trust the other ones while it is 0** |
| `aztec.relayer.window.earned`, `aztec.relayer.window.earned_aztec` | What the vault credited to the operator, in ETH and in AZTEC. `aztec.component` is `gas_reimbursement` or `execution_tip`, for executions, or `latency_tip`, for proofs |
| `aztec.relayer.window.collected`, `aztec.relayer.window.collected_aztec` | What the vault paid to collections, which are for latency tips. It was already earned, then or before, so never add it to that. Settlements pay the executions at once, and are not here |
| `aztec.relayer.window.fees` | ETH that the transactions paid in fees. `aztec.l1.tx_type` is `execution`, `settle`, `collect`, `discretionary_proof` or `mandatory_proof`, `aztec.route` is `ordinary`, `private` if it went alone to private endpoints, or `bundle` if a proof and executions went there together, and `aztec.status` is `success` or `reverted` |
| `aztec.relayer.window.unpaid`, `aztec.relayer.window.unpaid_count` | ETH and number of the executions that worked, and that nothing can pay for since no L2 block has their requests. They count from when that is known. `fees` already has that ETH, so do not subtract it again |

A discretionary proof is one that the node only sends because [tips pay for it](#proofs-of-part-of-an-epoch). A mandatory one is any other, which the prover sends for its rewards. So the margin of the relayer in ETH, without the costs of proving or of machines, is:

```promql
sum by (aztec_relayer_id) (aztec_relayer_window_earned_eth{aztec_window="7d"})
  - sum by (aztec_relayer_id) (aztec_relayer_window_fees_eth{aztec_window="7d", aztec_l1_tx_type!="mandatory_proof"})
and on (aztec_relayer_id) (aztec_relayer_window_complete{aztec_window="7d"} == 1)
```

With 0.12 ETH earned, 0.1 paid for executions, 0.005 for discretionary proofs and 0.3 for mandatory ones, that is 0.015 ETH. With the mode `execute`, a node only has the first two components and no fees of proofs, with `prove` only `latency_tip` and no fees of executions, and with `both` all of them. What a node does not do is 0, and not missing.

**If Flashbots pays [refunds](#identity-and-refunds), of MEV or gas, or [BuilderNet](../ethereum/src/private_bundles/README.md#refunds) does, the real margin is higher than this one.** They go to the payee as ETH and not through the vault, so `earned` does not have them, and `fees` is what L1 charged, without taking them away. To count them, look at the ETH that the payee receives.

**The gas of the [top-ups](#top-ups) is not in `fees`**, since the funding account pays it and can be for other roles too. The ETH of the top-ups is neither earned nor paid.

### When it is complete

**The accounting starts at the last final block when the relayer first runs, and does not read the earlier ones.** So a window is complete 7 or 30 days later. After a restart the relayer reads the blocks that it missed. It has its own database, in `relayer-accounting`. If you delete it, the accounting starts again, and nothing else changes.

**An account that you take out of the node still counts** until everything that it signed there is final, also if it only signed once and the node restarted since. What others send from it later does not count.

If the relayer cannot find something out, it leaves it out, logs a warning that says what it is, and the window is not complete until that time leaves it. It never estimates an amount. That happens if:

- **Something else uses an account of the relayer or of the prover**, so there is a nonce that the node did not sign for. What a validator of the same node sends from the account of the prover is fine: the node knows that it is not for a proof, and leaves it out.
- The node ended before it could save what a transaction is for. Transactions do not wait for that, so that the accounting never delays a proof. If the relayer signed it, the node still finds it in its own journal. **The window does not say so if you also take the account out before that transaction is final**, since the node then does not know that it exists.
- The relayer still gets tips of a prover ID that it was set to collect for before. It takes that ID for one of another node, even if this node proved with it, since it does not know who pays for those proofs.
- The L1 RPC says for 10 minutes that it does not have a receipt or a price. For the price and the nonces, the RPC needs the state of the last final blocks, up to about 100 blocks ago. Full nodes keep it. If the relayer was stopped for longer, it needs an archive node to get what it missed.

If the RPC does not answer, or what it says is not all of the same chain, the relayer tries again for as long as it takes. The windows are not complete in the meantime.

### With more than one vault

**The sums are of the vault that the relayer works with**: what that one paid, and what the transactions for it cost. The accounting goes on where it was if the relayer goes back to a vault, and the windows can be complete, since the node knows which transactions it signed for another one. It leaves those out, with what they earned, so that the margin of a vault does not have the costs of another. A mandatory proof is for no vault, so it always counts.

No metric has the margin over all the vaults. The first time with a vault, its windows start empty.

### With more than one node

Each node only knows what its own accounts pay. **If the prover is in another node, neither of them knows the margin of both**: one has the tips, and the other one what the proofs cost. A relayer with an ID in `RELAYER_PROVER_IDS` that is not of the prover of its node logs a warning when it starts, and its windows are never complete. To get a margin, run the relayer in the node that proves, and leave the accounting on only there. Otherwise there is none.

**Give each node that pays for its own transactions a different payee**, if you want to know the margin of each one. Two nodes with the same payee or the same prover ID each count all of its earnings, but only what their own accounts pay. So each one shows the income of both and the costs of one, and its margin is too high, although its windows can be complete. No node checks this, since it does not know about the others.

If they have to share it, leave the accounting on in only one of them, and set `RELAYER_ACCOUNTING_ENABLED=false` in the rest, which then do not export any of these metrics. The other one does not know what those pay, so its margin is only right if they pay nothing.

## Adding components

The work of the relayer goes in `RelayerComponent`s, which `createRelayer` passes to the `RelayerService`. The service starts them in order once the vault is verified, and stops them in reverse, before the prover node, the p2p client and the archiver.

- `start` receives the verified deployment and returns once the background work of the component is running. That work has to handle its own errors, and can report them with `getHealth`.
- If a component fails to start, the service stops it and those started before it, and later calls `start` again on the same instances.
- `stop` may be called after a failed `start`, or while `start` is still pending if the node is stopping. The relayer has 10 seconds to stop, divided between its components so that one that hangs leaves time for the rest.
