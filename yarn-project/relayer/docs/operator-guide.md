# Operating an Aztec relayer

An Aztec app can pay you to call an Ethereum contract, to prove its Aztec block early, or to do both. **You spend ETH up front and earn AZTEC later.**

One app might ask you to update a price as soon as you see its Aztec transaction. A bridge withdrawal usually needs a proof first. You can serve both apps on one node, and set the earliest execution time for each.

This guide says how to set up a relayer, run it and stop it. The [README of the relayer](../README.md) has the details of how it works. If you have an app that wants to pay for relaying, read the [guide for app developers](app-developer-guide.md).

## Choose a role

**If you run a full node without proving infrastructure, start with `execute`.** You can relay calls and exits with the proofs that other operators publish.

**Choose `prove` or `both` only if you can run a prover**: a prover node, a broker that hands out jobs, and agents that make the proofs. Proving takes much more CPU and memory than relaying. Measure how long a proof takes on your hardware before you count on tips.

| Term | Meaning |
|---|---|
| Checkpoint | A group of Aztec (L2) blocks that is published on Ethereum (L1) |
| Fast proof | A proof of part of an epoch, before the regular proof of the whole epoch. Provers make them to earn tips |
| Publisher | An L1 account of the node that signs transactions and pays for them |
| Payee | The L1 address that receives what executions earn |
| Prover ID | The L1 address that receives latency tips. It can be the same as the payee |

`RELAYER_MODE` is the role:

| Mode | What your node does | Funded L1 accounts |
|---|---|---|
| `execute` | Finds requests, calls L1 contracts, and settles what it earns | Two or more relay publishers. One works, but settlements then wait for executions |
| `prove` | Starts fast proofs when latency tips pay for them, and settles and collects the tips. It makes no calls for apps | Two or more prover publishers, and one relay publisher for settlements |
| `both` | Both jobs | Two or more prover publishers, and two or more relay publishers |
| `collect` | Starts nothing new, and settles and collects what an earlier mode left | The same relay publishers as before |
| `off`, the default | Nothing | None |

No other setting starts any of this: a key, a price, a URL or a vault does nothing without a mode. A prover goes on with its regular proofs in every mode.

## Set up the node

You need a node that works on your network, with `DATA_DIRECTORY` on a disk that lasts. The relayer keeps there what it signed and what it is owed.

**Use L1 accounts that nothing else uses**, and fund each one with ETH. The node does not start if another of its roles has the same account. Do not send anything from them yourself.

### Minimal configurations

Add one of these to the configuration of your mainnet node. Set the values in `${…}` from your environment or your secret manager. Separate several keys with commas.

