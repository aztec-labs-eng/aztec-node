# Private bundles

**Experimental, off by default, and never tried with a real builder.** The tests use a fake builder that follows the public documentation. `RELAYER_PROOF_BUNDLES_ENABLED` turns it on: the [prover node](../../../prover-node/README.md#private-attempts) sends the bundles, and the [relayer](../../../relayer/README.md#exits-in-the-block-of-the-proof) prepares the exits and has the settings.

A bundle has the L1 transaction with the proof of an epoch and the exits that need it, in that order. It asks a builder to put all of them in the same block, so that the exits do not wait for the next one. This module writes a bundle down, offers it once, and follows its transactions until L1 decides. It does not choose, price or sign transactions, take nonces, or decide what to do after a miss.

| Part | What it does |
|---|---|
| `L1BundleJournal` | Keeps each bundle that may have been sent, and follows its transactions |
| `PrivateBundleTransport` | Offers a recorded bundle to an endpoint, for one block |
| `createPrivateBundleTransport` | Checks the settings of the endpoint, and returns a transport that uses `eth_sendBundle` as [BuilderNet documents it](https://buildernet.org/docs/api) |

## Rules

- **An exit never goes to a public RPC**, whatever the endpoint answers. The transport only knows the private endpoint, does not follow redirects, and never retries. The proof can go to a public RPC.
- **The proof is required, and an exit can only be left out.** The exits go in `droppingTxHashes`: the builder may leave them out but not let them revert, so the account of one that fails pays nothing ([what builders promise](#endpoint)). No transaction goes in `revertingTxHashes`, where one that fails would be mined and paid for.
- **A bundle always has a target block.** Builders can take one without it, or with 0, as valid for any block, so the transport does not send it.
- **Only a recorded bundle can be sent.** The transport takes a `RecordedL1Bundle`, which only the journal should make. It gives its signed transactions once.

## Sending a bundle

1. Sign the exits and the proof, and write each in the journal of its own account with the ID of the bundle.
2. Call `L1BundleJournal.record`. It checks that the journals of the accounts have the transactions, and writes the whole bundle at once.
3. Call `submit` with the bundle that `record` returned.
4. Call `reconcile` with each L1 head, and look at the state of each transaction.

`submit` does not throw. It waits at most 3 seconds, and stops half a second before the target block.

| Outcome | Meaning |
|---|---|
| `accepted` | The endpoint said that it got the bundle. **It does not say that the bundle is valid or will be mined** |
| `refused` | The endpoint surely did not take it, such as one without the method, or nothing was sent |
| `unknown` | Anything else: no answer in time, a fault of the endpoint, or an answer that makes no sense. The bundle may be on its way |

None of them says what happens on L1. Only `reconcile` does.

### Why there is another journal

The journal of each account knows its own transactions, but not which others went with them, and the proof and the exits have different journals. A crash between those writes would leave half of a bundle. `L1BundleJournal` has the whole bundle in one write, after the others and before the send:

- If it has the bundle, the other journals have its transactions too, and it may have been sent.
- If only the journal of an account has the ID of a bundle, that bundle was never sent.

It does not store the signed transactions, so a bundle cannot be sent after a restart. It is only followed.

## What can go wrong

**A signed transaction can be mined until the nonce of its account is used.** The target block is a request to the builder, and L1 does not enforce it. A builder that keeps the bundle, or leaks it, can have any of its transactions mined later, alone, or in another order. The exposure has no time limit: it ends when another transaction with the same nonce is in a final block. So:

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

## Endpoint

`createPrivateBundleTransport` throws if:

- The URL is not HTTP, has a user or a password, or does not use `https` on mainnet.
- The URL is on the same server as one of the `ETHEREUM_HOSTS`.
- The endpoint is the relay of Flashbots. Its documentation does not have `droppingTxHashes`, so one exit that fails would make the whole bundle fail.
- The key that signs the requests is the one of an account that sends transactions. It has to be a new key.

BuilderNet documents that a transaction in `droppingTxHashes` can be removed but not revert. **It does not say what happens if the transaction would revert**: the builder could leave out only that one, or the whole bundle. In the code of [rbuilder](https://github.com/flashbots/rbuilder), as of December 2026, it leaves out only that one. That is not a promise and can change. Both are safe: no exit reverts on L1, and a proof that misses its block can be sent the ordinary way.

An endpoint that ignores `droppingTxHashes` cannot be told apart from its answer. The `RELAYER_PRIVATE_RPC_URL` of the relayer takes single transactions, and may not take bundles.

The endpoint sees the address of the key that signs the requests. BuilderNet pays its refunds to that address, so keep the key.

Errors and logs never have the signed transactions, the URL or the signature of a request. For that reason they only have the code and the HTTP status of an error of the endpoint, and not its message.
