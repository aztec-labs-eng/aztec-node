# Relay Client

What an app or a wallet needs to use a relay deployment: it funds the app, quotes and sends requests, tells how they are, and recovers what they did not use. The [guide for app developers](../relayer/docs/app-developer-guide.md) shows how to use it, step by step.

It puts together the pure functions and the reads of [`@aztec-labs/relay-lib`](../relay-lib/README.md) with an L1 client, a node and a wallet. It works in browsers, and `browser.test.ts` checks that.

```typescript
const relay = await RelayClient.create({ node, l1Client, wallet, release: '6.3.0' });
const funding = await relay.fundApp(app, 100n * AZTEC, { from, save });
const { offer, costs } = await relay.quoteExecution({ targetGas, fixedArgsLength, validForS: 3600 }); // Before there is a request.
const request = await relay.buildVanillaRequest(app, { target, calldata }, { targetGas, validForS: 3600, maxCost });
const record = await relay.sendRequest(request, interaction, { from, save });
const { outcome } = await relay.waitForExecution(record, { timeoutS: 1800 });
const { settlements, credits } = await relay.recoverFunds(app, { requests: [record], from });
```

| Module | What it does |
|---|---|
| `context` | Finds the deployment, and checks that the clients, the wallet and the compiled ledger are of it |
| `funding` | Deposits AZTEC for an app, and goes on with a deposit after a failure |
| `credits` | Delivers to an app what the vault sent it or owes it |
| `requests` | Quotes, sends and follows requests |
| `settlement` | Settles requests, and recovers the funds of an app |
| `withdrawals` | Finalizes on L1 what an app withdrew |
| `l1_transactions` | Simulates, signs and sends L1 transactions, with a key or with a browser wallet |

## Prices

The quote and the builders take the prices from `getSuggestedRelayPrices` of the node when it is recent and used matching `priorityFee` settings, which also provides the low base fee that relayers wait for to settle. If the node does not have the method, is of an older version without `settlementPriorityFee` or `priorityFeeSettings`, fails, is behind L1, or used different `priorityFee` settings, they compute directly from L1 instead (without the historical base fee). `market.source` tells which one it was.

Execution priority fees default to the higher of the L1 RPC suggestion and the median of recent 25th-percentile block rewards over 8 blocks, while settlement cost uses the raw RPC suggestion (`settlementPriorityFee`). Pass `priorityFee: { percentile, blockCount }` to `RelayClient.create` or to `quoteExecution` / `buildVanillaRequest` / `buildRequest` to customize the execution priority fee window. The [README of `relay-lib`](../relay-lib/README.md#what-to-offer) explains what they suggest.

## Failures

The client saves nothing. `fundApp` and `sendRequest` give a record to `save`, wait for it **before they send anything**, and stop if it fails. `save` is optional, but **without it a failure in the middle loses the deposit or the request**: nothing can tell whether it was sent, to try again without paying twice, and the request cannot be settled to get back what is left. After a failure, the record is what tells whether the transaction was sent:

- **A deposit** has the account and the nonce of its transaction, and L1 includes one transaction at most with them. `resumeFunding` looks for that one. If the account has a local key, the record that is saved before the broadcast has the signed transaction, and `resumeFunding` can send those same bytes again. It never signs another deposit. A browser wallet signs and sends at once, so its hash can only be saved afterwards.
- **A request** has its ID, which the ledger emits as a nullifier. Another transaction with the same request fails, so sending the same one again never pays twice for the call. If the first transaction was still on its way, the second one can cost its own fee.

`resumeFunding` only takes a transaction for the deposit if its chain, vault, call, account and nonce are the ones of the record, and the vault emitted the `CreditSent` that matches. It only says `not-deposited` if it finds a transaction that reverted, or another one with the same nonce: that the nonce was used is not enough. If something is missing or does not match, the deposit is `unknown`, with a reason, and it sends nothing. `isFinal` tells whether the L1 block is final. **Only a final `not-deposited` is a reason to deposit again.**

`findRequestById` and `findRequestsByTxHash` tell `not-found`, when no L2 block has it, from `history-unavailable`, when one does and the node lost what it did.

**Whoever has the signed transaction of a deposit can send that deposit, and nothing else.** It gives them no access to the account or to the AZTEC. The records have no other secret.

`sendRequest` checks the age and the deadlines of the request against the last L2 block when it starts, and again right before it sends. If they are too old, it fails: it never builds the request again by itself.

Reading L1 and L2 again after each wait is on purpose: a reorg can move a deposit, change its message, or remove it.

Anyone can deliver a credit or push the credits of an app. When somebody else does it first, the transaction of this client fails, and it counts as done if the ledger has the credit.

**Recovery needs no record of its own.** The vault settles a request once and empties the credits of an app when it pushes them, and the ledger takes each credit once. So a repeated call reads the chains again, goes on with what is left, and never pays anything twice. It can still **cost gas again**: if a transaction was sent and its result is not known, such as after a timeout, the client can send another one that reverts.

`settle` simulates each request alone, and sends the ones that work in as few transactions as fit in the gas limit of L1. If somebody else settles one of them first, all of its batch reverts. It then reads the batch again and goes on with the others. If none of them changed, it tries no more, and each one is `failed` with the cause.

## Sending with something else

`senders` replaces how the client sends what does no harm if it is sent twice, besides the gas: the approval, the settlement, the push and the delivery of credits. The live tests of `@aztec-labs/relay-testing` use it to keep a journal. The L1 client signs and sends the deposit itself, since that is what must not happen twice, and also a withdrawal.

L1 transactions can pay for a base fee that doubles, and **the client never replaces one with a higher fee**. If a wallet does, `resumeFunding` finds the new one by its nonce.

## Errors

A `RelayClientError` has a `reason`, and means that the deposit, the request or the credit was not sent. `RelayCodecError`, from `relay-lib`, is for what the contracts would not accept, and for a request that is above `maxCost` or the `limits` of the app: that one is a `RelayBudgetError`, whose `exceeded` has each limit and the value above it. Errors of the L1 client and of the node come as they are, and **can have the URL of the RPC, with its key**: do not show them to users.
