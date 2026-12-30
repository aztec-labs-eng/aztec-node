# Operating an Aztec relayer

An Aztec app can pay you to call an Ethereum contract, prove its Aztec block early, or do both. **You spend ETH up front and earn AZTEC later.**

One app might ask you to update a price as soon as you see its Aztec transaction. A bridge withdrawal usually needs a proof. You can serve both apps on one node and set the earliest execution time for each.

## Choose a role

**If you run a full node without proving infrastructure, start with `execute`.** You can relay calls and exits using proofs published by other operators.

**Choose `prove` or `both` only if you can run a prover.** Run a prover node, a broker that hands out jobs and agents that generate proofs. Budget separate machines for the agents if needed. Proving takes substantially more CPU and memory than relaying. Measure proof times on your hardware before counting on tips, and set a profit floor that covers your hardware, compute and power costs.

A **checkpoint** groups Aztec (L2) blocks for publication on Ethereum (L1). A **fast proof** covers part of an epoch before the regular proof for the whole epoch. Provers start fast proofs to earn tips.

A **publisher** is a funded Ethereum account that signs and pays for transactions. A **payee** is the address that receives execution earnings. A **prover ID** receives latency tips. You can use the same beneficiary for both rewards. Give each publishing role its own accounts.

| Profile | What your node does | Funded L1 accounts |
|---|---|---|
| Execute · `execute` | Find requests, call L1 contracts and settle earnings. | One relay publisher works. Use two or more so settlement can run alongside execution. |
| Prove · `prove` | Start partial epoch proofs when latency tips cover your price. Settle and collect them without executing calls. | At least two prover publishers and one relay publisher for settlement. |
| Both · `both` | Do both jobs. Offer builders a proof together with the exits it unlocks. | At least two prover publishers plus one relay publisher. Use two or more relay publishers for parallel exits. |

Every active profile settles and collects. Use `collect` to finish existing work. The default is `off`. Only
`RELAYER_MODE` starts relay work. The node validates the settings needed for that mode and logs which settings are inactive.
A running prover keeps its regular proving duties unless you disable them separately.

## Set up the node

Use **two or more dedicated relay publisher addresses** to send requests in parallel. Fund each with ETH. With one
address, a pending transaction can delay the next request or settlement. Fast proving needs at least two additional
publisher addresses of its own. A separate proving broker must support mandatory and discretionary jobs. Update it
before enabling fast proving.

Leave each relay publisher exclusive to this node and role. Startup rejects reuse by a validator, even as an attester,
by the prover, by the slasher or by the funding account.

### Minimal configurations

Pick one profile to add to your existing mainnet configuration. Supply the values in `${…}` from your environment or secret manager. Separate multiple keys with commas.