`RELAYER_VAULT_ADDRESS` is the L1 address of the relay vault. Check it first with [`aztec relay-contracts verify`](../../../l1-contracts/README.md#deploying-the-relay-contracts). You can only leave it out if your release has a default vault for the rollup. If it has none, the node does not start and says so.

**Execute only.**

```sh
export RELAYER_MODE=execute
export RELAYER_VAULT_ADDRESS="${VAULT}"
export RELAYER_PAYEE_ADDRESS="${PAYEE}"
export RELAYER_PUBLISHER_PRIVATE_KEYS="${RELAY_KEY_1},${RELAY_KEY_2}"
aztec start --node
```

**Prove only.** This example has a separate broker with agents of its own. Set the prover ID, or the prover only uses the first of its keys. The relay publisher pays to settle and collect the tips.

```sh
export RELAYER_MODE=prove
export RELAYER_VAULT_ADDRESS="${VAULT}"
export RELAYER_PUBLISHER_PRIVATE_KEYS="${SETTLEMENT_KEY}"
export PROVER_ID="${PROVER_BENEFICIARY}"
export PROVER_PUBLISHER_PRIVATE_KEYS="${PROVER_KEY_1},${PROVER_KEY_2}"
export PROVER_BROKER_HOST="${BROKER_URL}"
export PROVER_AGENT_COUNT=0
aztec start --prover-node
```

**Both.** The payee receives what executions earn, and the prover ID receives the latency tips.

```sh
export RELAYER_MODE=both
export RELAYER_VAULT_ADDRESS="${VAULT}"
export RELAYER_PAYEE_ADDRESS="${PAYEE}"
export RELAYER_PUBLISHER_PRIVATE_KEYS="${RELAY_KEY_1},${RELAY_KEY_2}"
export PROVER_ID="${PROVER_BENEFICIARY}"
export PROVER_PUBLISHER_PRIVATE_KEYS="${PROVER_KEY_1},${PROVER_KEY_2}"
export PROVER_BROKER_HOST="${BROKER_URL}"
export PROVER_AGENT_COUNT=0
aztec start --prover-node
```

If the broker runs apart, update it before the prover node. An older one does not keep fast proofs behind the regular ones.

With Kubernetes, `node.node.relayer.mode` in the [prover chart](../../../spartan/aztec-prover-stack/README.md#relayer-and-scheduler) turns on the relayer of a prover node. That README has the rest of its values.

### Choose where to keep the keys of the publishers

With Web3Signer, the node only has the **addresses** of your publishers. The signer has their keys. The node never needs the key of the payee.

**Web3Signer with environment variables.** Leave out `KEY_STORE_DIRECTORY` and the variables with private keys. Replace the addresses and the URL.

```sh
export RELAYER_MODE=execute
export RELAYER_VAULT_ADDRESS="${VAULT}"
export RELAYER_PAYEE_ADDRESS=0x1111111111111111111111111111111111111111
export WEB3_SIGNER_URL=https://signer.example.org
export RELAYER_PUBLISHER_ADDRESSES=0x2222222222222222222222222222222222222222,0x3333333333333333333333333333333333333333
aztec start --node
```

**Web3Signer with a keystore file.** Save this as `/etc/aztec/keys/accounts.json`.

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

Give the node the **directory** of the file. Leave the publishers and the URL of the signer out of the environment.

```sh
export RELAYER_MODE=execute
export RELAYER_VAULT_ADDRESS="${VAULT}"
export KEY_STORE_DIRECTORY=/etc/aztec/keys
aztec start --node
```

For a node that also proves, add `prover.id` and a `prover.publisher` list with other accounts to that file. Without a file, use `PROVER_ID` and `PROVER_PUBLISHER_ADDRESSES`. Check that the signer can sign for every publisher.

### Top up the L1 accounts of the relayer

The node can refill the accounts of the relayer from a funding account. One funding account serves the relayer, the prover and the validators of a node.

1. Create an L1 account that nothing else uses, and send ETH to it. **Keep in it only what you can afford to lose**, since nothing limits what the node takes from it over time.
2. Add it to a keystore file in `KEY_STORE_DIRECTORY`, next to the accounts of a role. A file with only the funding account is not valid. If several files have a `fundingAccount`, it has to be the same.

   ```json
   {
     "schemaVersion": 1,
     "fundingAccount": "0x<private key>",
     "relayer": {
       "payee": "0x<address>",
       "publisher": ["0x<private key>", "0x<private key>"]
     }
   }
   ```

   The accounts of the relayer have to be in the keystore too. With `KEY_STORE_DIRECTORY`, the node rejects `RELAYER_PUBLISHER_PRIVATE_KEYS`.
3. Set when to refill an account, and with how much, in ETH:

   ```sh
   export PUBLISHER_FUNDING_THRESHOLD=0.1
   export PUBLISHER_FUNDING_AMOUNT=0.5
   ```

   These are examples. The threshold has to pay for what an account can spend until its top-up is mined.
4. Restart the node. It checks the balances when it starts, and then every minute.

It works with the modes `execute`, `prove`, `both` and `collect`.

**Use a funding account in one node only**, and do not send anything else from it.

| Metric | Alert when |
|---|---|
| `aztec.l1_publisher.funder_balance` | It has less than a few top-ups left |
| `aztec.l1_publisher.funding_count` with `aztec.status` `unaffordable` | It goes up. The funding account needs ETH |
| `aztec.l1_publisher.funding_count` with `aztec.status` `failed` | It keeps going up. Look at the L1 RPC and the warnings in the log |
| `aztec.l1_publisher.balance` | An account stays below the threshold for more than a few minutes |

These need you:

- **The funding account is empty.** Send ETH to it, or to the accounts if they need it at once.
- **The log says that an account gets no top-ups, since something else used it.** The node never refills it. Someone else may have its key, so move what is left, and put a new account in its place.
- **The node waits for an earlier transaction of the funding account.** It sends no top-ups until that one is mined or dropped. Check that nothing else uses the account.

The top-ups and their gas are not in the earnings and fees that the relayer reports.

### Prove and collect in different nodes

A relayer can collect the tips of a prover in another node, with its ID in `RELAYER_PROVER_IDS`. Set the same `RELAYER_VAULT_ADDRESS` in the prover node, also if it has no relayer. Without it, that node does not record its proofs in the vault, and their tips are lost.

## What you can relay

An **execution** asks for one L1 call. A **latency tip** pays the first prover that proves the block of the request before a deadline. A request can have one of them or both.

### Which calls need a proof?

| Request | When it can be executed at the earliest | What the node needs |
|---|---|---|
| A call that does not depend on L2, such as an update of a price | From the L2 mempool, if you allow it | The full L2 transaction, and an L1 simulation that works |
| A call with `REQUIRE_PROVEN` | Once a proof covers the request | The witness of the payment message of the request |
| An exit, such as a withdrawal from a bridge | Once all the L2-to-L1 messages that it uses are proven | The witness of each message |
| A call that uses a message of an earlier transaction | When you allow it, if that message is already proven | The witness of that message |
| Only a latency tip | Never. There is nothing to execute | A prover that publishes through the proof forwarder of the vault |

The vault only pays once the request is proven, also for a call that ran at once.

### Which kinds of requests

Some requests bring all the arguments of their call. The others leave some for the relayer to find. You can turn each kind on and off. They are all on by default:

| Where the arguments come from | Setting | What the node does |
|---|---|---|
| The request itself | `RELAYER_VANILLA_ENABLED` | Nothing else |
| An L1 contract | `RELAYER_L1_RESOLVERS_ENABLED` | Calls it through your L1 RPC |
| Gateways that such a contract names ([ERC-3668](https://eips.ethereum.org/EIPS/eip-3668)) | `RELAYER_CCIP_READ_ENABLED` | Sends HTTPS requests to them |
| A server of the app | `RELAYER_APP_SERVERS_ENABLED` | Sends an HTTPS request to it |
| An enclave of Oxide, for a withdrawal | `RELAYER_OXIDE_ENABLED` | Checks the enclave against its registry on L1, and asks it for a signature over HTTPS |

**The last three tell strangers the IP address of your node and what it is about to execute.** To send them nothing:

```sh
export RELAYER_CCIP_READ_ENABLED=false
export RELAYER_APP_SERVERS_ENABLED=false
export RELAYER_OXIDE_ENABLED=false
```

To only allow some servers, list their exact names. A name does not include the ones under it, and the list turns nothing on. It does not limit your own services, such as the L1 RPC, the signer or the screening.

```sh
export RELAYER_ALLOWED_HTTP_HOSTS=prices.example.com,gateway.example.org
```

To only finalize withdrawals from the Oxide portals that you choose, turn off the other kinds, since their calls can also reach a portal:

```sh
export RELAYER_VANILLA_ENABLED=false
export RELAYER_L1_RESOLVERS_ENABLED=false
export RELAYER_APP_SERVERS_ENABLED=false
export RELAYER_ALLOWED_OXIDE_PORTALS="${PORTAL_1},${PORTAL_2}"
```

## Follow a request

1. **An app reserves funds.** The L2 ledger sets aside AZTEC for the gas, the tip of the execution and the latency tip. The app sets the deadlines and the highest prices.
2. **Your node decides when to act.** It checks the app, the kind of request, the timing, the proofs, the arguments and the deadline, and that nobody executed it yet.
3. **Your node prices and simulates the call**, with the account, the gas and the fees of the real transaction, on the last L1 block. It checks the profit, the screening and the limit of what is in flight. It writes down the transaction before it sends it.
4. **One execution wins.** The first L1 call that works for a request records who gets paid. A later one reverts, and pays for its gas if a block has it.
5. **A proof makes the payment possible.** The execution and the latency tip have separate winners and deadlines.
6. **A settlement pays.** Anyone can send it, and the payment always goes to the same addresses. The vault sends what an execution earns to its payee, and keeps the latency tip for the prover ID until someone collects it. Your node does both.

Suppose Nora proves a withdrawal first, and Ravi is the first to execute it. Nora earns the latency tip if the vault recorded the proof in time, and Ravi earns the gas payment and the execution tip. It does not matter who settles the request. Whoever comes second earns nothing.

**A prover records its proofs in the vault through the proof forwarder**, a contract that passes the proof on to the rollup and records it in the same transaction. The node finds the forwarder of its vault. If that is not deployed or fails, a regular proof goes straight to the rollup and its tips can be lost, and no fast proof is sent.

## Choose when to spend

**If you act earlier, you win more tips and take more risk.** While you wait for a checkpoint, someone else may execute the request from the mempool. But the sooner you act, the more likely it is that you pay for an L1 call that L2 never pays back.

| Timing | What your node has seen | What can still go wrong |
|---|---|---|
| `mempool` | An L2 transaction in the mempool, whose simulation works on the last L2 block | The transaction can disappear, revert, or make another request. **Anyone can make you lose money** |
| `l2-block` | An L2 block with the request | The proposer may never publish the block. **Any proposer can make you lose money** |
| `l1-checkpoint`, the default | A checkpoint with that block, mined on L1 | An L1 reorg can remove it, or the epoch may not be proven in time |

An earlier timing never skips a proof. A request that needs one waits for it. In the mempool, requests that leave arguments to the relayer wait for an L2 block too.

### Set another timing for some apps

Use the **L2 address of the app that called the ledger**. This takes the risk of the mempool only for one app, and that of an unpublished block for another:

```sh
export RELAYER_EXECUTION_TIMING=l1-checkpoint
export RELAYER_EXECUTION_TIMING_BY_APP="${APP_A}:mempool,${APP_B}:l2-block"
```

- The list says when, and not if. With `RELAYER_ALLOWED_APPS`, an app that is not there is not executed, whatever its timing is.
- An app can also have a later timing than the rest.
- All the apps share one limit of what is in flight, so an app with an early timing can take the part of the others.
- The node does not start with an empty list, an app that is there twice, or an entry that is not an app and a timing.

A change needs a restart. It does not take back what was already signed.

## Control costs and losses

The node compares what a request pays with its costs in ETH, at the price of AZTEC that the rollup has.

- **An execution** has to pay for its transaction and for its part of a settlement, which counts as 200,000 gas. What is left has to be at least `RELAYER_MIN_PROFIT_WEI`.
- **A fast proof** has to pay for its L1 transaction, for the settlement of each tip and for the collection. What is left has to be at least `RELAYER_PARTIAL_PROOFS_MIN_PROFIT_WEI`. **That does not count the work of your prover**, so choose an amount that pays for it.

Both are 0 by default, which only covers the L1 costs. Raise them to earn something and to make up for these losses, which no estimate has:

- **Calls that revert.** The target can work in the simulation and fail in the block, or someone else can execute the request first. You pay for the gas if a block has your transaction. A private route makes this less likely, and does not prevent it.
- **Executions that nobody pays.** An L1 call can work although the L2 request never gets proven.

### How much ETH can be in flight?

`RELAYER_MAX_IN_FLIGHT_WEI` limits what all the relay publishers can have committed to executions at once. It is **0.2 ETH** by default. It does not count proofs, settlements and collections.

Suppose that an execution can cost up to 0.08 ETH. While it can be mined, 0.12 ETH are left for others. If it costs 0.03 ETH in the end, 0.17 ETH are left until its request is proven. Then the whole 0.2 ETH is available again, also if the call reverted.

**It is not a limit of what you can lose over time.** The same amount can be lost again and again. Keep in the publishers only what you need, and watch their balances.

An execution that can cost more than the whole limit is not sent. The relayer logs a warning with the amount, once for each request. If you see it often, gas is expensive or the limit is too low.

## Choose apps and screen addresses

| Question | Setting |
|---|---|
| Whose calls do I execute? | `RELAYER_ALLOWED_APPS`, with L2 addresses. All the apps if it is not set |
| Whose latency tips can start a fast proof? | `PROVER_LATENCY_TIPS_ALLOWED_APPS`, with L2 addresses. The same apps as above if it is not set |
| Which L1 addresses can take part in a call? | `RELAYER_SCREENING_LIST_FILE`, `RELAYER_SCREENING_URL`, or both |

This executes for two apps, only starts fast proofs for one of them, and refuses the addresses of a file with one L1 address per line:

```sh
export RELAYER_ALLOWED_APPS="${APP_A},${APP_B}"
export PROVER_LATENCY_TIPS_ALLOWED_APPS="${APP_B}"
export RELAYER_SCREENING_LIST_FILE=/etc/aztec/denied-l1-addresses.txt
```

The node reads the file when it starts, so a change needs a restart. If you take an app out of the list, the relayer still settles and collects what it is owed for it.

### Connect a screening service

`RELAYER_SCREENING_URL` is the full URL of a [Predicate](https://docs.predicate.io/api-reference/v2/endpoint/attestation) policy, or of a service with the same API. The node uses it as it is, and does not follow redirects.

```sh
export RELAYER_SCREENING_URL=https://api.predicate.io/v2/attestation
export RELAYER_SCREENING_API_KEY="${PREDICATE_API_KEY}"
export RELAYER_SCREENING_CHAIN="${PREDICATE_CHAIN}"
export RELAYER_SCREENING_VERIFICATION_HASH="${PREDICATE_VERIFICATION_HASH}"
```

The relayer sends one `POST` for each L1 address, with the key in the `x-api-key` header. It leaves out what you do not set:

```json
{
  "from": "0x4444444444444444444444444444444444444444",
  "chain": "<your chain>",
  "verification_hash": "<the verification hash of your policy>"
}
```

Only a 2xx status with `{"is_compliant": true}` clears an address. **If the service refuses it, fails or does not answer, the call is not sent.** The relayer uses each answer again for five minutes. It asks nothing when it starts, so check that the first calls get an answer.

With a list and a service, the list goes first, and the service learns nothing about a call that the list refuses.

### Which addresses are checked

With the default method, `simulateV1`, they are the target, the contracts that emit logs, and who sends or receives ETH and tokens. `trace` also finds the other addresses that are called. It needs `debug_traceCall` with JavaScript tracers and a lot of memory, so use an L1 node of your own for it, in `ETHEREUM_DEBUG_HOSTS`.

A settlement can also pay the relayer of someone else, for a request whose tip you won. So its payee is checked too, in every mode. If it is refused, your tip waits in the vault until someone else settles that request.

## Send executions to Ethereum

`RELAYER_EXECUTION_ROUTE` says who sees your executions before they are mined. Whoever sees a call can copy it and earn the payment.

| Route | Who gets the transaction |
|---|---|
| `protect`, the default | [Flashbots Protect](https://docs.flashbots.net/flashbots-protect/overview) on mainnet and Sepolia. On other chains, the endpoint that you set in `RELAYER_PRIVATE_RPC_URL` |
| `builders` | The L1 builders that you choose. On mainnet, if you choose none: Titan, BuilderNet, Quasar, Bombora and Eureka, all at the same time. **Experimental** |
| `public` | Everyone, through your L1 RPC. Not available on mainnet |

Settlements and collections always go through your L1 RPC, since nobody gains anything by copying them.

**With `protect`, a call that would revert is left out**, as Flashbots says in its documentation, and costs nothing. Ethereum does not enforce that. By default, the node uses the fast mode, which shares each transaction with all the builders that Flashbots has registered. To only share it with Flashbots:

```sh
export RELAYER_PRIVATE_RPC_FAST=false
```

Each transaction can be in any of the next three L1 blocks. If none has it, the node simulates the call again and signs another one with the same account and nonce, so at most one of them is mined. With `builders`, each one is only for the next block.

**With `builders`, a list of yours replaces all the default ones.** This sends each execution to a single builder:

```sh
export RELAYER_EXECUTION_ROUTE=builders
export L1_BUILDER_IDS=PRIMARY
export L1_BUILDER_PRIMARY_URL="${BUILDER_URL}"
export L1_BUILDER_PRIMARY_AUTH_KEY="${BUILDER_AUTH_KEY}"
export L1_BUILDER_PRIMARY_USES=exit
```

A builder that accepts a transaction may still not include it. The [README of the builders](../../ethereum/src/private_bundles/README.md#builders) has all their settings.

### Keep the same identity

Flashbots and the builders know you by a key that signs your requests. It holds no funds and is not a publisher. The node creates one for Flashbots, and one for each default builder, and keeps them in `DATA_DIRECTORY`. **Back them up** to keep your reputation when you move the node. The files are `relayer-private-rpc-key` and `relayer-builder-key-*`.

To use your own key with Flashbots:

```sh
export RELAYER_PRIVATE_RPC_AUTH_KEY="${PROTECT_AUTH_KEY}"
export RELAYER_PRIVATE_RPC_DELEGATE_REFUNDS=true
```

Flashbots and BuilderNet can pay refunds, and they go to your payee. Flashbots keeps one recipient for the gas refunds of each key. So with a key of your own, the node only asks for that change if you set `RELAYER_PRIVATE_RPC_DELEGATE_REFUNDS`. **Give each payee its own key.** The refunds are not in the earnings that the relayer reports.

## Settle and collect

The relayer waits for cheap gas to settle requests and collect tips. It starts to look for it when one of these is true:

- What you are owed is worth `RELAYER_SETTLEMENT_AMOUNT_WEI`, 0.1 ETH by default, with the gas of your executions.
- The oldest request is older than `RELAYER_SETTLEMENT_MAX_AGE_S`, a week by default.

Then it sends a transaction once both of these are true:

- The base fee is as low as in the cheapest 10% of the L1 blocks of the last day.
- Gas costs at most `RELAYER_SETTLEMENT_MAX_GAS_PRICE_GWEI`, 20 gwei by default, with the priority fee.

**What the vault owes you does not expire**, so nothing is lost while gas is expensive. To settle what is a day old:

```sh
export RELAYER_SETTLEMENT_MAX_AGE_S=86400
```

## Check that it works

Keep the admin API private, since it can spend the ETH of your accounts. The node logs its API key once, the first time that it starts. Put it in `ADMIN_API_KEY`:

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

`state` has to become `running`. Check the vault, the publishers and the payee in the answer. The health endpoint of the node does not include the relayer, so also watch the metric `aztec.relayer.state`.

| What you see | What to look at |
|---|---|
| The node does not start | The error names the setting to fix. Some settings of versions before the first release [do not exist any more](../README.md#settings-that-do-not-exist-any-more), and the error says what to set instead |
| `starting` or `retrying` for long | `lastError` in the status, the sync of the node, the signer, the disk, and if the L1 RPC has `eth_simulateV1` |
| `misconfigured` | The vault. It is of another rollup, or it is not a vault |
| Requests arrive and nothing is executed | `aztec.relayer.execution.rejected_count`, by its reason in `aztec.error_type`. Then the lists of apps and kinds, the timing, and the balances |
| A warning that an execution does not fit in `RELAYER_MAX_IN_FLIGHT_WEI` | The price of gas, and [the limit](#how-much-eth-can-be-in-flight) |
| `aztec.relayer.in_flight.available` stays near 0 | `aztec.relayer.in_flight.oldest_age`. If it goes on growing, the network is not proving, or a transaction is stuck |
| No fast proofs start | The proof forwarder of the vault, the publishers of the prover, the broker and its agents. By default, a tip only counts if its deadline is more than 31 minutes away |
| It earns little | `aztec.relayer.window.earned` and `aztec.relayer.window.fees`, while `aztec.relayer.window.complete` is 1. [Leave out the regular proofs](../README.md#what-it-earns-and-pays), and take away the cost of proving |
| Nothing is paid | `relayer_getPendingCollection` says what each amount waits for |

**After a restart**, keep the same accounts, vault and data directory. **Never delete a directory of the relayer to free an account**, since it then forgets what it signed or is owed. If the node says that it cannot read one, fix the disk or the permissions, or restore all of them from the same backup.

## Change the vault

An update of the node can bring another default relay vault. To not change vaults with an update, set `RELAYER_VAULT_ADDRESS` to the one that you use before you update.

### Before you change the vault

**If your node also proves, you can lose latency tips.** A proof is only recorded in the vault that the node works with when it sends the proof. After a change, the old vault does not know what the node proves, and pays you a tip only if someone settles a request of that epoch, or records the proof, before a later epoch is proven. After that, the tip is lost, and going back does not get it.

| What you have in the old vault | After the change |
|---|---|
| Executions, proven or not | Safe. They are paid whoever proves them |
| Tips of proofs that the node sent and the vault recorded | Safe. They wait there until you [collect them](#collect-from-an-old-vault) |
| **Tips of requests that the node has not proven yet** | **At risk** |

**The relayer does not show the tips at risk.** `relayer_getPendingCollection` only has a tip once the node is about to send its proof, with the reason `tip-undecided`. Nor can you settle them first: the vault pays nothing for a request before its proof, so `relayer_collectPending` leaves them out. What you can do is let the node prove them:

1. Keep the old vault, with `RELAYER_VAULT_ADDRESS`, before an update that brings another default. Set `RELAYER_MODE` to `collect` and restart, so that the relayer starts nothing new. The prover goes on, and records its proofs there.
2. Wait until the epochs with the requests that you care about are proven, and `aztec.relayer.proof_recording_count` has grown with `forwarded` for each proof. Those tips are now safe.
3. Change the vault, and set `RELAYER_MODE` to what it was. To also have everything collected before that, wait until `aztec.relayer.settlement.is_done` has been 1 for an hour.

**While apps go on using the old vault, no moment is without risk**: there can always be requests in the epoch that is not proven yet. Nothing in the node saves those tips. After the change you can only record each proof in the old vault by hand, with a call to its `recordProvenCheckpoint()` from any account, before a later epoch is proven, which can be minutes later. If they are worth more than what you would get from the new vault, stay with the old one.

### Collect from an old vault

After a change, your relayer works with the new vault. What the old vault owes you stays there, and does not expire, but nobody collects it for you until you go back for it.

You need this if the relayer logs, when it starts, `The relay vault at <old address> may still owe something to this relayer`.

1. **Keep `DATA_DIRECTORY` as it is.** Only its `relayer-requests` directory knows what the old vault owes you. Updates and the work with the new vault do not delete it. If you lost it, restore it from a backup before you go on, together with the other stores of the relayer.
2. Set the address in the warning, and the mode that starts nothing new. Leave the rest as it is, with the same accounts, payee and `RELAYER_PROVER_IDS`:

   ```sh
   export RELAYER_VAULT_ADDRESS="${OLD_VAULT}"
   export RELAYER_MODE=collect
   ```

   If you set `PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS`, change it to the one of the old vault too.
3. Restart the node, and check in the log or in `relayer_getStatus` that the vault is the old one.
4. Wait. The relayer settles and collects when gas is cheap. To do it now, call `relayer_collectPending` in the admin API, and call it again once what was `waiting` in `relayer_getPendingCollection` can be collected. It also gets what is worth less than its gas, at a loss.
5. **It is finished when `aztec.relayer.settlement.is_done` has been 1 for an hour.** `relayer_getPendingCollection` then has `completion: "done"`. `unknown` is not `done`.
6. Remove `RELAYER_VAULT_ADDRESS`, or set the new address, and set `RELAYER_MODE` to what it was. Restart. The warning about the old vault has to be gone. If it is not, something is left there.

**What you miss meanwhile.** A node works with one vault at a time:

- It executes nothing in the new vault, and settles or collects nothing there. Its records of the new vault stay on disk, and it goes on with them when you go back. Many of the requests that arrived meanwhile will have expired, or the node will no longer have their transactions.
- The proofs of its prover are only recorded in the old vault. So you can lose the latency tips of the requests of the new vault that you prove meanwhile.
- The metrics of what you earned and paid (`aztec.relayer.window.*`) are those of the old vault. They leave out what the node sent for the new one, except the proofs that it had to send anyway.
- The default name of the relayer in the metrics depends on the vault. Set `RELAYER_ID` to keep it.

## Shut down and collect

For a restart, stop the node as usual and keep its data. To stop for good:

**1. Take no new work.** Set `RELAYER_MODE=collect` and restart. Leave the other settings, the data directory and the accounts as they are, with enough ETH to settle. If you also stop proving, let the prover finish the proofs that it has to send.

**2. See what you are owed.**

```sh
admin_rpc relayer_getPendingCollection
```

| Field | What it says |
|---|---|
| `completion` | `done` if nothing is left, `pending`, or `unknown` |
| `collectible` | What you can get now. Compare `value` with `gasCost`, both in wei. `amount` is in the base units of AZTEC |
| `waiting` | What cannot be collected yet, and why |
| `isComplete`, `problems` | Whether the answer has everything. An amount that is missing is not known, which is not 0 |
| `run` | The last collection that you asked for |

**3. Collect it now, if you do not want to wait for cheap gas.** This settles and collects all that it can, **even if the gas costs more than what you get**:

```sh
admin_rpc relayer_collectPending
```

It goes on in the background. Look at `run` with `relayer_getPendingCollection`. If it ends as `incomplete`, `blockers` says why. After `interrupted`, or once what was `waiting` can be collected, call it again.

**4. Wait until it is done.** Keep the node on until `completion` is `done` and `aztec.relayer.settlement.is_done` has been 1 for an hour. Then set `RELAYER_MODE=off`, or stop the node. The relayer only knows about the requests in its data directory, so a new directory says `done` too soon.

## Configuration reference

This is every setting of the relayer, and those of the rest of the node that matter to it. The default applies if you do not set one. Amounts are in whole wei, unless the setting says ETH or gwei. Keep secrets in a keystore or in the secret manager of your deployment. The [README of the relayer](../README.md#settings) has the CLI flags.

### Service, accounts and storage

| Setting | Default | When to set it |
|---|---|---|
| `RELAYER_MODE` | `off` | `execute`, `prove`, `both` or `collect` |
| `RELAYER_VAULT_ADDRESS` | The one of your release for the rollup, if it has one | To choose the vault, or to collect from an old one. Also on a prover without a relayer, to record its proofs. Empty or zero is an error with a relayer |
| `DATA_DIRECTORY` | None. Required | Where the node keeps its journals, keys and requests. It has to last |
| `KEY_STORE_DIRECTORY` | None | To read the accounts of the node from files, and not from the variables of the publishers |
| `RELAYER_PAYEE_ADDRESS` | With `prove` and `collect`, the ID of the prover of the node. Otherwise required | Who gets what executions earn. Not the vault, nor zero |
| `RELAYER_PUBLISHER_PRIVATE_KEYS` | None | The keys of the relay accounts. Use these, addresses with a remote signer, or a keystore |
| `RELAYER_PUBLISHER_ADDRESSES` | None | The relay accounts, if a remote signer has their keys |
| `WEB3_SIGNER_URL` | None | The remote signer of the accounts that are set by address |
| `RELAYER_ID` | Made up from the rollup, the vault, the payee and the provers | To keep the same name in the metrics. Up to 64 letters, digits, dots, hyphens and underscores. Starts with a letter or a digit |
| `RELAYER_ACCOUNTING_ENABLED` | `true` | `false` in all but one of the nodes with the same payee or prover ID, so that earnings are not counted twice |

### Which requests to execute, and when

| Setting | Default | When to set it |
|---|---|---|
| `RELAYER_EXECUTION_TIMING` | `l1-checkpoint` | `l2-block` or `mempool`, to execute earlier for the apps without a timing of their own |
| `RELAYER_EXECUTION_TIMING_BY_APP` | None | Pairs of `<L2 address>:<timing>`, separated by commas. Allows no app by itself |
| `RELAYER_ALLOWED_APPS` | All the apps | L2 addresses, separated by commas. Also for the tips, if those have no list. An empty list is an error |
| `RELAYER_EXECUTION_AUTHORITY_IDS` | `0` | The executors of the vault to use, by their IDs. Look at an executor before you add it |
| `RELAYER_MIN_PROFIT_WEI` | `0` | The least that an execution has to earn after its gas and its settlement |
| `RELAYER_MAX_IN_FLIGHT_WEI` | `200000000000000000` | The most that all executions can have committed at once. Above 0 |
| `RELAYER_MONITORING_WINDOW_S` | `86400` | How long to try a request, from the L2 block that its transaction was built on. Up to 604800 |
| `RPC_SIMULATE_PUBLIC_MAX_GAS_LIMIT` | `10000000000` | The most gas to simulate for an L2 transaction of the mempool |

### Where arguments come from

| Setting | Default | When to set it |
|---|---|---|
| `RELAYER_VANILLA_ENABLED` | `true` | `false` to leave out the requests that bring all their arguments |
| `RELAYER_L1_RESOLVERS_ENABLED` | `true` | `false` to leave out those that get arguments from an L1 contract |
| `RELAYER_CCIP_READ_ENABLED` | `true` | `false` to send nothing to the gateways that those contracts name |
| `RELAYER_APP_SERVERS_ENABLED` | `true` | `false` to send nothing to the servers of apps. Does not change the gateways nor Oxide |
| `RELAYER_OXIDE_ENABLED` | `true` | `false` to finalize no withdrawals from Oxide |
| `RELAYER_ALLOWED_OXIDE_PORTALS` | All the portals | L1 addresses of portals, separated by commas. An empty list is an error |
| `RELAYER_ALLOWED_HTTP_HOSTS` | All the public hosts | Exact DNS names for servers of apps, gateways and Oxide. No wildcards, ports, paths or IP addresses |
| `RELAYER_OXIDE_ATTESTATION_TIMEOUT_MS` | `15000` | The time to get the keys of an enclave. Up to 30000 |
| `RELAYER_OXIDE_FINALIZATION_TIMEOUT_MS` | `90000` | The time for an enclave to sign a withdrawal. Up to 180000 |

### Top-ups

| Setting | Default | When to set it |
|---|---|---|
| `fundingAccount` in a keystore | None | The L1 account that pays for top-ups |
| `PUBLISHER_FUNDING_THRESHOLD` | None | An account with less than this gets a top-up, in ETH |
| `PUBLISHER_FUNDING_AMOUNT` | None | What each top-up sends, in ETH |
| `PUBLISHER_LOW_BALANCE_WARNING_MULTIPLIER` | `4` | Warns if a publisher of a prover or a sequencer cannot pay for this many typical transactions. Sends nothing |

### Proofs

| Setting | Default | When to set it |
|---|---|---|
| `PROVER_ID` | The address of the first publisher | Who gets the latency tips. Required to use several publishers from the environment |
| `PROVER_PUBLISHER_PRIVATE_KEYS` | None | The keys of the publishers of the prover. Two or more for fast proofs |
| `PROVER_PUBLISHER_ADDRESSES` | None | Those publishers, if a remote signer has their keys |
| `PROVER_BROKER_HOST` | None. The node runs its own broker | The URL of a broker that runs apart |
| `PROVER_AGENT_COUNT` | `1` | Agents in the node. `0` if all of them run apart |
| `RELAYER_PARTIAL_PROOFS_MIN_PROFIT_WEI` | `0` | The least that a fast proof has to earn after its L1 costs. Count the work of your prover here |
| `RELAYER_PARTIAL_PROOFS_PROVING_TIME_S` | `1800` | What a fast proof takes on your hardware. The relayer adds a minute for it to land |
| `PROVER_LATENCY_TIPS_ALLOWED_APPS` | The apps in `RELAYER_ALLOWED_APPS`, or all | The apps whose tips can start a fast proof |
| `PROVER_NODE_MAX_PENDING_JOBS` | `10` | Proofs of the prover at once. Two or more for fast proofs, or `0` for no limit |
| `PROVER_NODE_DISABLE_PROOF_PUBLISH` | `false` | Leave it at `false` to earn tips |
| `PROVER_NODE_DISABLE_FULL_EPOCH_PROVING` | `false` | `true` only if you do not have to prove whole epochs |
| `PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS` | The one of the vault | Another proof forwarder for the same vault |
| `PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS` | None | Sends proofs to another contract, which does not record them. An error with `prove` and `both` |

### Routes

| Setting | Default | When to set it |
|---|---|---|
| `RELAYER_EXECUTION_ROUTE` | `protect` | `builders`, or `public` on a chain that is not mainnet |
| `RELAYER_PRIVATE_RPC_URL` | Flashbots on mainnet and Sepolia. Required on other chains | Another endpoint with `eth_sendPrivateTransaction`, for the route `protect` |
| `RELAYER_PRIVATE_RPC_FAST` | `true` | `false` to only share executions with Flashbots |
| `RELAYER_PRIVATE_RPC_MAX_BLOCKS` | `3` | L1 blocks in which each execution can be. From 1 to 25 |
| `RELAYER_PRIVATE_RPC_AUTH_KEY` | One that the node creates in `DATA_DIRECTORY` | To use an identity of your own |
| `RELAYER_PRIVATE_RPC_DELEGATE_REFUNDS` | Only with a key that the node created | `true` to also send the gas refunds of your own key to the payee. `false` to never ask |
| `PROVER_NODE_PROOF_ROUTE` | `ordinary` | `protect` or `builders`, to offer the proofs without exits there first |
| `PROVER_NODE_PRIVATE_RPC_URL` | None. Required for `protect` | The private endpoint for those proofs |
| `PROVER_NODE_PRIVATE_RPC_FAST` | `false` | `true` to share those proofs with more builders |
| `PROVER_NODE_DISCRETIONARY_FALLBACK` | `hold` | `ordinary` to send a fast proof through the L1 RPC after a private miss, if it still pays |

### Builders and bundles

| Setting | Default | When to set it |
|---|---|---|
| `RELAYER_PROOF_BUNDLES_ENABLED` | `false` | `true` to offer builders each proof with the executions that wait for it. Experimental |
| `RELAYER_BUNDLE_SIMULATION_MAX_GAS` | `50000000` | The limit of your L1 RPC for a simulation, if it is lower |
| `RELAYER_PROOF_BUNDLES_MIN_WINDOW_SHARE` | `0.25` | The part of the time to send a regular proof that has to be left to offer it privately. From 0 to 1 |
| `PROVER_NODE_MAX_EXIT_PLANNING_MS` | `4000` | How long a fast proof waits for executions. From 0 to 4000 |
| `PROVER_NODE_DISPATCH_LEAD_MS` | `2000` | How long before the next L1 block it stops waiting. Above 0, and less than an L1 slot |
| `PROVER_NODE_SAME_BLOCK_PUBLISH` | `off` | `on` to offer a fast proof with the proposal of its last checkpoint. Experimental |
| `PROVER_NODE_EARLY_BLOCK_PROVING` | `false` | `true` to prove blocks before their checkpoint is on L1. Needed for the setting above |
| `L1_BUILDER_IDS` | On mainnet, the five default builders | Your own list of builders, which replaces them all. Capital letters, digits and underscores |
| `L1_BUILDER_<ID>_URL` | None. Required | Its endpoint, with `eth_sendBundle`. `https` on mainnet |
| `L1_BUILDER_<ID>_AUTH_KEY` | None. Required | The key that signs the requests to it. No account of the node has it |
| `L1_BUILDER_<ID>_USES` | None. Required | What it can get: `exit`, `proof`, `joint` and `proposal`, separated by commas |
| `L1_BUILDER_<ID>_DROPPING_TX_HASHES` | `false` | `true` if it can leave out an execution that fails. Needed for `joint` and `proposal` |
| `L1_BUILDER_<ID>_BLOBS` | `false` | `true` if it takes blob transactions. Needed for `proposal` |

### Screening

| Setting | Default | When to set it |
|---|---|---|
| `RELAYER_SCREENING_LIST_FILE` | None | A file with the L1 addresses to refuse, one per line. Read when the node starts |
| `RELAYER_SCREENING_URL` | None | The full URL of a service that has to clear each address |
| `RELAYER_SCREENING_API_KEY` | None | Its key, in the `x-api-key` header |
| `RELAYER_SCREENING_CHAIN` | None | The `chain` in the requests to it |
| `RELAYER_SCREENING_VERIFICATION_HASH` | None | The `verification_hash` in the requests to it |
| `RELAYER_SCREENING_METHOD` | `simulateV1` | `trace` to also find addresses that leave no log |
| `RELAYER_SCREENING_MAX_ADDRESSES` | `64` | The most addresses that a call can have. From 1 to 256 |
| `RELAYER_SCREENING_TRACE_MAX_GAS` | None | Only for `trace` with an RPC without JavaScript tracers. Limits the gas of a call, and not the memory of its trace |

### Settle and collect

| Setting | Default | When to set it |
|---|---|---|
| `RELAYER_PROVER_IDS` | The prover of the node, if it has one | The provers to collect for. It replaces the default, so include your own |
| `RELAYER_SETTLEMENT_MAX_AGE_S` | `604800` | The age from which the relayer looks for cheap gas, however small the amount |
| `RELAYER_SETTLEMENT_AMOUNT_WEI` | `100000000000000000` | The amount from which it does, however new. Counts the gas of executions |
| `RELAYER_SETTLEMENT_MAX_GAS_PRICE_GWEI` | `20` | The most to pay per gas for it, with the priority fee |

### Shared settings of the node

| Setting | Default | When to set it |
|---|---|---|
| `L1_CHAIN_ID` | `31337` | The chain of your L1 RPC. `1` for mainnet. The option `--network` sets it |
| `ETHEREUM_HOSTS` | None. Required | Your L1 RPCs. They need `eth_simulateV1` with overrides of the time and the base fee, and `eth_feeHistory` for 1,024 blocks at a time, up to 7,168 blocks back |
| `ETHEREUM_DEBUG_HOSTS` | The same as `ETHEREUM_HOSTS` | An L1 RPC of your own for `trace` |
| `ETHEREUM_SLOT_DURATION` | `12` | Seconds of an L1 slot |
| `AZTEC_ADMIN_PORT` | `8880` | The port of the admin API. Keep it private |
| `AZTEC_ADMIN_API_KEY_HASH` | That of a key that the node creates and logs once | The SHA-256 hash, in hex, of an admin key of your own |
| `L1_GAS_PRICE_MAX` | `2000` | The most that any transaction of the node pays per gas, in gwei. Also limits a collection that you ask for |
| `L1_GAS_LIMIT_BUFFER_PERCENTAGE` | `20` | What to add to the gas that a transaction is estimated to take |
| `L1_BLOB_FEE_PER_GAS_MAX` | `3000` | The most to pay per blob gas, in gwei. The relayer sends no blobs |
| `L1_PRIORITY_FEE_BUMP_PERCENTAGE` | `20` | What to add to the priority fee of the first attempt |
| `L1_PRIORITY_FEE_RETRY_BUMP_PERCENTAGE` | `50` | What to add for each replacement |
| `L1_MINIMUM_PRIORITY_FEE_PER_GAS_GWEI` | `0` | The least priority fee, in gwei |
| `L1_MINIMUM_PRIORITY_FEE_PER_GAS_FOR_CAP_GWEI` | `0.001` | The least priority fee that the limit against wrong estimates starts from, in gwei |
| `L1_TX_MONITOR_MAX_ATTEMPTS` | `3` | The most replacements of a public transaction to speed it up |
| `L1_TX_MONITOR_CHECK_INTERVAL_MS` | `1000` | How often to look for its receipt |
| `L1_TX_MONITOR_STALL_TIME_MS` | `12000` | How long to wait before a replacement |
| `L1_TX_MONITOR_TX_TIMEOUT_MS` | `120000` | How long to wait for it to be mined. With `0`, the relayer uses the default |
| `L1_TX_MONITOR_CANCEL_TX_ON_TIMEOUT` | `true` | Whether to cancel it after that. The relayer never does |
| `L1_TX_MONITOR_TX_CANCELLATION_TIMEOUT_MS` | `288000` | How long to wait for a cancellation, in the roles that do |
| `L1_TX_MONITOR_TX_UNSEEN_CONSIDERED_DROPPED_MS` | `72000` | How long the mempool can lack a transaction before it counts as dropped |
