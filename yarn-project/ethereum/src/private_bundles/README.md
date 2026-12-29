# Private bundles

**Experimental, and never tried with a real builder.** The tests use a fake builder that follows the public documentation. There are three kinds of bundles:

- **With a proof and exits**, in a node with a prover and a relayer that executes requests, if it has a builder for them. The [prover node](../../../prover-node/README.md#private-attempts) sends them, and the [relayer](../../../relayer/README.md#exits-in-the-block-of-the-proof) prepares the exits. `RELAYER_PROOF_BUNDLES_ENABLED=false` turns them off.
- **With only a proof**, if `PROVER_NODE_PROOF_ROUTE` or `PROVER_NODE_FAST_PROOF_ROUTE` is `builders`. The first one needs no relayer.
- **With only an exit**, if `RELAYER_EXECUTION_ROUTE` is `builders` in a relayer that executes requests. They need no prover.

A bundle has the L1 transaction with the proof of an epoch and the exits that need it, if there are any, in that order. It asks one or more builders to put all of them in the same block, so that the exits do not wait for the next one. This module writes a bundle down, offers it once, and follows its transactions until L1 decides. It does not choose, price or sign transactions, take nonces, or decide what to do after a miss.

| Part | What it does |
|---|---|
| `L1BundleJournal` | Keeps each bundle that may have been sent, and follows its transactions |
| `RecordedOffer` | Has the signed transactions of what a journal has, and gives them once. `toExitOffer` makes one of an exit alone, from the `L1AttemptJournal` of its account |
| `PrivateTransport` | Takes a recorded offer to private endpoints, for one block. The endpoint with the API of Flashbots Protect can also include an exit alone in the blocks before its target |
| `BuildersTransport` | Offers the same bundle to several builders at the same time, with `eth_sendBundle` as [BuilderNet documents it](https://buildernet.org/docs/api) |
| `ProtectTransport` | Sends one proof or one exit with `eth_sendPrivateTransaction` as [Flashbots Protect documents it](https://docs.flashbots.net/flashbots-auction/advanced/rpc-endpoint) |
| `delegateGasRefunds` | Asks the relay of Flashbots to pay the gas refunds of the key that signs the requests to another address. Only the relayer uses it, for [the key of the node](../../../relayer/README.md#identity-and-refunds) |
| `getL1BuildersFromEnv`, `createPrivateBundleTransport` | Read the settings of the builders, check them, and return their transport |

A bundle can also have the blob transaction with the checkpoint proposal that its proof needs. Only a prover with `PROVER_NODE_SAME_BLOCK_PUBLISH` makes such bundles, with or without exits. Someone else signed that transaction, so the node has no account, nonce or money in it, and the journal only keeps its hash, sender, nonce and blob hashes. It goes first, with its blobs, and a builder can leave it out if the block already has it.

## Rules

- **An exit never goes to a public RPC**, whatever the endpoints answer. The transports only know the private endpoints, do not follow redirects, and do not retry. The proof can go to a public RPC.
- **The proof is required, and an exit can only be left out.** So is the check of a [proof that needs its exits](#proofs-that-need-their-exits). The exits go in `droppingTxHashes`: the builder may leave them out but not let them revert, so the account of one that fails pays nothing ([what builders promise](#what-builders-promise)). An exit alone is required too. No transaction goes in `revertingTxHashes`, where one that fails would be mined and paid for.
- **A bundle always has a target block.** Builders can take one without it, or with 0, as valid for any block, so the transports do not send it.
- **Only what a journal has can be sent, and once.** The journal has the target block, its parent and the IDs of all the endpoints before the first request. After a restart nothing is sent again, even if the settings have other endpoints. The one exception is below the transports: if an endpoint answers with HTTP 421, the HTTP client can repeat the same request to the same endpoint.
- **All the endpoints get the same bytes**: the same transactions, target block and `droppingTxHashes`. One that cannot have the bundle does not get another one.
- **Nothing is signed that no endpoint can have.** `getEndpointsFor` says before that which ones can, by their uses, what they support, and the size.

## Proofs that need their exits

A proof can also depend on its exits, if nothing else pays for it. Then a transaction with the role `check` goes last, from the account of the proof and with its next nonce, and it fails unless enough of the exits paid. Such a bundle only goes to the builders with the use `guarded`, whatever their other uses are.

**L1 does not take the proof back if the check fails or is missing.** The builder has to include the bundle only if the proof and the check work, and that is the trust that `guarded` stands for. No default builder has it. The journal keeps the proof, the exits and the check together, so that the prover can find out if L1 had only a part of them. Then it [offers no other one](../../../relayer/README.md#exits-that-pay-for-a-proof).

## Sending a bundle

1. Call `getEndpointsFor`. If it returns none, send the proof the ordinary way.
2. Sign the exits and the proof, and write each in the journal of its own account with the ID of the bundle.
3. Call `L1BundleJournal.record` with those endpoints. It checks that the journals of the accounts have the transactions, and writes the whole bundle at once.
4. Call `submit` with the offer that `record` returned.
5. Call `reconcile` with each L1 head, and look at the state of each transaction.

`submit` does not throw. It resolves once an endpoint accepts the bundle, or once all of them are done. That takes at most 3 seconds, and does not end with the target block. Any time left before that block is enough to send the bundle, and a request that has started goes on, since a builder can take it until the last moment. Once the time of the block has come, or the sender stops, nothing is sent, also if that happens while the requests are signed. The result also has what each endpoint did, which is only for the logs.

| Outcome | Meaning |
|---|---|
| `accepted` | An endpoint said that it got the bundle. **It does not say that the bundle is valid or will be mined** |
| `refused` | Every endpoint surely did not take it, such as one without the method, or nothing was sent |
| `unknown` | Anything else: from some endpoint there was no answer in time, a fault, or an answer that makes no sense. The bundle may be on its way |

None of them says what happens on L1. Only `reconcile` does.

### Why there is another journal

The journal of each account knows its own transactions, but not which others went with them, and the proof and the exits have different journals. A crash between those writes would leave half of a bundle. `L1BundleJournal` has the whole bundle in one write, after the others and before the send:

- If it has the bundle, the other journals have its transactions too, and it may have been sent.
- If only the journal of an account has the ID of a bundle, that bundle was never sent.

It does not store the signed transactions, so a bundle cannot be sent after a restart. It is only followed.

## What can go wrong

**A signed transaction can be mined until the nonce of its account is used.** The target block is a request to the builders, and L1 does not enforce it. A builder that keeps the bundle, or leaks it, can have any of its transactions mined later, alone, or in another order. The exposure has no time limit: it ends when another transaction with the same nonce is in a final block. So:

- The profit of each transaction has to hold at the highest fee that it is signed for. This includes a proof that nobody wants any more.
- A new transaction for the same proof or exit has to use the same account and nonce. Then only one of them can be mined.
- To end the exposure of a transaction that is no longer wanted, use its nonce for something else.

| Case | What happens |
|---|---|
| The bundle misses its block | Nothing is paid. Both transactions can still be mined |
| The bundle is mined later | The journals find it. The same accounts cannot do the same work again |
| Only the proof is mined | The exit is still pending, and its account can sign it again with the same nonce |
| The exit is mined before the proof | It fails, and its account pays for the gas once. The proof is not affected |
| A new transaction with the same nonce was mined first | The old one cannot be mined, unless a reorg takes the new one out. The journal says `replaced` |
| A reorg removes the block | The transactions are pending again |
| The node stops before `record` ends | The bundle was not sent, even if the journal has it. The account of the exit is free after the target block |
| The node stops after `record` | The bundle may have been sent. The journal follows it from the next start |

The journal keeps the whole bundle until the nonce of each of its transactions is used in a final block. `forget` rejects a bundle before that. An RPC can lack the receipt of a transaction for a while, which looks the same as another transaction with its nonce. So `replaced` is only irreversible once the block where the journal first saw it is final, and changes to `mined` if the receipt shows up.

There can be many bundles with the same accounts and nonces, one for each block that a proof missed. For each block, `reconcile` reads the nonce of an account once for each nonce in the bundles, however many have it. It only reads receipts of a nonce that was used, and none once it knows which transaction used it. If it was none of them, it looks for all the receipts once, and then for those of the last 20 transactions and of 20 older ones, in turns.

## Builders

The operator lists the builders that the node can use, and what each can get. The prover and the relayer share the list, which sends nothing by itself.

| Environment variable | Value |
|---|---|
| `L1_BUILDER_IDS` | Without it, only the [default builders](#default-builders) can get something. Comma-separated IDs that you choose for the builders, such as `BUILDERNET`. In capital letters, digits and underscores. They are the only thing about a builder in the logs |
| `L1_BUILDER_<ID>_URL` | Required. URL of its endpoint, which has to support `eth_sendBundle` as BuilderNet documents it. Can hold credentials |
| `L1_BUILDER_<ID>_AUTH_KEY` | A private key that no account of the node has. It only signs the requests to the builder, and needs no ETH. If it is not set, the node creates one and [keeps it](#keys) |
| `L1_BUILDER_<ID>_USES` | Required. What the builder can get, separated by commas: `joint` for proofs with exits, `proof` for a proof alone, `exit` for an exit alone, `proposal` for the checkpoint proposal that a proof needs, `guarded` for [proofs that need their exits](#proofs-that-need-their-exits). `exit` is for the [route of the executions](../../../relayer/README.md#routes). `proposal` only has an effect with `PROVER_NODE_SAME_BLOCK_PUBLISH` |
| `L1_BUILDER_<ID>_DROPPING_TX_HASHES` | Whether the builder supports `droppingTxHashes`, to leave out an exit that fails. `false` by default. `joint`, `proposal` and `guarded` need it. The relay of Flashbots does not support it |
| `L1_BUILDER_<ID>_BLOBS` | Whether the builder takes blob transactions with their blobs. `false` by default. `proposal` needs it |

The node does not start if:

- An ID is repeated or not valid, a required variable is missing, or a variable that starts with `L1_BUILDER` is not of any builder in the list.
- A URL is not HTTP, or has a user or a password, or two builders are on the same server.
- A builder can get something that needs `droppingTxHashes` or blobs, and its settings do not say that it supports them. The relay of Flashbots cannot say that it supports `droppingTxHashes`, since its documentation does not have it, and one exit that fails would make the whole bundle fail.

These need other settings of the node, so they are only checked if something uses the builders:

- On mainnet, a URL has to use `https`. It cannot be on the same server as one of the `ETHEREUM_HOSTS` or `ETHEREUM_DEBUG_HOSTS`.
- The key that signs the requests cannot be the one of an account that sends transactions.

### Default builders

On Ethereum mainnet, if `L1_BUILDER_IDS` is not set, the proofs with exits and the executions of `RELAYER_EXECUTION_ROUTE=builders` go to all the builders that `default_builders.ts` has:

| ID | Endpoint | Documentation | Signed requests |
|---|---|---|---|
| `TITAN` | `https://rpc.titanbuilder.xyz` | [`eth_sendBundle`](https://docs.titanbuilder.xyz/api/eth_sendbundle) | Its documentation of the method does not mention them |
| `BUILDERNET` | `https://rpc.buildernet.org` | [`eth_sendBundle`](https://buildernet.org/docs/api), [requests](https://buildernet.org/docs/send-orderflow) | Required |
| `QUASAR` | `https://rpc.quasar.win` | [`eth_sendBundle`](https://docs.quasar.win/api/eth_sendbundle), [requests](https://docs.quasar.win/authentication) | Optional. They get priority if the key stays the same and its bundles are included |
| `BOMBORA` | `https://rpc.bombora.build` | [`eth_sendBundle`](https://bombora.build/docs/eth-sendBundle), [requests](https://bombora.build/docs/authentication) | Optional |
| `EUREKA` | `https://rpc.eurekabuilder.xyz` | [`eth_sendBundle`](https://docs.eurekalabs.xyz/order-flow/api/eth_sendbundle), [requests](https://docs.eurekalabs.xyz) | Optional |

The documentation of each one said in December 2026 that a transaction in `droppingTxHashes` can be left out but not revert, and asked for no account or permission to use the endpoint. **Nobody has checked with this node that they do it.** A builder without both in its documentation cannot be in the list.

- **They only get proofs with exits, and exits alone.** The first need nothing but a node that proves and executes requests, so **all of them get those by default on mainnet**. Nobody has confirmed that they want a proof alone, so they never get one, nor a proposal. The route `builders` for proofs needs a list.
- **A list of the operator replaces all of them**, also a list of one builder. An empty `L1_BUILDER_IDS` is a list without builders: there are no bundles, and the node does not start if a setting asks for them.
- **No other chain has defaults.** If they get something, the node also asks its L1 RPC for the chain ID, and does not start if that is not the one in `L1_CHAIN_ID`.
- **Separate keys do not hide the node.** All the builders see the same signed transactions, with the same accounts. The keys only avoid one more name that is the same for all.

To use only some, list each one with all its settings. **Nothing is filled in from the defaults**, so a known ID without its URL is an error too:

```bash
L1_BUILDER_IDS=BUILDERNET
L1_BUILDER_BUILDERNET_URL=https://rpc.buildernet.org
L1_BUILDER_BUILDERNET_USES=joint
L1_BUILDER_BUILDERNET_DROPPING_TX_HASHES=true
```

**All of them see each bundle before it is on L1, whether or not they build the block.** That is the proof with its calldata, if there is one, and each exit with its call, its payee and the account that sends it, all signed. BuilderNet also gives it to all its nodes, in every region. Nothing but trust keeps a builder from showing them to others, from copying the exit to be paid for it, or from keeping them to mine them later. More builders reach more blocks, and are more to trust. List only some in `L1_BUILDER_IDS` to trust fewer.

### Keys

Each builder knows the node by the key that signs the requests to it. **Each one has a key of its own**, whether it is a default or in the list. If it has no `L1_BUILDER_<ID>_AUTH_KEY`, the node creates the key the first time that the builder can get something, in `relayer-builder-key-<id>` of `DATA_DIRECTORY`, with the ID in lowercase. If a key is lost or stolen, that only matters for one builder. If a file cannot be read or saved, the node logs an error and signs with a temporary key until it restarts.

**The refunds of BuilderNet go to the [payee of the relayer](#refunds), not to the address of the key.** Keep the keys anyway, since the builders know the node by them. In a prover without a relayer, `relayer-builder-key-buildernet` does receive those refunds, so back it up.

Set the key by hand if `DATA_DIRECTORY` does not last, since each start would then create other keys. Use a key that no account of the node has. There are two ways:

- Write it in the file, with `0x` and 64 hexadecimal digits, before the node starts. The node never replaces the file.
- Set `L1_BUILDER_<ID>_AUTH_KEY` for a builder in the list.

### What builders promise

BuilderNet documents that a transaction in `droppingTxHashes` can be removed but not revert. **It does not say what happens if the transaction would revert**: the builder could leave out only that one, or the whole bundle. In the code of [rbuilder](https://github.com/flashbots/rbuilder), as of December 2026, it leaves out only that one. That is not a promise and can change. Both are safe: no exit reverts on L1, and a proof that misses its block can be sent the ordinary way.

An endpoint that ignores `droppingTxHashes` cannot be told apart from its answer. The `RELAYER_PRIVATE_RPC_URL` of the relayer takes single transactions, and may not take bundles.

### Refunds

BuilderNet [gives back](https://buildernet.org/docs/refunds) a part of what a bundle adds to its block, to the address in the [`refundIdentity`](https://buildernet.org/docs/api) of the bundle, or to the one of the key that signed the request if there is none. **In a node with a relayer, each bundle names the payee of the relayer**, also those with only a proof or a proposal. A prover without a relayer has no payee, so its refunds go to the address of the key: back it up, also the one that the node creates, or set one of yours.

- **Only the builders on `buildernet.org` get that field**, whatever their ID is. No other builder in [the defaults](#default-builders) documents it, and one that does not know it could refuse the bundle. If you reach BuilderNet through another host, such as a proxy, its refunds go to the address of the key.
- If the payee [delegated its refunds](https://buildernet.org/docs/refunds-api) with `buildernet_setFeeRefundRecipient`, they go to whoever it named.
- BuilderNet says that it [pays every week](https://buildernet.org/docs/faq-orderflow), once it owes the address 0.001 ETH or more, and that it gives nothing back for a transaction that was in the public mempool. Its [API](https://buildernet.org/docs/refunds-api) tells how much it owes to an address.
- The bundles do not ask for a part of the priority fee with `refundPercent`, which other builders have too.

The metric `aztec.l1_builder.offer_count` counts the bundles sent to each builder, by its ID in `aztec.l1.builder_id` and by its answer in `aztec.status`: `accepted`, `refused`, or `unknown` if there was none in time or it was not clear. If the answer was an error, `aztec.reason` is `replacement-fee`, if the fees were too low to replace another transaction with the same nonce, `nonce` or `other`. It also counts the answers of `PROVER_NODE_PRIVATE_RPC_URL`, as `private-rpc`. A builder that accepts a bundle can still not include it.

Errors and logs never have the signed transactions, the URL or the signature of a request. For that reason they only have the ID of the endpoint, the code and the HTTP status of its error, and that reason, but not its message.