These examples assume your release has a default vault for your rollup. Otherwise, [set the vault explicitly](#service-accounts-and-storage).

**Execute only.** Supply the address that receives execution earnings even if it is also one of your publishers.

```sh
export RELAYER_MODE=execute
export RELAYER_PAYEE_ADDRESS="${PAYEE}"
export RELAYER_PUBLISHER_PRIVATE_KEYS="${RELAY_KEY_1},${RELAY_KEY_2}"
aztec start --node
```

**Fast prover.** These examples use a separate broker with connected agents. Configure an explicit prover ID and at least two prover keys. The relay publisher pays to collect tips for the prover ID.

```sh
export RELAYER_MODE=prove
export RELAYER_PUBLISHER_PRIVATE_KEYS="${SETTLEMENT_KEY}"
export PROVER_ID="${PROVER_BENEFICIARY}"
export PROVER_PUBLISHER_PRIVATE_KEYS="${PROVER_KEYS}"
export PROVER_BROKER_HOST="${BROKER_URL}"
export PROVER_AGENT_COUNT=0
aztec start --prover-node
```

**Fast prover and relayer.** The relay payee receives execution income. The prover ID receives tips for proving early.

```sh
export RELAYER_MODE=both
export RELAYER_PAYEE_ADDRESS="${PAYEE}"
export RELAYER_PUBLISHER_PRIVATE_KEYS="${RELAY_KEY_1},${RELAY_KEY_2}"
export PROVER_ID="${PROVER_BENEFICIARY}"
export PROVER_PUBLISHER_PRIVATE_KEYS="${PROVER_KEYS}"
export PROVER_BROKER_HOST="${BROKER_URL}"
export PROVER_AGENT_COUNT=0
aztec start --prover-node
```

**With Kubernetes.** Set `node.node.relayer.mode` in the [prover chart](../../../spartan/aztec-prover-stack/README.md#relayer-and-scheduler) to run the relayer in a prover node. Its README has the other values.

### Choose a vault

Set `RELAYER_VAULT_ADDRESS` to a vault for the node's rollup. A release can ship a
[default deployment](../../relay-lib/README.md#the-default-deployment-of-a-rollup) for an exact L1 chain, rollup address
and rollup version. When a release has a default for your rollup, you can omit the address. Otherwise supply it
explicitly. A prover sharing the node uses the same vault and forwarder. A prover with the relayer off needs an explicit vault address to use the forwarder.

Check the deployment with [`aztec relay-contracts verify`](../../../l1-contracts/README.md#deploying-the-relay-contracts).
The relayer checks that it belongs to the node's deployment. The startup log and `relayer_getStatus` show the address and
whether it came from the setting or the release. The log also lists other known vaults for the rollup.

### Automatic top-ups for publishers

A dedicated funding account can top up relay and prover publishers. Keep at least one prover publisher free and funded for mandatory proofs. The same top-up settings also apply to sequencer publishers if you run that role.

Add a separate, funded L1 signer as the top-level `fundingAccount` in the node keystore. Put it in a JSON file in `KEY_STORE_DIRECTORY` that also has the accounts of a role. Each file can have a different payer. To share a payer, repeat the same `fundingAccount` and signing settings in every file it should fund. The node shares a single sender and nonce tracker for that address. A relay or prover file without a `fundingAccount` receives no automatic top-ups. Never use a publisher as the funding account, and never share it between nodes. Nothing limits what it pays over time, so keep in it only what you can afford to lose. Set both values below to positive amounts in **ETH**. Set your threshold based on what a proof costs at the fees you expect.

```sh
export PUBLISHER_FUNDING_THRESHOLD=0.1
export PUBLISHER_FUNDING_AMOUNT=0.5
```

The node checks balances about once a minute. With these settings, it sends a fixed 0.5 ETH to each publisher below 0.1 ETH that has a payer. A balance of 0.08 ETH becomes 0.58 ETH. Keep enough ETH in the funding account for top-ups and gas. Monitor it with `aztec.l1_publisher.funder_balance`, and alert if `aztec.l1_publisher.funding_count` goes up with the status `failed` or `unaffordable`. Monitor relay publishers separately with `aztec.l1_publisher.balance` and `aztec.l1_publisher.sends_affordable` filtered to the `relayer` scope. The node never tops up a relay publisher that something else used. Replace that account.

The funding sender batches top-ups and waits for a pending transfer or replaces it after restart. Relay publishers
become eligible once the relayer has started and found its vault. If funds are short, the lowest balances go first.
The relayer continues its other work during a top-up. See the
[accounting rules](../README.md#what-it-earns-and-pays) for how funding transfers and their fees are treated.

### Choose where to keep publisher keys

With Web3Signer, give the node the **addresses** of your funded publishers. Web3Signer holds their keys and signs transactions. The payee can receive earnings without supplying its key.

**Web3Signer with environment variables.** Start with a clean environment. Omit `KEY_STORE_DIRECTORY` and the private key variables. Replace the example addresses and signer URL with your own.

```sh
export RELAYER_MODE=execute
export RELAYER_PAYEE_ADDRESS=0x1111111111111111111111111111111111111111
export WEB3_SIGNER_URL=https://signer.example.org
export RELAYER_PUBLISHER_ADDRESSES=0x2222222222222222222222222222222222222222,0x3333333333333333333333333333333333333333
aztec start --node
```

**Standalone relayer with Web3Signer.** Save this configuration in `/etc/aztec/keys/accounts.json`.

```json
{
  "schemaVersion": 1,
  "remoteSigner": "https://signer.example.org",
  "relayer": {
    "payee": "0x1111111111111111111111111111111111111111",
    "publisher": [
      "0x2222222222222222222222222222222222222222",
      "0x3333333333333333333333333333333333333333"
    ]
  }
}
```

Point the node at the **directory** that contains the file. Remove `RELAYER_PUBLISHER_PRIVATE_KEYS` and `RELAYER_PUBLISHER_ADDRESSES` and their CLI equivalents, even if they match the file. A bare publisher address uses its own file’s `remoteSigner`. A signer on the account itself overrides it. Only one file can contain `relayer`, and every active mode needs its own `relayer.publisher`. Loading the file alone leaves the role off.

An [example keystore](../../node-keystore/examples/v1/simple-relayer.json) shows local keys. Remove the relayer field
before downgrading to a version that cannot read it.

Set `relayer.payee` or `RELAYER_PAYEE_ADDRESS` for `execute` and `both`. If both are set, they must agree. In `prove` and `collect`, you can omit the payee if the node has a local prover ID. Latency tips always go to the prover ID, even when the execution payee is different.

```sh
export RELAYER_MODE=execute
export KEY_STORE_DIRECTORY=/etc/aztec/keys
aztec start --node
```

**Combined prover and relayer with a shared payer.** Use this file in place of the standalone example. Both roles use the same payer, while each signs with its own publishers. You can also put the two roles in different files. To keep sharing, repeat `fundingAccount` and `remoteSigner` in each one.

```json
{
  "schemaVersion": 2,
  "remoteSigner": "https://signer.example.org",
  "fundingAccount": "0x7777777777777777777777777777777777777777",
  "prover": {
    "id": "0x4444444444444444444444444444444444444444",
    "publisher": [
      "0x5555555555555555555555555555555555555555",
      "0x6666666666666666666666666666666666666666"
    ]
  },
  "relayer": {
    "payee": "0x1111111111111111111111111111111111111111",
    "publisher": [
      "0x2222222222222222222222222222222222222222",
      "0x3333333333333333333333333333333333333333"
    ]
  }
}
```

Restart the node after changing publishers, signer settings or funding assignments. In the environment-only setup, use `PROVER_ID` and `PROVER_PUBLISHER_ADDRESSES` instead. Check that the signer can sign for every publisher.

If another node collects tips for your regular proofs, use the same vault on both nodes. [Pin the vault](#service-accounts-and-storage) on the prover if its relayer is off so it records proofs through the forwarder. Add its prover ID to `RELAYER_PROVER_IDS` on the collecting node.

## What you can relay

An **execution** asks you to submit a specific L1 call. A **latency tip** rewards the first prover to cover the app’s block by its deadline. A request can include either or both.

### Which calls need a proof?

| Request | Earliest possible execution | What the node needs |
|---|---|---|
| Self-contained call, such as updating a price | As early as the L2 mempool if policy allows it. | Full transaction, valid simulated debit and a successful L1 simulation. |
| Call with `REQUIRE_PROVEN` | After a proof covers the request, possibly later in the same L1 block. | Witness for the request’s own ledger payment message. |
| Exit, such as releasing tokens on L1 | Once all required L2-to-L1 messages are proven. | The matching Outbox roots and message witnesses, in the order the app requested. |
| Call referencing a message from an older transaction | As early as policy permits if that message is already proven and all other requirements hold. | Witness for the older message. The current request may still have to wait for its own proof. |
| Proof-only request | No execution. | A publishing prover, a verified forwarder and enough time to win the tip. |

The vault needs a proof of the L2 payment message before it pays you, even if the call ran immediately. An exit can also need proofs for several app messages.

### Where arguments come from

Some apps supply all the calldata. Others ask the relayer to fetch arguments. The node skips a request if it cannot fetch its arguments.

| Source | What to provide | Default |
|---|---|---|
| Inline calldata | No extra service. | On |
| L1 resolver | A contract read through the regular L1 RPC. If the contract returns `OffchainLookup`, the node follows its CCIP Read gateways over HTTPS. | Resolver and gateways on |
| App server | Outbound HTTPS to the app’s endpoint, which returns extra arguments. | On |
| Oxide withdrawal | Access to the portal’s enclave fleet. The node checks the enclave against its L1 registry and requests a signature for the withdrawal. | On |

Requests that need extra arguments wait for at least an L2 block. A combined node can fetch an Oxide signature while proving and make short-lived HTTP lookups near proof publication. It calls L1 resolvers against the state they need. It checks the inputs again before using a cached answer.

External servers see your IP address and can learn which requests interest you. Limit destinations with `RELAYER_ALLOWED_HTTP_HOSTS`. Use exact public DNS names. Subdomains need their own entries. Operator RPCs, signers and screening services have separate settings.

Each source has its own switch. To finalize only withdrawals from Oxide portals you trust, set
`RELAYER_ALLOWED_OXIDE_PORTALS`, leave Oxide enabled and disable inline calldata, L1 resolvers and app servers. A call
from one of those other sources can still reach a portal. Use the switches under [Argument sources](#argument-sources).
The [outbound request rules](../README.md#requests-to-servers-of-apps) describe DNS, redirects and transport limits.

## Follow a request

1. **An app reserves funds.** The L2 ledger reserves AZTEC for the gas payment and any execution and latency tips. The app sets deadlines and spending limits. A pending transaction only predicts this debit. It can still disappear.
2. **Your node decides when to act.** It checks the app, executor, timing, required proofs, arguments and deadlines. It also checks for an existing execution receipt and, when the request requires proof, whether the Outbox payment has been consumed. An earlier timing never waives a proof requirement.
3. **Your node prices and simulates the call.** It uses the intended publisher, gas, fees and target L1 block. It checks the expected payment, screening policy and remaining budget. It reserves funds and records the signed attempt before sending.
4. **One execution wins.** The first successful L1 call for a request either stores a receipt or settles immediately. A later duplicate reverts. If Ethereum includes that revert, you pay gas without earning a reward. Protect and compatible builders aim to leave the losing call out.
5. **A proof makes payment possible.** The vault can verify the payment message against the proven chain. Execution and latency rewards have separate deadlines. If the execution can still happen, settlement may have to wait for a receipt or expiry.
6. **Settlement pays the winners.** Anyone can settle. The vault pays the execution payee directly, credits the winning prover and returns unused funds to the app through the ledger. The node then calls `collect` to transfer accrued tips to that prover’s address.

### Settle during execution

Set `RELAYER_ATOMIC_EXECUTION_ENABLED=true` to use `executeAndSettle` for eligible calls. The default is off. The request must require proof of its own payment and use a supported executor. A withdrawal proof alone does not establish that the app authorized payment.

The node can use this path for a standalone call or an ordinary proof bundle. Exits that fund a guarded proof still use `execute` because the guard reads the stored receipt. The node prices the entire atomic transaction once. If settlement fails, the target call rolls back too.

After atomic success, `getReceipt` returns zeros. The Outbox records consumption and the vault’s `RequestSettled` event identifies the payee. This applies even if another operator sent the transaction while your setting was off.

### Two races, two winners

Suppose Nora proves a withdrawal first and Ravi gets the first successful exit into Ethereum. Nora earns the latency tip if the vault recorded her proof in time. Ravi earns the eligible gas payment and execution tip. If another operator submits the settlement, the vault still pays Nora and Ravi.

For each reward, a close second earns nothing. Check the canonical L1 receipt to see who won. A builder can accept an offer without including it. A reorg can change the winner until finality.

The prover normally submits through the vault’s **proof forwarder**. It submits the proof to the rollup and attempts to record it for the vault in one transaction. A valid proof can land even when recording fails. The node sends no separate recording transaction, so the tip can be lost. Regular proofs may go directly to the rollup if forwarding fails. Fast proofs require a verified forwarder.

## Choose when to spend

**Acting earlier can win you the execution tip.** If you wait for a checkpoint, a competitor may have already executed the request from the mempool. Acting sooner also increases the chance that you pay for an L1 call whose L2 payment never materializes. Set timing per app based on that risk.

| Earliest stage | What your node has seen | What can still go wrong |
|---|---|---|
| `mempool` | A pending L2 transaction whose public execution simulates successfully against the latest block. | The transaction can disappear, revert or change its request when included. Your L1 call can run before the L2 transaction. |
| `l2-block` | An L2 block containing the request. | The proposer might never publish the checkpoint. The block can disappear along with the payment. |
| `l1-checkpoint` · default | Ethereum has mined a checkpoint containing the L2 block. | A reorg can remove it or the epoch can go unproven. You can still lose the payment. |

A pending request needs a matching ledger debit and payment message in simulation. The node rechecks that it is pending before signing and sending. It defers requests with `REQUIRE_PROVEN`, messages from the same transaction or extra argument lookups. Busy nodes can also skip mempool work and pick it up in a block.

### Set a different timing for each app

Use the **authenticated Aztec address of the L2 app that called the ledger**. Replace both sample addresses with full Aztec addresses.

```sh
export RELAYER_EXECUTION_TIMING=l1-checkpoint
export RELAYER_EXECUTION_TIMING_BY_APP="0x000000000000000000000000000000000000000000000000000000000000000a:mempool,0x000000000000000000000000000000000000000000000000000000000000000b:l2-block"
```

| App | Pending transaction | L2 block | Checkpoint on L1 |
|---|---|---|---|
| A | Can execute | Can still execute | Can still execute |
| B | Wait | Can execute | Can still execute |
| Every other allowed app | Wait | Wait | Can execute |

Leave `RELAYER_ALLOWED_APPS` unset for this example. Setting it to A and B would exclude every other app, including at checkpoint time.

1. The allowlist decides **which apps** you serve.
2. An exact app entry replaces the global timing. Unlisted apps inherit the global value. You can also make one app wait longer than the rest.
3. The effective timing is the earliest permitted stage for that app. It applies to standalone executions, retries and exits in bundles. Proof and screening checks still apply. A’s withdrawal still waits for its proof.
4. Use a single comma-separated list of `address:timing` entries. Omit the variable for no overrides. Empty entries, duplicate apps, unknown timings and invalid addresses fail startup. A rule for an excluded app has no effect.

All apps draw from the same in-flight budget. An early app can consume capacity other apps need. Timing rules affect new execution decisions. They cannot revoke signed transactions or cancel payment tracking.

### Change timing on a running operator

On a node in `execute` or `both` mode, use the authenticated admin endpoint. Save both timing fields from
`aztecAdmin_getConfig` before making a change. The example below lets app A use the mempool while every other
allowed app waits for a checkpoint. Replace the sample address with the full L2 address of your app.

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "aztecAdmin_setConfig",
  "params": [{
    "relayerExecutionTiming": "l1-checkpoint",
    "relayerExecutionTimingByApp": [
      { "app": "0x000000000000000000000000000000000000000000000000000000000000000a", "timing": "mempool" }
    ]
  }]
}
```

Omit a field to keep its current value. The array **replaces all overrides**. Include any entries you want to
keep, and use `[]` to clear them. A timing override never adds an app to the allowlist. Check the result with
`aztecAdmin_getConfig` and restore the saved fields with `aztecAdmin_setConfig` when done. A node restart restores
the startup settings.

Queued requests use the new timing. The node scans pending transactions only when an allowed app can use the
mempool. An update cannot recall a transaction already sent. The log entry `Signed an L1 transaction for relay
request` includes the request ID, delivery outcome and `executionStage`. This is the stage the worker observed
when it began that attempt, which may precede signing and L1 inclusion. A proven block counts as `l1-checkpoint`.

## Control costs and losses

For each of the last eight Ethereum blocks, the relayer asks `eth_feeHistory` for the 25th percentile of priority fees paid. It takes the median of those eight values, including zeros. If `eth_maxPriorityFeePerGas` suggests more, the relayer uses that higher tip. If history is missing or incomplete, it logs a warning and uses the RPC suggestion.

To change how aggressively you bid for executions, set `RELAYER_EXECUTION_PRIORITY_FEE_PERCENTILE`. To smooth the estimate over more blocks, raise `RELAYER_EXECUTION_PRIORITY_FEE_BLOCK_COUNT`. These settings also determine the execution quote your node returns to apps. Settlement and collection use the RPC suggestion alone. The node’s total gas price cap still applies.

The node uses the rollup’s AZTEC price to compare earnings with ETH costs. If a bundle starts with a checkpoint proposal, it uses the price that the proposal leaves. You take the risk of later price changes. It checks the request’s gas allowance and simulates the call. You can spend more than the app reimburses.

- **Execution margin.** The node subtracts the L1 transaction and an estimated share of settlement costs from the gas payment and net execution tip. It budgets 230,000 gas for separate settlement. Atomic execution includes settlement in the simulated transaction cost. A new app or payee, or a latency tip, can cost more than this estimate.
- **Proof margin.** The node subtracts proof publication, recording, settlement and collection costs from eligible latency tips. It leaves compute, hardware and electricity to you. Set a proof floor that covers those costs. The node can start several partial proofs. It counts what each adds and gives shorter jobs priority behind mandatory work. The node counts earnings from unlocked exits toward this margin only when [guarded proof offers](#let-exits-pay-for-a-proof) are enabled. In `both` mode, set `RELAYER_PARTIAL_PROOFS_EXITS=measure` to see [how often they would matter](../README.md#exits-that-a-proof-would-make-possible). It only logs and counts them.
- **Failed transactions.** If the target reverts, the execution reverts and earns no receipt. If a competitor gets there first, your call can also revert. A simulation describes one possible ordering. Private delivery reduces exposure but cannot guarantee success.
- **Unpaid successes.** An L1 execution can succeed even if the app’s L2 request never gets proven. In that case the L1 action stands and the operator can lose the full gas cost.

Both minimum profits default to zero. That allows estimated break-even transactions. Raise the execution floor to absorb losses and the proof floor to cover compute. Monitor actual margins separately from the estimates.

### How much ETH can be in flight?

`RELAYER_MAX_IN_FLIGHT_WEI` defaults to **0.2 ETH** across all relay publishers and the partial proofs of the prover in the same node. It covers standalone and bundled executions, including executions after proof. It covers every proof of part of an epoch, whether latency tips pay for it, exits pay for it or you request it with `startProof`. It excludes ordinary proofs of full epochs, settlement and collection. It applies in the `execute`, `prove` and `both` modes.

A proof that [needs its exits to pay](#let-exits-pay-for-a-proof) always counts, even if it covers a whole epoch that is over. The proof, its check and its exits all count, at their maximum cost, before the node signs any of them. **That can take more than the default 0.2 ETH**, and then the node sends no such proof. Other executions share the same budget and can wait while one is in flight.

Suppose a signed transaction can cost 0.08 ETH. It leaves 0.12 ETH for other executions. If it lands for 0.03 ETH while the request awaits proof, it leaves 0.17 ETH. Once the exact request is proven and the transaction has landed, the full 0.2 ETH is available again, even if that transaction reverted. No refill or collection is needed.

An outstanding signature can still land after a private target block passes. Its maximum cost stays reserved while it can be mined. A different transaction using the nonce can release the reservation. If a mined request disappears, the node waits until it can rule out later inclusion. A reorg can restore a reservation. The node does not send an execution that could cost more than the whole budget. It logs a warning once per request.

A partial proof reserves its gas limit at its highest fee before it goes out. Each proof or check is released as soon as an L1 block uses its nonce, whatever the outcome. A reorg can restore it. A proof without room waits and is tried again at each L1 block. Full epoch proofs never wait for room.

**Check that a proof fits.** A proof can take 3,500,000 gas or more. At a maximum fee of 57 gwei, it takes the whole default of 0.2 ETH. At 100 gwei, it needs 0.35 ETH. Multiply the gas by the highest fee that you accept, and add the executions that should run next to it. The node logs a warning when a proof does not fit even alone.

**This cap limits concurrent commitments. You can lose the same amount repeatedly.** Keep only the operating funds you need in publisher accounts. Start at checkpoint timing. For early execution, choose apps whose behavior and payment risk you understand. Watch losses, account balances and the age of reservations.

## Filter apps and screen addresses

| Question | Setting | Scope |
|---|---|---|
| Whose calls will I execute? | `RELAYER_ALLOWED_APPS` | L2 app addresses. Omit for all. The list applies to execution alone and in bundles. |
| Whose tips justify starting a proof? | `PROVER_LATENCY_TIPS_ALLOWED_APPS` | Inherits the execution app list. Can include different apps. Other earned tips can still be collected. |
| Which L1 addresses can take part? | `RELAYER_SCREENING_LIST_FILE` or `RELAYER_SCREENING_URL` | L1 participants in simulated calls and third-party execution payees during settlement. |

For example, to execute for A and B but start fast proofs only for B, supply full Aztec addresses in the shell variables below. To add screening, create a file with one prohibited Ethereum address per line and set its path.

```sh
export RELAYER_ALLOWED_APPS="${APP_A},${APP_B}"
export PROVER_LATENCY_TIPS_ALLOWED_APPS="${APP_B}"
export RELAYER_SCREENING_LIST_FILE=/etc/aztec/denied-l1-addresses.txt
```

The node loads the file at startup. Restart to apply changes. If you enable both checks, the local list runs first. A local refusal stops the call before the node contacts the service.

### Connect Predicate or a compatible service

Set `RELAYER_SCREENING_URL` to the **full POST endpoint** for your Predicate policy or a service that speaks the same API. Use the exact URL. The node posts each address there without adding a path or following redirects. The service sees the addresses you screen.

For [Predicate’s v2 attestation endpoint](https://docs.predicate.io/api-reference/v2/endpoint/attestation), supply the chain and verification hash for your policy. Load the API key from your secret manager.

```sh
export RELAYER_SCREENING_URL=https://api.predicate.io/v2/attestation
export RELAYER_SCREENING_API_KEY="${PREDICATE_API_KEY}"
export RELAYER_SCREENING_CHAIN="${PREDICATE_CHAIN}"
export RELAYER_SCREENING_VERIFICATION_HASH="${PREDICATE_VERIFICATION_HASH}"
```

The relayer sends one JSON request per distinct L1 address, using that address as `from`. It sends the API key in `x-api-key`. If you omit the chain, verification hash or key, the relayer leaves out that field or header. An internal service can supply its own defaults.

```json
{
  "from": "0x4444444444444444444444444444444444444444",
  "chain": "<your chain>",
  "verification_hash": "<your policy verification hash>"
}
```

Only HTTP 2xx with `{"is_compliant": true}` clears an address. A refusal, timeout, malformed reply or outage blocks the call. The node caches verdicts for five minutes and first contacts the service when it needs a verdict. Check a real screening result to verify your credentials.

### Choose which addresses to check

The default screening method, `simulateV1`, checks the target, log emitters and observed ETH and token transfers. `trace` can see additional internal calls and contract creation. It needs a debug RPC and more memory. Use a separate L1 endpoint for it. Trace screening cannot check an exit against an unpublished proof, so automatic joint delivery turns off. Explicitly enabling both fails validation.

Even a proof-only operator may settle a request that pays another relayer. When screening is enabled, the node checks that payee. A refusal delays that settlement while the rest proceed. If someone else settles it, your accrued tip can be collected. Removing an app from the execution list does not erase old claims.

## Deliver transactions to Ethereum

| Work | Default | Independent override |
|---|---|---|
| Regular proof sent alone | Public RPC | `PROVER_NODE_PROOF_ROUTE` |
| Fast proof sent alone | Protect Fast | `PROVER_NODE_FAST_PROOF_ROUTE` |
| Execution sent alone | Protect Fast | `RELAYER_EXECUTION_ROUTE` |
| Proof with eligible exits | Direct builders when the node both publishes proofs and executes, where supported | `RELAYER_PROOF_BUNDLES_ENABLED` |

**Public.** The node submits through its normal Ethereum RPC. Pending transactions can become visible to competitors. Public execution is disabled on Ethereum mainnet. Settlement and collection use the normal RPC.

**Protect.** If a competitor executes first or the target call reverts, your transaction would revert too. [Flashbots Protect](https://docs.flashbots.net/flashbots-protect/quick-start) excludes reverting transactions, so you pay no gas when it leaves yours out. You still pay for any revert that Ethereum includes.

The node sends a single transaction with `eth_sendPrivateTransaction`. With Protect Fast, every registered Flashbots builder can see the transaction. Searchers in secure enclaves (TEEs)
also see its contents except the signature. Other searchers see its hash. See [Fast mode](../README.md#fast-mode) for
the recipients and MEV refund rates in each mode. The node picks the Flashbots endpoint on mainnet and Sepolia. Elsewhere, check whether your private endpoint offers the same protection. Ethereum itself does not enforce it. On other chains you must configure a compatible endpoint or choose another
route for each active Protect publisher. Use an HTTPS endpoint on mainnet and keep it separate from public and
debug RPCs.

**Builders.** The node sends an ordered list of signed transactions directly to eligible builders with `eth_sendBundle`. Each recipient can see and retain the entire signed offer, even when another builder includes it. On Ethereum mainnet the default pool for exits and joint bundles includes Titan, BuilderNet, Quasar, Bombora and Eureka. Check the effective list for each use. A custom list replaces the defaults. Standalone proofs sent to builders need an explicit list. Grant only the uses you intend. If no builder supports a requested standalone route, configure one or choose another route.

### Change one route at a time

These are the mainnet defaults for a combined node. Omit the bundle flag for automatic selection. Set it to false to send proofs and exits separately on these routes.

```sh
export PROVER_NODE_PROOF_ROUTE=public
export PROVER_NODE_FAST_PROOF_ROUTE=protect
export RELAYER_EXECUTION_ROUTE=protect
```

To require joint delivery support and restrict bundles to one custom builder, add the following. Supply a compatible endpoint. The explicit builder list also replaces the defaults for any other builder routes you select.

```sh
export RELAYER_PROOF_BUNDLES_ENABLED=true
export L1_BUILDER_IDS=PRIMARY
export L1_BUILDER_PRIMARY_URL="${BUILDER_URL}"
export L1_BUILDER_PRIMARY_USES=joint
export L1_BUILDER_PRIMARY_DROPPING_TX_HASHES=true
```

### Keep a persistent identity with Protect and builders

**No extra setup is required.** The node generates a private authentication key for Protect and a separate key for each builder. It saves them in `DATA_DIRECTORY` and reuses them after a restart. Back up these files to keep the same identities when you move the node.

To bring your own keys, load them from your secret manager before starting the node. You can override either key independently. Here `PRIMARY` is the builder from the example above.

```sh
export RELAYER_PRIVATE_RPC_AUTH_KEY="${PROTECT_AUTH_KEY}"
export L1_BUILDER_PRIMARY_AUTH_KEY="${PRIMARY_AUTH_KEY}"
```

These keys sign requests to the endpoints. They need no ETH. Never reuse a publisher key. Give each payee its own Protect identity because Flashbots applies gas refund delegation to the entire identity. With your own Protect key, set `RELAYER_PRIVATE_RPC_DELEGATE_REFUNDS=true` if you want the node to request gas refunds for your payee. BuilderNet refunds also go to your payee.

See [identity and refunds](../README.md#identity-and-refunds) for key files, delegation and how to recover them.

### What a bundle changes

Without bundling, the relayer observes a proof on L1 before sending the exits it unlocks. An experimental joint bundle lets a builder include the proof and exits in the same block, in order.

```text
Separate delivery    Block N   [ proof ]    Block N+1   [ exit A, exit B ]
Joint delivery       Block N   [ proof, exit A, exit B ]
```

The node simulates the proof followed by candidate exits. It drops calls that revert, fail screening or no longer pay. Each exit needs a free relay publisher. A bundle takes up to eight exits within the gas, calldata and in-flight limits. The node asks builders to drop any exit that would revert. You pay no gas for a dropped exit. Omitting an earlier exit can change what the next one does. If a builder includes a reverting transaction, you still pay gas.

Both kinds of proof can carry exits, and both wait for planning. The wait ends when planning is done, after four seconds, or two seconds before the next L1 block, whichever comes first. The proof then goes with the exits that are signed. If there are none, it goes through its own route. **With bundles on, a regular proof can therefore go out up to four seconds later, even on the public route.** A proof of a full epoch does not wait during its last two minutes or so before the proving deadline. Eligible outstanding exits go through their execution route after the proof lands.

**Experimental proposal bundles.** With `PROVER_NODE_SAME_BLOCK_PUBLISH=on`, a builder can include a pending checkpoint proposal before a fast proof and its exits. This needs early proving, a source of pending signed blob transactions and a capable builder. For an app using checkpoint timing, an exit from that pending checkpoint needs `REQUIRE_PROVEN` so the executor enforces the proof in that block. Leave this feature off to wait until you observe the checkpoint on L1.

### Let exits pay for a proof

Some exits have to wait for a proof. By default, only latency tips can justify an early one. With `RELAYER_PARTIAL_PROOFS_EXITS=guarded` in the `both` mode, the exits that the proof makes possible can cover what the tips do not. The node takes any such proof that pays now, even if the exits could wait for the regular one. For now, it works on one of these proofs at a time.

```text
Guarded delivery     Block N   [ proof, exit A, exit B, check ]
```

The check fails unless enough exits paid you. **Ethereum still keeps the proof if a builder includes it without the rest.** You then pay for the proof and whatever else landed, up to the amount the bundle reserved in flight. Use a builder only if you trust it to include the bundle whole or not at all.

This is experimental and off by default. To use it:

1. Check that the submission guard for your vault is on L1. Anyone can deploy it with `aztec relay-contracts deploy-guard`.
2. Keep joint bundles enabled. Add `guarded` to the uses of each trusted builder, for example `L1_BUILDER_PRIMARY_USES=joint,guarded` in the [custom builder example](#change-one-route-at-a-time). No default builder has this permission.
3. Set `RELAYER_PARTIAL_PROOFS_EXIT_SHARE` to the part of the exits' value that counts when a proof starts. Other relayers can win some of them while you prove. Run with `measure` first to see what happens to such exits.
4. Raise `RELAYER_MAX_IN_FLIGHT_WEI` if a whole bundle does not fit.
5. Use prover publishers without code. An EIP-7702 delegation counts as code.

**If Ethereum has only part of a bundle, the node stops offering these proofs**, even after a restart. An L1 reorg can cause that too. The error log names the transaction, its block and the builders. Look into it, start the node once with `off` or `measure`, and then set `guarded` again. Other proofs continue meanwhile.

### What happens after a miss

- **Standalone execution.** One Protect submission normally covers up to three consecutive L1 blocks. If none includes it, the node rechecks the request for the next block. A direct builder offer covers one block. See [the costs and limits of the Protect window](../README.md#several-blocks-for-each-transaction).
- **Regular proof.** After a missed private attempt, the node offers the proof again at each new L1 block. A proof of a full epoch falls back to public submission once six L1 blocks have passed without it, or once only about two minutes are left before the proving deadline. `PROVER_NODE_FULL_PROOF_PUBLIC_AFTER_BLOCKS` changes the number of blocks. That fallback sends the proof alone, with the same account and nonce. A partial proof that you requested yourself has no public fallback.
- **Fast proof.** With a private route, the node never falls back to public submission. It makes a single-block offer at each new L1 block while the proof is still useful and profitable. It checks the chain, prices and deadlines again, rebuilds any bundle and uses the private proof route when no exits remain. If your private route fails until the deadline, you lose the tip. A longer profitable proof may replace it using the same account and nonce.
- **Omitted exit.** Once a qualifying proof lands, the node can send that exit separately with the same publisher and nonce if still eligible.

A timed-out transaction may still have reached a builder. Its signature can remain valid after the target block. Keep the data directory so the node can check pending attempts against L1.

## Settlement and collection

The relayer batches settlements and collects balances. It starts looking for cheap gas when **either** the oldest eligible work reaches seven days **or** the amount owed reaches 0.1 ETH in value, including gas reimbursements. It then requires both of these conditions.

- The next block’s base fee is at or below the 10th percentile of the last 7,168 L1 blocks, roughly a day.
- The base fee plus settlement priority fee (the raw L1 RPC `eth_maxPriorityFeePerGas` suggestion) is at most 20 gwei.

The age threshold does not override the gas checks. Automatic collection can also leave amounts that cost more to collect than they pay. Proving and execution continue while collection waits. A missed execution deadline ends execution attempts. It does not erase an existing receipt.

For example, an operator owed 0.03 ETH after two days can lower the age threshold to a day. The node still waits for cheap gas. Apply this setting before starting the node.

```sh
export RELAYER_SETTLEMENT_MAX_AGE_S=86400
```

## Check operation and recover

Keep the admin API private. The examples use the default local port and the raw API key you saved when the node started. Set `ADMIN_API_KEY` in your shell. The node stores the hash. Use the same shell for the commands in the next section.

```sh
export ADMIN_RPC_URL=http://127.0.0.1:8880
admin_rpc() {
  curl --silent --show-error --fail-with-body "$ADMIN_RPC_URL" \
    -H "x-api-key: ${ADMIN_API_KEY:?Set the admin API key}" \
    -H 'content-type: application/json' \
    --data "$(printf '{"jsonrpc":"2.0","id":1,"method":"%s","params":[]}' "$1")"
}
admin_rpc relayer_getStatus
```

Check the JSON-RPC response for an `error` even on HTTP 200. Expect `result.state` to reach `running`. The node checks the relay deployment automatically at startup. The status shows the selected vault, publishers and payee. Check the startup log for routes, builder recipients and the forwarder. The node’s general health check can pass while the relayer is unavailable.

| Symptom | First checks |
|---|---|
| `starting` persists or `retrying` recurs | Inspect `lastError`, sync, signer access, RPC simulation support and disk space. For `misconfigured` check the vault and rollup. |
| Requests appear but no calls go out | Check full transaction coverage, app and executor filters, timing, proofs, lookup failures, screening and publisher balances. Look at `aztec.relayer.request.without_payload_count`. |
| Guarded proofs stopped | Find the error with the transaction and block that Ethereum had without the rest of the bundle. See [Let exits pay for a proof](#let-exits-pay-for-a-proof). |
| No fast proofs start | Check the forwarder, available prover publishers, broker and agents, spare job slots, collected IDs and tip deadlines. The default estimate needs 30 minutes to prove plus a minute to land. |
| The in-flight budget looks stuck | Compare `aztec.relayer.in_flight.committed`, `.available` and `.oldest_age` with the proven checkpoint and the pending nonces of relay and prover publishers. |
| Earnings appear low | Compare `aztec.relayer.window.earned` with `aztec.relayer.window.fees` for a complete 7- or 30-day window. Exclude regular proof fees for incremental relay margin. Subtract compute separately. Never add collected tips to earned tips a second time. |
| No payouts | Read `relayer_getPendingCollection`. Check fee history, proof finality, screening, publisher ETH and the settlement thresholds. |

**After a restart**, keep the same accounts, vault and data directory. Keep all journals intact and let the
node manage its publishers and reconcile pending signatures. If a required store is unreadable, correct
disk or permission problems before restarting. When restoring a backup, use the same snapshot
for all [relayer](../README.md#stores-that-the-node-needs) and [prover](../../prover-node/README.md#private-attempts)
stores. A stale backup can cause duplicate spending. A blank store can report completion while older payments are
still outstanding.

**Before upgrading**, check whether the release changes the default vault. Finish collecting from the old vault before switching. A new vault has separate balances and request history. Keep secure backups of the node data and authentication keys.

### Change the vault

A node uses one vault at a time. Pin the current address in `RELAYER_VAULT_ADDRESS` to keep it across an upgrade.
The request store keeps the history and failed executions of each vault separately. Claims already earned stay with
the old vault. Outstanding executions can be collected once their payment requests are proven.

#### Before you change the vault

**Protect outstanding latency tips.** Keep the old vault and use `RELAYER_MODE=collect`. Allow the
prover to finish the epochs you care about. For each tip, check that the old vault's
`getProofObservation(epoch, index)` shows a nonzero time by the deadline and that the rollup records your prover as
the first to prove the checkpoint through `getFirstProvenBy(checkpoint)`. The `forwarded` counter reports
aggregate proof recording outcomes. Check the individual observation and prover for each tip. Pending collection only shows a tip once its proof is about to
be sent or finalized. Other tips can still be at risk.

A proof records only in the selected vault. As long as apps use the old vault, more tips can be at risk. After
switching, anyone can call `recordProvenCheckpoint` on the old vault, but must do so before another epoch is proven.
If the remaining tips justify staying, keep the old vault pinned.

#### Collecting from an old vault

Use the address in the startup warning. Keep `DATA_DIRECTORY`, your publisher accounts, payee and prover IDs.

If you set `PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS`, point it to the old vault's forwarder. Restart with the
[old vault settings](#service-accounts-and-storage) and follow [Shut down and collect](#shut-down-and-collect) to completion. Then restart with the new vault and original mode.
A repeated warning after you switch back means the node still sees outstanding work.

While draining, the node neither executes nor settles or collects for the new vault, and the prover records there
again only after you return. The request tracker catches up then, subject to deadlines and available transactions.
The metrics cover the active vault. The metric identity changes with the vault unless you set `RELAYER_ID`.

## Shut down and collect

For a routine restart, stop the node normally and keep its storage. To retire, stop taking new work first. A forced collection can spend more ETH than the AZTEC it recovers.

**1. Stop taking new work.** Restart with `RELAYER_MODE=collect`. Keep the same vault, data, beneficiaries and publisher keys. Leave enough ETH to send collection transactions. If you are retiring from proving too, finish your mandatory proofs and stop all producers of new tips for those IDs.

**2. Check what is owed.**

```sh
admin_rpc relayer_getPendingCollection
```

| Response field | What to check |
|---|---|
| `isComplete`, `problems`, `l1Block` | Check freshness and coverage. A missing amount means unknown. |
| `collectible` | Compare `value` with `gasCost` in wei. `amount` is in AZTEC base units. `settlements` covers requests and `balances` covers credits already in the vault. |
| `waiting` | Read each reason, known amount, estimate and unknown count. A request may still need proof, finality, a receipt, a witness, screening clearance or publisher funds. |
| `beneficiaries` | Verify every current and former payee and prover ID. |
| `run`, `completion` | `run` covers the manual run. `completion` covers all tracked work. |

**3. Force collection if the cost is acceptable.** This call sends transactions. It bypasses the normal age, amount, low-base-fee and settlement gas-price gates. It still enforces the node-wide gas cap, simulation, screening, proof requirements and account availability.

```sh
admin_rpc relayer_collectPending
```

The API returns `accepted`, `already-running` or `nothing-to-collect`. Poll for the result while the job runs in the background.

```sh
admin_rpc relayer_getPendingCollection
```

**4. Check progress.** A `finished` run covers the work it took on when it started. New balances and newly proven requests can arrive later. For `incomplete` inspect `run.blockers`. After `interrupted` or once a blocker clears, call again. A forced run does not change the automatic thresholds.

**5. Confirm final completion.** Keep the node online until `completion` is `done` and `aztec.relayer.settlement.is_done` has stayed at 1 for an hour. A zero collectible balance alone is insufficient. Tips that did not pay for their proof can appear after the
prover stops, and payment waits for finality. Automatic collection can leave claims that are worth less than their
gas or blocked by screening. Resolve `unknown` and check that you have the original store. Before reusing any accounts, also verify their outstanding L1 attempts have resolved. Then stop the node or switch to `RELAYER_MODE=off`.

## Configuration reference

Defaults apply when you omit an option. Use whole wei for amounts unless the setting specifies ETH or gwei. Use
decimal strings in deployment templates. Store secrets in a keystore or your deployment’s secret manager.

### Service, accounts and storage

| Environment variable | Default | CLI flag | Keystore field | When to set it |
|---|---|---|---|---|
| `RELAYER_MODE` | off | `--relayer.mode` |  | Choose execute, prove, both or collect. |
| `RELAYER_VAULT_ADDRESS` | Release default, if any | `--relayer.vaultAddress` |  | Required if your release has no default for the rollup. Override the default to pin a deployment or drain an old vault. Set explicitly on a prover that records proofs with the relayer off. Empty or zero is invalid for an active relayer. |
| `DATA_DIRECTORY` | Required |  |  | Persistent node storage. Keep the journals, keys and request store across restarts. |
| `KEY_STORE_DIRECTORY` | Unset |  |  | Read node accounts here instead of publisher environment variables. |
| `RELAYER_PAYEE_ADDRESS` | Required for execution | `--relayer.payeeAddress` | `relayer.payee` | Use a nonzero L1 address other than the vault. In prove and collect modes, the local prover ID is the default if the node has one. Keep the old beneficiary when draining. |
| `RELAYER_PUBLISHER_PRIVATE_KEYS` | Unset | `--relayer.publisherPrivateKeys` | `relayer.publisher` | Comma-separated keys for dedicated funded relay accounts. Supply these, remote addresses or a keystore. |
| `RELAYER_PUBLISHER_ADDRESSES` | Unset | `--relayer.publisherAddresses` | `relayer.publisher` | Comma-separated relay publisher addresses for a remote signer. |
| `WEB3_SIGNER_URL` | Unset |  | `remoteSigner` | Signer endpoint for address-based publisher settings. |
| `RELAYER_ID` | Derived | `--relayer.id` |  | Metric name based on deployment, payee and provers. For a stable label use up to 64 letters, digits, dots, underscores or hyphens, starting with a letter or digit. |
| `RELAYER_ACCOUNTING_ENABLED` | true | `--relayer.accountingEnabled` |  | Seven- and thirty-day earnings and fees. Count shared beneficiaries on one node to avoid double counting. |

To [collect from an old vault](#change-the-vault), keep your existing accounts and data directory and set these overrides.

```sh
export RELAYER_VAULT_ADDRESS="${OLD_VAULT}"
export RELAYER_MODE=collect
```

### Execution policy

| Environment variable | Default | CLI flag | Keystore field | When to set it |
|---|---|---|---|---|
| `RELAYER_EXECUTION_TIMING` | l1-checkpoint | `--relayer.executionTiming` |  | Choose mempool, l2-block or l1-checkpoint for apps without an override. |
| `RELAYER_EXECUTION_TIMING_BY_APP` | Unset | `--relayer.executionTimingByApp` |  | Comma-separated Aztec address:timing pairs. Replaces the default per app. Grants no access. |
| `RELAYER_ALLOWED_APPS` | All apps | `--relayer.allowedApps` |  | Comma-separated L2 addresses for execution. Also supplies the default tip list. An empty list is invalid. |
| `RELAYER_EXECUTION_AUTHORITY_IDS` | 0 | `--relayer.executionAuthorityIds` |  | Comma-separated executor IDs in the vault. Review the executors before adding any. |
| `RELAYER_MIN_PROFIT_WEI` | 0 | `--relayer.minProfitWei` |  | Nonnegative estimated margin per execution after gas and settlement. |
| `RELAYER_EXECUTION_PRIORITY_FEE_PERCENTILE` | 25 | `--relayer.executionPriorityFeePercentile` |  | Percentile (0–100) of recent L1 block rewards from `eth_feeHistory` for the execution priority fee. Does not affect settlement or collection. |
| `RELAYER_EXECUTION_PRIORITY_FEE_BLOCK_COUNT` | 8 | `--relayer.executionPriorityFeeBlockCount` |  | Number of recent L1 blocks (1–1024) read via `eth_feeHistory` for the execution priority fee. |
| `RELAYER_MAX_IN_FLIGHT_WEI` | 200000000000000000 | `--relayer.maxInFlightWei` |  | Positive shared budget in wei for executions and partial proofs. Includes early and bundled calls, and whole guarded bundles with their proof. Excludes ordinary full epoch proofs. |
| `RELAYER_MONITORING_WINDOW_S` | 86400 | `--relayer.monitoringWindowS` |  | Stop at the earlier of the execution deadline or this interval from the L2 block used to build the transaction. Maximum 604800. |
| `RPC_SIMULATE_PUBLIC_MAX_GAS_LIMIT` | 10000000000 |  |  | Limits public gas for L2 simulation of a pending transaction. |

### Argument sources

| Environment variable | Default | CLI flag | Keystore field | When to set it |
|---|---|---|---|---|
| `RELAYER_ATOMIC_EXECUTION_ENABLED` | false | `--relayer.atomicExecutionEnabled` |  | Execute and settle eligible proven requests in one transaction, except exits that fund guarded proofs. |
| `RELAYER_VANILLA_ENABLED` | true | `--relayer.vanillaEnabled` |  | Execute requests that supply all their calldata. |
| `RELAYER_L1_RESOLVERS_ENABLED` | true | `--relayer.l1ResolversEnabled` |  | Read extra arguments from L1 contracts. |
| `RELAYER_CCIP_READ_ENABLED` | true | `--relayer.ccipReadEnabled` |  | Allow resolver OffchainLookup over HTTPS when L1 resolvers are enabled. |
| `RELAYER_APP_SERVERS_ENABLED` | true | `--relayer.appServersEnabled` |  | Allow direct HTTP payloads over HTTPS. Independent of CCIP and Oxide. |
| `RELAYER_ALLOWED_HTTP_HOSTS` | Eligible public hosts | `--relayer.allowedHttpHosts` |  | Exact DNS names for app servers, CCIP and Oxide. No wildcards, ports, paths or IP addresses. |
| `RELAYER_OXIDE_ENABLED` | true | `--relayer.oxideEnabled` |  | Fetch enclave signatures to finalize Oxide withdrawals. |
| `RELAYER_ALLOWED_OXIDE_PORTALS` | All portals | `--relayer.allowedOxidePortals` |  | Comma-separated L1 portal addresses. Limits which Oxide withdrawals to finalize. An empty list is invalid. |
| `RELAYER_OXIDE_ATTESTATION_TIMEOUT_MS` | 15000 | `--relayer.oxideAttestationTimeoutMs` |  | Enclave key lookup timeout. Maximum 30000. |
| `RELAYER_OXIDE_FINALIZATION_TIMEOUT_MS` | 90000 | `--relayer.oxideFinalizationTimeoutMs` |  | Withdrawal signature timeout. Maximum 180000. |

### Publisher funding

| Environment variable | Default | CLI flag | Keystore field | When to set it |
|---|---|---|---|---|
| — | Unset |  | `fundingAccount` | Top-level keystore field for a dedicated L1 signer. Funds the relay and prover publishers in its file and any validator blocks without an override. |
| `PUBLISHER_FUNDING_THRESHOLD` | Unset |  |  | Balance in decimal ETH below which a publisher gets a top-up. Requires a funding account and amount. |
| `PUBLISHER_FUNDING_AMOUNT` | Unset |  |  | Positive fixed transfer in decimal ETH for each eligible publisher. Omit both funding settings to leave automatic top-ups disabled. A node with a relayer does not start with only one. |
| `PUBLISHER_LOW_BALANCE_WARNING_MULTIPLIER` | 4 |  |  | Warn when a prover or sequencer publisher has less than this multiple of a reference transaction’s cost at current fees. This warning does not trigger a transfer. |

### Proof scheduling and publication

| Environment variable | Default | CLI flag | Keystore field | When to set it |
|---|---|---|---|---|
| `PROVER_ID` | Set for a fast prover |  | `prover.id` | L1 beneficiary for latency tips. With publisher keys and no explicit ID, only the first key is used. |
| `PROVER_PUBLISHER_PRIVATE_KEYS` | Unset |  | `prover.publisher` | At least two funded publishers for fast proofs. Keep separate from relay accounts. |
| `PROVER_PUBLISHER_ADDRESSES` | Unset |  | `prover.publisher` | Remote signer alternative to prover private keys. |
| `PROVER_BROKER_HOST` | External broker URL |  |  | Use a compatible broker that understands mandatory and discretionary jobs. |
| `PROVER_AGENT_COUNT` | 1 |  |  | Local agents. Use 0 if all agents connect separately. |
| `RELAYER_PARTIAL_PROOFS_MIN_PROFIT_WEI` | 0 | `--relayer.partialProofsMinProfitWei` |  | Minimum proof margin after estimated L1 costs. Include compute in your chosen floor. |
| `RELAYER_PARTIAL_PROOFS_PROVING_TIME_S` | 1800 | `--relayer.partialProofsProvingTimeS` |  | Expected proof time. The scheduler adds 60 seconds for inclusion. Set from measurements. |
| `RELAYER_PARTIAL_PROOFS_EXITS` | off | `--relayer.partialProofsExits` |  | Set measure to count exits that an earlier proof would make possible. Set guarded to let them [pay for it](#let-exits-pay-for-a-proof). Needs the both mode. |
| `RELAYER_PARTIAL_PROOFS_EXIT_SHARE` | Required with guarded | `--relayer.partialProofsExitShare` |  | Part of the value of those exits that counts to start a proof. Above 0 and at most 1. |
| `PROVER_LATENCY_TIPS_ALLOWED_APPS` | Execution app list | `--relayer.proverLatencyTipsAllowedApps` |  | Override the L2 apps whose tips can justify a fast proof. Omit both lists for all apps. |
| `PROVER_NODE_MAX_PENDING_JOBS` | 10 |  |  | Reserve room for mandatory work. Use at least 2 for fast proving, or 0 for unlimited sessions. |
| `PROVER_NODE_DISABLE_PROOF_PUBLISH` | false |  |  | Keep false to publish proofs and earn tips. |
| `PROVER_NODE_DISABLE_FULL_EPOCH_PROVING` | false |  |  | Set true only to skip automatic full epochs when you have no such duty. |
| `PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS` | Derived from vault |  |  | Override only for a compatible forwarder for the same vault. |
| `PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS` | Unset |  |  | Bypasses automatic forwarding. Incompatible with scheduling proofs for tips. |

### Routes and private RPCs

| Environment variable | Default | CLI flag | Keystore field | When to set it |
|---|---|---|---|---|
| `RELAYER_EXECUTION_ROUTE` | protect | `--relayer.executionRoute` |  | Standalone executions. Alternative builders, or public off mainnet. |
| `PROVER_NODE_PROOF_ROUTE` | public |  |  | Regular proofs sent alone. Alternatives protect and builders. |
| `PROVER_NODE_FAST_PROOF_ROUTE` | protect |  |  | Fast proofs sent alone. Alternatives builders and public. Public reveals the pending proof to competitors. |
| `RELAYER_PRIVATE_RPC_URL` | Chain default | `--relayer.privateRpcUrl` |  | Protect endpoint for execution. Automatic on Ethereum mainnet and Sepolia. A custom endpoint must support eth_sendPrivateTransaction. Empty is invalid. This setting and the execution Fast and block-window settings apply only to Protect. |
| `RELAYER_PRIVATE_RPC_FAST` | true | `--relayer.privateRpcFast` |  | Use Fast for Protect execution. Set false for standard mode. |
| `RELAYER_PRIVATE_RPC_MAX_BLOCKS` | 3 | `--relayer.privateRpcMaxBlocks` |  | Protect validity window for a standalone execution. Range 1–25. Proof offers target one block each. |
| `RELAYER_PRIVATE_RPC_AUTH_KEY` | Generated and persisted | `--relayer.privateRpcAuthKey` |  | Optional private key for Protect requests, including proofs and standalone executions. Otherwise the node saves a generated key in `DATA_DIRECTORY`. |
| `RELAYER_PRIVATE_RPC_DELEGATE_REFUNDS` | Automatic | `--relayer.privateRpcDelegateRefunds` |  | Delegate Flashbots gas refunds to the payee for a generated identity. For your own key set true to request delegation. False leaves any prior delegation intact. |
| `PROVER_NODE_PRIVATE_RPC_URL` | Chain default |  |  | Override the Protect endpoint for proofs. Use an endpoint separate from public and debug RPCs. |
| `PROVER_NODE_PRIVATE_RPC_FAST` | true |  |  | Use Fast for proofs sent through Protect. Set false for standard mode. |
| `PROVER_NODE_FULL_PROOF_PUBLIC_AFTER_BLOCKS` | 6 |  |  | L1 blocks without a full epoch proof before it goes to the public pool. It also goes there with about two minutes left. Proofs of part of an epoch with a private route never do. Minimum 1. |

### Builders and bundles

| Environment variable | Default | CLI flag | Keystore field | When to set it |
|---|---|---|---|---|
| `RELAYER_PROOF_BUNDLES_ENABLED` | Automatic | `--relayer.proofBundlesEnabled` |  | Omit for joint delivery when publishing proofs and executing with compatible builders and screening. True requires support. False sends separately. With bundles, all proofs can wait for exits. |
| `RELAYER_BUNDLE_SIMULATION_MAX_GAS` | 50000000 | `--relayer.bundleSimulationMaxGas` |  | Total gas budget for a simulated bundle. Lower to match your provider, for example Geth’s `--rpc.gascap`. |
| `PROVER_NODE_MAX_EXIT_PLANNING_MS` | 4000 |  |  | How long any proof may wait for exits. Range 0–4000. With 0, a proof takes only the exits signed by the time it is. |
| `PROVER_NODE_DISPATCH_LEAD_MS` | 2000 |  |  | Stop waiting this many milliseconds before the block. Above 0 and less than one L1 slot. |
| `PROVER_NODE_SAME_BLOCK_PUBLISH` | off |  |  | Experimental. Set on for pending proposal bundles. Requires early proving, the fast builders route and a builder supporting proof, proposal and blobs. |
| `PROVER_NODE_EARLY_BLOCK_PROVING` | false |  |  | Start block proving before checkpoint inclusion. Needed for pending proposal bundles. |
| `L1_BUILDER_IDS` | Known builders for exits and joint on mainnet |  |  | A comma-separated list replaces the defaults. An empty list disables them. Use uppercase letters, digits and underscores. |
| `L1_BUILDER_<ID>_URL` | Required for custom entries |  |  | Builder endpoint supporting eth_sendBundle. Use HTTPS on mainnet. Keep it separate from node and debug RPCs. |
| `L1_BUILDER_<ID>_AUTH_KEY` | Generated and persisted |  |  | Optional private key for this builder. Otherwise the node saves a separate generated key for each builder in `DATA_DIRECTORY`. |
| `L1_BUILDER_<ID>_USES` | Required for custom entries |  |  | Comma-separated exit, proof, joint, proposal or guarded. Include joint for proof plus exits. Guarded needs [full trust in the builder](#let-exits-pay-for-a-proof). |
| `L1_BUILDER_<ID>_DROPPING_TX_HASHES` | false for custom entries |  |  | Set true only for a compatible builder. Required for joint, proposal and guarded. |
| `L1_BUILDER_<ID>_BLOBS` | false for custom entries |  |  | Whether the builder accepts blob transactions with their blobs. Required for proposal. |

### Screening

| Environment variable | Default | CLI flag | Keystore field | When to set it |
|---|---|---|---|---|
| `RELAYER_SCREENING_LIST_FILE` | Unset | `--relayer.screeningListFile` |  | Local L1 address denylist. Blank lines and # comments are ignored. Restart after changes. An invalid or empty denylist fails startup. |
| `RELAYER_SCREENING_URL` | Unset | `--relayer.screeningUrl` |  | Full Predicate v2 or compatible POST endpoint. Each address needs an affirmative verdict. |
| `RELAYER_SCREENING_API_KEY` | Unset | `--relayer.screeningApiKey` |  | Service key sent in x-api-key. Requires the URL. |
| `RELAYER_SCREENING_CHAIN` | Unset | `--relayer.screeningChain` |  | Optional chain field for the service. Requires the URL. |
| `RELAYER_SCREENING_VERIFICATION_HASH` | Unset | `--relayer.screeningVerificationHash` |  | Optional verification_hash for the service. Requires the URL. |
| `RELAYER_SCREENING_METHOD` | simulateV1 | `--relayer.screeningMethod` |  | Uses traceTransfers. Select trace for debug tracing. Neither affects how the node checks settlement payees. |
| `RELAYER_SCREENING_MAX_ADDRESSES` | 64 | `--relayer.screeningMaxAddresses` |  | Refuse calls with more participants. Range 1–256. |
| `RELAYER_SCREENING_TRACE_MAX_GAS` | Unset | `--relayer.screeningTraceMaxGas` |  | Trace only. Replaces the JavaScript tracer size check with a transaction gas bound. Choose only if you can manage debug RPC memory use. |

### Settlement and collection

| Environment variable | Default | CLI flag | Keystore field | When to set it |
|---|---|---|---|---|
| `RELAYER_PROVER_IDS` | Local prover if present | `--relayer.proverIds` |  | Comma-separated IDs to collect for. Replaces the default, so include your local ID when proving for tips. The store remembers previous beneficiaries. |
| `RELAYER_SETTLEMENT_MAX_AGE_S` | 604800 | `--relayer.settlementMaxAgeS` |  | After this age, look for cheap gas even below the amount threshold. |
| `RELAYER_SETTLEMENT_AMOUNT_WEI` | 100000000000000000 | `--relayer.settlementAmountWei` |  | Includes gas reimbursement. Allows early settlement or collection. |
| `RELAYER_SETTLEMENT_MAX_GAS_PRICE_GWEI` | 20 | `--relayer.settlementMaxGasPriceGwei` |  | Maximum total gas price including priority fee for automatic settlement and collection. |

### Shared node and admin settings

| Environment variable | Default | CLI flag | Keystore field | When to set it |
|---|---|---|---|---|
| `L1_CHAIN_ID` | Network setting |  |  | Must match the RPC and deployment. |
| `ETHEREUM_HOSTS` | Node setting |  |  | L1 RPCs for reads, simulation, receipts and public submission. Require `eth_simulateV1` with time and base fee overrides and `eth_feeHistory` in 1,024-block chunks up to 7,168 blocks back. |
| `ETHEREUM_DEBUG_HOSTS` | Regular RPC if omitted |  |  | Separate trace RPCs for the trace screening method. |
| `AZTEC_ADMIN_PORT` | 8880 |  |  | Restrict access to the admin API. It can spend publisher funds. |
| `AZTEC_ADMIN_API_KEY_HASH` | Generated on first start |  |  | SHA-256 hex hash of your chosen admin key. Send the raw key in x-api-key. |
| `ETHEREUM_SLOT_DURATION` | 12 |  |  | L1 slot length in seconds. Match your network. |
| `L1_GAS_PRICE_MAX` | 2000 |  |  | Node-wide maximum gas price in gwei. Still applies to manual collection. |
| `L1_GAS_LIMIT_BUFFER_PERCENTAGE` | 20 |  |  | Buffer on estimated gas limits. |
| `L1_BLOB_FEE_PER_GAS_MAX` | 3000 |  |  | Maximum blob fee in gwei on applicable node transactions. |
| `L1_PRIORITY_FEE_BUMP_PERCENTAGE` | 20 |  |  | Initial priority fee increase, in percent. Applies to sequencer and prover transactions. |
| `L1_PRIORITY_FEE_RETRY_BUMP_PERCENTAGE` | 50 |  |  | Priority fee increase when replacing, in percent. Applies to sequencer and prover transactions. |
| `L1_MINIMUM_PRIORITY_FEE_PER_GAS_GWEI` | 0 |  |  | Minimum priority fee in gwei. Applies to sequencer and prover transactions. |
| `L1_MINIMUM_PRIORITY_FEE_PER_GAS_FOR_CAP_GWEI` | 0.001 |  |  | Floor for the sequencer and prover competitive fee cap. |
| `L1_TX_MONITOR_MAX_ATTEMPTS` | 3 |  |  | Shared L1 fee speed-up attempts. Separate from proof retries and Protect validity. |
| `L1_TX_MONITOR_CHECK_INTERVAL_MS` | 1000 |  |  | Receipt polling interval. |
| `L1_TX_MONITOR_STALL_TIME_MS` | 12000 |  |  | Time without progress before a transaction is considered stalled. |
| `L1_TX_MONITOR_TX_TIMEOUT_MS` | 120000 |  |  | Pending transaction timeout. Zero restores the default for relay publishers. |
| `L1_TX_MONITOR_CANCEL_TX_ON_TIMEOUT` | true for general node use |  |  | Relay publishers always disable automatic cancellation. |
| `L1_TX_MONITOR_TX_CANCELLATION_TIMEOUT_MS` | 288000 |  |  | Time to wait for a cancellation on roles that use cancellation. |
| `L1_TX_MONITOR_TX_UNSEEN_CONSIDERED_DROPPED_MS` | 72000 |  |  | Wait before treating an unseen transaction as dropped. A private signature may remain valid. |
