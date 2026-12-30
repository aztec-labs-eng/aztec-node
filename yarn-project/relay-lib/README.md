# Relay Lib

Codec for version 1 of relay requests, by which an L2 contract pays for an L1 call or for a fast proof. It also computes the IDs of withdrawals from the relay ledger, and the gas that executions quote and charge. It is pure: it does not access the network or sign anything. `@aztec-labs/relay-lib/client`, a separate entry point, reads L1 and a node through the clients that it gets.

The [guide for app developers](../relayer/docs/app-developer-guide.md) shows how an app uses it, from funding to recovering what is left.

| Module | What it covers |
|---|---|
| `core` | The five values that identify and price a request, and the terms packed in words A and B |
| `commitments` | Request, withdrawal and message leaf hashes for a deployment, and the content of credits |
| `payload`, `flags` | The L1 call that a request asks for, its hash, and the rules of each handler |
| `payload_stream`, `references`, `debit_call` | How the payload and the core travel in the calldata of the ledger's public debit call |
| `l2_requests` | The requests that an L2 transaction issued, and their payloads |
| `ledger` | Selectors of the ledger's debit and withdrawal functions, and of their events, and the terms as Noir takes them |
| `builders`, `withdrawal` | Requests and withdrawals from what an app wants, checked before the app pays for them |
| `witness`, `target_args`, `executor` | The call to the L1 executor, and the arguments that the executor passes to the target |
| `lookup_inputs`, `lookup_results` | What relayers send to the server or L1 contract that has some of the arguments, and how they read the answers |
| `deployment` | The addresses of the factories and of the L1 contracts, before they are deployed |
| `manifest`, `deployments` | Where the contracts of a rollup are, all that is needed to register the ledger in a wallet, and the known deployments |
| `gas`, `gas_coefficients` | The most gas that the executor spends around the target call, what it charges, and the limit of the transactions to it |
| `quotes` | What a request can cost to its app, what it costs once it ends, and the gas to settle it |
| `record`, `state`, `retry` | What to keep of a request, how each of its parts is, and another request for the same call |
| `withdrawal_record` | What to keep of a withdrawal, and the call that finalizes it |
| `settlement`, `credits` | The calls to the vault that settle requests and send credits, and the credits that it sent |
| `abi` | Interfaces of the L1 executor, with its metadata, and of the vault, resolver and proof forwarder |
| `offers` | What to offer for a request with the prices on L1, and what it costs |
| `priority_fee` | Shared defaults and validation for the execution priority fee |
| `record`, `deposit_record`, `withdrawal_record` | What to save of each request, deposit and withdrawal, as JSON |
| `client/withdrawal_status`, `client/request_status` | How a withdrawal or a request is, from L1 and a node |
| `client/find_requests` | The requests of an L2 transaction, or a request by its ID. Not to be there is different from a node that does not keep it |
| `client/app_balance` | Where the AZTEC of an app is, and which credits nobody delivered |
| `client/market`, `client/priority_fee` | The prices on L1 that decide what relaying costs, and the shared execution/settlement priority fee estimator |

The modules in `client` are only in `@aztec-labs/relay-lib/client`. They only read. [`@aztec-labs/relay-client`](../relay-client/README.md) uses them, and sends the transactions of an app too.

Every rejection is a `RelayCodecError` with a `reason` to branch on.

It works in browsers. `browser.test.ts` bundles it for one, fails if anything imports a module of Node.js, and makes a request and reads a withdrawal with only the globals of a page.

## Finding the contracts

`getRelayDeployment` returns the manifest of a deployment, from the table of this package. Take the rollup from the node that the app uses, and not from the name of a network: a network can move to another rollup.

```typescript
const { l1ChainId, rollupVersion, l1ContractAddresses } = await node.getNodeInfo();
const rollup = l1ContractAddresses.rollupAddress;
const manifest = getRelayDeployment({ l1ChainId, rollup, rollupVersion, release: '6.3.0' });
const deployment = toRelayDeployment(manifest); // What the functions below take
const ledger = getLedgerInstance(manifest); // What a wallet registers, with the artifact of the ledger
```

- It fails if the rollup has no deployment, if the deployments are for another version of it, and if there are several and `release` does not say which. It never picks one, since the contracts cannot change: **funds that are in a deployment, or sent to a wrong one, cannot move to another.**
- `getRelayDeployments` returns all of them, from the newest to the oldest. An app that moves to a newer one still needs the older one until its requests are settled and its balance is out.
- The table is empty until the contracts are deployed on a network. `parseRelayManifest` reads the manifest of any other deployment from the JSON that the deployment tool writes, and checks that its addresses agree with each other, but not that the contracts exist.
- Noir contracts have the same deployments as constants, in the module `deployments` of `relay_request_lib`.

To add a deployment of the `production` factory, append its manifest to the table in `src/deployments.ts`, with its transaction, and run the tests of this package with `AZTEC_GENERATE_TEST_DATA=1`. That updates the constants for Noir, and any other run fails if they are out of date.

### The default deployment of a rollup

`getDefaultRelayDeployment` returns the deployment that **relayers** use for a rollup if their operator does not set a vault, or `undefined` if there is none. Apps have to name theirs, with `getRelayDeployment`.

- Somebody has to choose it, in `DEFAULTS` of `src/deployments.ts`, by L1 chain, rollup address and rollup version. It is never the newest deployment, or the only one, by itself. Adding a deployment does not change it.
- The package does not load if a default is not in the table of deployments, is for another rollup than its deployment, or is not the only one of its rollup.
- **Changing it moves relayers with the next release.** Those that do not set a vault go to the new one, and no longer settle or collect what the old one owes them. Do it only once apps use the new one, and say it in the operator changelog.

## Making a request

There is a builder for each kind of request. It returns the core, the payload and the ID, or rejects what the ledger would not accept and what no relayer would execute, since a request that cannot be executed locks the funds of the app until its deadline.

| Builder | Request |
|---|---|
| `buildVanillaRequest` | A call that takes at most the witnesses of its messages |
| `buildResolverRequest`, `buildHttpRequest` | A call with arguments that the relayer gets from an L1 contract or a server |
| `buildOxideRequest` | The call that finalizes a withdrawal from Oxide, for which the relayer gets a signature from the fleet of its portal |
| `buildProofRequest` | Only a reward for a fast proof |
| `buildFinalizeWithdrawalRequest` | The call that pays a withdrawal from the ledger |
| `buildExecutionRequest` | Any of the calls, from its payload |

```typescript
const { id, terms, payloadFields } = buildVanillaRequest(
  { deployment, app, salt, anchorTimestamp },
  {
    target: portal,
    // The executor replaces the empty list with the witnesses of the messages.
    calldata: encodeFunctionData({ abi, functionName: 'finalizeExit', args: [content, []] }),
    messages: [{ hash: computeL2ToL1MessageHash(message) }],
  },
  { targetGas: 300_000, maxAztecPerGas, maxPriorityAztecPerGas, relayTip, deadline },
);
```

Contracts that build their own payload with the Noir library `relay_request_lib` only need the terms, as `relayTermsToNoir(terms)`. Compare the ID that they return with the one of the builder.

- The builder cannot see the state of either chain. The app needs enough balance in the ledger, the target needs code, and it cannot be the executor.
- **A transaction can be included when its request can no longer be executed.** The ledger only checks that the deadline is after the block that the transaction is built on. The app gets the reservation back, but whoever paid for the L2 transaction does not get its cost. Leave time for the inclusion, the proof of the epoch, and the execution.
- Only the app can withdraw from its balance, so it needs a function that calls `withdraw` in the ledger. Without one, its funds can only pay for requests.
- An app that leaves for good cannot pay for a request with what it withdraws. It can withdraw everything, and anyone can finish it on L1. That needs what it kept of the withdrawal: see "Recovering a withdrawal".

### Execute and settle together

Set `requireProven` when building the request if it must wait for its own payment proof. This changes the request ID. An existing request cannot acquire that requirement later. Include the payment witness as `requestWitness` in `buildRelayCall`, separately from any withdrawal or other message witnesses.

On a supporting executor, `encodeExecuteAndSettleCalldata(call, payee)` executes the target and pays the relayer in one transaction. Both steps roll back if either fails. Use `encodeExecuteCalldata` for an exit that contributes to a guarded proof, which needs a persistent receipt.

After atomic success, `getReceipt` is empty. Use `getRequestStatus` to check execution and settlement. The Outbox establishes settlement. A nonzero payee in the vault’s `RequestSettled` event establishes execution, even with zero gas payment. Keep the deployment block or supply `fromBlock` so the client can recover this event.

## What a request costs

| Question | Function |
|---|---|
| How much does the ledger take from the balance of the app? | `computeMaxCost(terms)`, split into gas payment, relay tip and latency tip |
| How much of the gas payment is an execution likely to need? | `computeExpectedGasPayment(getOverheadParams(payload, maxArgsLen), terms, execution)`, only for the initial executor |
| How much does the app get back? | `computeCost(terms, { gasPayment, isLatencyTipEarned })`, as the vault splits it |
| How much gas does it take to settle it? | `computeMaxSettlementGas([{ terms }])`, paid in ETH by whoever sends the transaction |

`computeRequestCosts(request, market)` gives the first two together, with the prices of `readRelayMarket`. They come from the node when recent and matching the requested `priorityFee` settings, and directly from L1 if the node is of an older version, fails, is behind, or used different settings. The protocol fee always comes from the vault. **Before there is a request**, `quoteExecution(market, { targetGas, fixedArgsLength })` gives the same from the size of the call, with the offer, the gas limit and the prices that it assumes.

### What to offer

`suggestOffer(market)` chooses the terms that the caller does not give. They are suggestions: each relayer decides what it takes.

| Term | Default | Why |
|---|---|---|
| `maxAztecPerGas`, `maxPriorityAztecPerGas` | `DEFAULT_PRICE_MARGIN`, twice the current execution price | The base fee can double in about six full L1 blocks. That is only for the base fee: the priority fee can grow by any amount. A higher cap lets the request wait for longer in a busy market, but locks more of the balance until the settlement. The app only pays the actual price |
| `relayTip` | What is left of it after the protocol fee is 1.25 times the estimated cost of the settlement, plus the gas that low price caps do not cover | The gas payment does not cover the settlement. If the fee is 100%, no tip pays a relayer, and it fails |

**Execution and settlement use separate priority fees**, computed by `estimateRelayPriorityFees`:

- `priorityFee` (execution): `max(eth_maxPriorityFeePerGas, median(rewards))`, where `rewards` are the per-block rewards at the configured percentile across recent blocks via `eth_feeHistory` (default 25th percentile over 8 blocks, including zero rewards). If `eth_feeHistory` fails or returns unusable data, it falls back to the RPC suggestion with a warning.
- `settlementPriorityFee` (settlement and collection): the raw `eth_maxPriorityFeePerGas` RPC suggestion.

**The settlement counts as `MARGINAL_SETTLEMENT_GAS`, 230,000 gas**, at `computeSettlementGasPrice`: the low base fee that relayers wait for plus `settlementPriorityFee`, and never more than 20 gwei. Without the low base fee, it is the one of now. The relayers of this repo use the same functions to decide what is worth it, each with its own limit for the price, and only execute a request if what it earns them also covers its settlement.

In wei, `estimateTipCosts` gives the two parts of what the tip pays for:

- `settlement`: `230,000 × gas price`. The tip has a markup on it, `DEFAULT_TIP_MARKUP_BPS` or the `tipMarkupBps` of the caller.
- `gasShortfall`: what all the gas of the request costs now above what its price caps let it pay, priced with the execution `priorityFee`. It is 0 with the default caps. To count it, `suggestOffer` needs the `maxTotalGasLimit` of the request. `quoteExecution` and `RelayClient` give it.

The tip in AZTEC is then `ceil(ceil(wei × 10^12 / ethPerFeeAsset) × 10000 / (10000 - fee))`, with the fee at the execution deadline. Every step rounds up, so the relayer never gets less. A latency tip does not change it.

**An offer is never lowered to fit a budget.** `findExceededLimits(terms, { maxCost, limits })` returns the limits of an app that some terms are above, with both numbers. `quoteExecution` takes the same limits and returns the result as `exceeded`. The contract of the app has to enforce them.

**Any Aztec node tells the prices that this depends on**, with `getSuggestedRelayPrices()`: the base fee, the execution `priorityFee`, the raw RPC `settlementPriorityFee`, the `priorityFeeSettings` (`{ percentile, blockCount }`) it used, the low base fee that relayers wait for, and the price of AZTEC, with the L1 block and the time that they are of. It needs no relayer. If the node cannot read L1, the answer can be up to 120 seconds old, which `readAt` tells, and then it is an error. The low base fee is `null` if the node cannot tell it. The protocol fee is not there, since it depends on the vault and the deadline. `readRelayMarket` puts the two together, and computes directly from L1 when the node is older or its `priorityFeeSettings` do not match the caller's `priorityFee` options.

**The 230,000 gas are an estimate, and no limit.** `computeMaxSettlementGas` gives the most that a settlement can take. It assumes that the vault never paid the app, the relayer or the prover before, and uses the higher gas prices of Amsterdam. Other settlements take much less. A refund that is worth less than its gas can wait, since the vault sets no deadline for it, and one more request in a batch costs less than one alone.

## Getting the money back

What an app does not spend goes back to its balance in the ledger, but only once someone settles the request. Relayers settle the requests that pay them, and **have no reason to settle one that expired without paying anyone**. Its app or its wallet has to be able to do it. Anyone can send the transactions. Save a record of each request before sending its L2 transaction. If the hash is not known yet, `serializeRelayRequestRecord` also takes a record without it, which `parseRelayRequestDraft` reads:

```typescript
const text = serializeRelayRequestRecord(createRelayRequestRecord(deployment, request, txHash));
```

The record is enough after the nodes drop the transaction, since they keep the messages that it sent. It has the hash of the transaction, so replace it if the transaction is sent again with other fees.

```typescript
const record = parseRelayRequestRecord(text);
const { txHash, messageHash } = getSettlementMessage(record);
const witness = await node.getL2ToL1MembershipWitness(txHash, messageHash); // Undefined until its epoch is proven
const settlement = encodeSettle([buildSettlementItem(record, toOutboxWitness(witness))]); // Call to the vault
const settled = findSettledRequest(receipt.logs, getRecordId(record), record.deployment); // From the receipt of that call
const push = encodePushCredits(record.core.app); // Call to the vault, once it is settled
const credits = findSentCredits(receipt.logs, record.core.app, record.deployment); // From the receipt of that call
```

Then `credit_public` or `credit_private` in the ledger takes the app, the amount and the leaf index of each credit, as soon as the node has its message. `pushCredits` sends the credits of all the settled requests of the app together, so a credit does not belong to one request.

`getRelayRequestState(terms, facts)` tells how a request is, from what the caller reads on both chains. Its three parts do not wait for each other: a request can expire and still pay for a fast proof, or be executed and lose that tip. The state does not tell whether the vault accepts a settlement now: simulate it. A request for an executor that the vault does not have can be settled after its deadline, as any other that was not executed.

### Requesting an exit again

If nobody executes an exit, its messages are still there. `buildRetryRequest(record, { salt, anchorTimestamp }, terms)` makes another request for the same call, which references the messages by the transaction of the first one. The app can offer a higher tip or a later deadline without another withdrawal. There is no need to wait for the first request to expire.

**The withdrawal and the request have different salts.** Do not take one for the other:

| Salt | What it tells apart | In a retry |
|---|---|---|
| Withdrawal salt, or nonce | The withdrawals of the app. It is part of the content of the message | Keep it |
| Request salt | The relay requests of the app. It is part of the ID of the request, and the message does not depend on it | Use a fresh one |

#### What the app has to do

A retry is only safe if the contracts of the app follow these rules. **This package cannot check them.** `buildRetryRequest` only rejects a request without messages, and one with the same ID as the earlier request.

1. **Each withdrawal sends a unique message.** Two withdrawals of the same amount to the same recipient need different contents too. Put the withdrawal salt in the content, and make the L2 contract reject a withdrawal that repeats it. [`RelayLedger.withdraw`](../../noir-projects/noir-contracts/contracts/relay/relay_ledger_contract/src/main.nr) is an example: it derives the ID of the withdrawal from the deployment, the app, the salt, the amount and the recipient, emits a nullifier for that ID, and sends the ID as the content of the message. **The token portal example of this repo does not do this.** The content of its withdrawals, `get_withdraw_content_hash` in [`TokenBridge`](../../noir-projects/noir-contracts/contracts/app/token_bridge_contract/src/main.nr), has no salt, so two equal withdrawals send equal messages. An app that starts from it has to add a salt, in the L2 contract and in its portal, before it requests its exits again.
2. **The target consumes the message exactly once, in the same call that releases the funds**, and reverts if it cannot. Portals do it with `consume` in the Outbox. The executor does not do it for them.
3. **A retry does not withdraw again.** The app needs a function that only requests the relay, and references the message of the first transaction. It must not send the message or burn the tokens again. `request_relay_of_exit` in [`RelayAppTest`](../../noir-projects/noir-contracts/contracts/test/relay_app_test_contract/src/main.nr) is an example.

Otherwise:

- **With two equal messages, both requests can execute, each with one of them.** A request commits to the hashes of its messages. The transaction and the index of a reference only tell relayers where to look, and L1 does not check them. The Outbox tells messages apart by their position, so it lets the target consume each of the two. The app then pays for two executions, and the retry uses up the message of another withdrawal.
- **If the target does not consume its message, both calls succeed**, and the funds can be released twice.
- **If a retry withdraws again, the app pays for two withdrawals**, or the transaction fails if the contract rejects the repeated salt.

#### Both requests stay open

A new request does not cancel the first one. Relayers can execute either of them until its deadline, also the one with the lower tip. The first execution consumes the messages. The call of the other request then fails, and nobody gets paid for it.

Each request takes its own reservation, so the balance of the app has to cover the new one while the first is still reserved. The request that was not executed can be settled after its own deadline, as any other, and its reservation goes back to the app. Only a latency tip that a proof earned does not. Keep a record of each request, since each one is settled on its own.

#### Example

An app withdraws 1,000 AZTEC from its balance in the ledger, and offers a relay tip of 10 AZTEC. Nobody executes the request, so the app offers 50 AZTEC for the same withdrawal:

```typescript
const AZTEC = 10n ** 18n;
const gasTerms = { targetGas: 300_000, maxAztecPerGas, maxPriorityAztecPerGas };

// The first transaction withdraws, with the withdrawal salt, and requests the relay, with the request salt.
const withdrawal = { app, salt: Fr.random(), amount: 1_000n * AZTEC, recipient };
const first = buildFinalizeWithdrawalRequest(
  { deployment, app, salt: Fr.random(), anchorTimestamp },
  withdrawal,
  { ...gasTerms, relayTip: 10n * AZTEC, deadline },
);
const firstRecord = createRelayRequestRecord(deployment, first, firstTxHash);

// The second transaction only requests the relay.
const retry = buildRetryRequest(
  firstRecord,
  { salt: Fr.random(), anchorTimestamp: newAnchorTimestamp },
  { ...gasTerms, relayTip: 50n * AZTEC, deadline: newDeadline },
);
const retryRecord = createRelayRequestRecord(deployment, retry, retryTxHash);
```

| | First request | Retry |
|---|---|---|
| Withdrawal salt, `withdrawal.salt` | Random | The same |
| Message content, `computeWithdrawalId(withdrawal, deployment)` | From the withdrawal | The same |
| Message hash, `payload.messages[0].hash` | From the content | The same |
| Call, `payload.target` and `payload.fixedArgs` | `finalizeWithdrawal` in the vault | The same |
| Payload hash, `core.payloadHash` | From the call and the message hash | The same |
| Transaction of the message, `payload.messages[0].txHash` | None, since it is the one of the request | `firstTxHash` |
| Request salt, `core.salt` | Random | **Another one** |
| Relay tip, `terms.relayTip` | 10 AZTEC | **50 AZTEC** |
| Deadline, `terms.deadline` | `deadline` | **`newDeadline`** |
| Request ID, `id` | From the salt, the payload hash and the terms | **Another one** |
| Reservation, `computeMaxCost(terms).total` | Gas payment + 10 AZTEC | **Gas payment + 50 AZTEC, besides the first one** |

The terms of the first request are not copied, except for `maxArgsLen`. That includes its latency tip: the retry has none unless its terms do.

The tests of [`buildRetryRequest`](src/retry.ts) are in [`record.test.ts`](src/record.test.ts). [`relay_round_trip.test.ts`](../txe/src/relay_round_trip.test.ts) executes both requests in either order on the L1 contracts, and settles them.

## Recovering a withdrawal

An app can withdraw all its balance from the ledger, and then has nothing left to pay a relayer with. It does not need one: anyone can call `finalizeWithdrawal` on the vault, which pays the whole amount to the recipient of the withdrawal. **Whoever sends the call pays its gas in ETH.** Only the app can withdraw on L2, and nobody can change the recipient after that.

Keep a record of the withdrawal from before its transaction is sent until the L1 block that finalized it is final:

```ts
import { createRelayWithdrawalRecord, serializeRelayWithdrawalRecord } from '@aztec-labs/relay-lib';

const withdrawal = { app, salt, amount, recipient };
await save(serializeRelayWithdrawalRecord(createRelayWithdrawalRecord(deployment, withdrawal, txHash)));
```

| What to keep | Why |
| --- | --- |
| App, withdrawal salt, amount, recipient | The message on L1 is only a hash of them. The salt is the one of the withdrawal, not of a request for it |
| Deployment: L1 chain, rollup version, ledger, vault | The hash has them too, and no other vault can pay the withdrawal. Nothing picks a deployment for you |
| Hash of the L2 transaction | The node finds the message by it. If another transaction replaces this one, save the new hash |

None of it is secret. With the record, read the status:

```ts
import { getWithdrawalStatus } from '@aztec-labs/relay-lib/client';

const status = await getWithdrawalStatus(parseRelayWithdrawalRecord(text), { l1: publicClient, node });
if (status.status === 'ready') {
  const { chainId, to, data, value } = status.call;
  await wallet.switchChain({ id: chainId });
  await wallet.sendTransaction({ to, data, value });
}
```

| Status | Meaning |
| --- | --- |
| `waiting` | The transaction is in the mempool (`not-included`), or its block has no proof on L1 (`not-proven`) |
| `ready` | `call` has the target, the calldata, the value and the chain ID to sign. Its witness leads to a root that the Outbox has |
| `finalized` | The vault paid it as of `l1Block`, whoever sent the call. A reorg can undo it, so keep the record until that block is final |
| `mismatch` | The transaction does not have the message: it `reverted`, or some value of the record is wrong (`wrong-data`) |
| `unknown` | Nobody can tell from what the clients answered. `reason` says why. It may be paid already, unless `hasNoPayment` is true |

- Everything from L1 is read at one block, `l1Block`. Read the status again right before signing, since somebody else can finalize the withdrawal at any time. The call then reverts, and only costs gas.
- `describeWithdrawalStatus` explains a status to a user. Do not show `cause`: the errors of clients can have the URLs of the RPCs, with their keys.

**If some of the data is missing.** The event `WithdrawalRequested` of the ledger, in the L2 transaction, has the app, the salt, the amount and the recipient, so its hash and the deployment are enough while a node has its effects. Without them, no node can make the witness, and the withdrawal cannot be finalized until one that has them is found. The vault emits `WithdrawalFinalized` with the ID of the withdrawal when it pays, so without the transaction it is still possible to tell if it was paid. `getWithdrawalStatus` looks for that event if it knows a block to start from: pass `fromBlock`, any L1 block before the vault was deployed.

`finalizeWithdrawal` of `@aztec-labs/relay-client` reads the status, simulates the call and sends it once. `aztec relay-withdrawals` does the same from the command line, with that file:

```bash
aztec relay-withdrawals status --l1-rpc-urls <urls> --node-url <url> --withdrawal withdrawal.json
aztec relay-withdrawals prepare --l1-rpc-urls <urls> --node-url <url> --withdrawal withdrawal.json
aztec relay-withdrawals finalize --l1-rpc-urls <urls> --node-url <url> --withdrawal withdrawal.json
```

`prepare` prints the call for another account to sign. `finalize` simulates it and sends it once, with the key in `PRIVATE_KEY` or `MNEMONIC`. It is safe to run again. Without the file, pass each value, and the deployment with `--manifest` or `--vault`. `aztec relay-withdrawals --help` lists the exit codes.

## Reading a request from L2

There are three steps, so that a request can still be settled if its payload is missing or cannot be executed:

```typescript
const { requests } = await findIssuedRequests(effects, deployment); // Enough to identify and settle them
for (const request of requests) {
  const payloadFields = findPayloadFields(request, tx, effects, deployment); // Needs the full transaction
  const payload = decodeRequestPayload(request.core, payloadFields); // Checks the encoding and the payload hash
  if (payload) {
    validateDispatch(payload, unpackRelayTerms(request.core).maxArgsLen); // Checks that a v1 relayer can execute it
  }
}
```

Rules that only affect execution belong to the last step. For example, a request with a `maxArgsLen` above 65,536 decodes and can be settled, but `validateDispatch` rejects it.

A request only counts if the transaction sent its payment message, whose hash is `computeLedgerMessageLeaf(computeRelayRequestId(core, deployment), deployment)`. A debit call only counts if both the contract that it is for and its sender are the trusted ledger, and if its phase did not revert. The check of the sender matters because any contract can enqueue a call to the debit function of the ledger. That call reverts, but it is still part of the transaction, and it can have the core of a real request next to another payload. The functions above check all of this. `decodeDebitCalldata` does not, so its callers have to.

`@aztec-labs/relay-lib/test` has helpers to make transactions with requests.

## Answering lookups

Some requests take arguments that nobody knows when the app makes them, such as a quote. The relayer gets them from a server or an L1 contract just before the execution, and gives both the same: the payload, where the request is in the L2 chain, and the same for each message with its witness. **The request does not commit to the arguments, so the target has to validate them.** Anyone can execute the request with others.

- A server gets a POST with the JSON of `encodeServerRequest`. Integers of more than 40 bits are decimal strings. It has to answer with status 200, content type `application/json`, and the arguments as `{"data":"0xabcd"}`.
- An L1 contract implements `IRelayResolver` and returns the arguments. It can also revert with the `OffchainLookup` of ERC-3668 to get data from a gateway first. Its `sender` has to be the resolver, and its `callData` the whole `msg.data` of the first call, also in the lookups of a callback. Any other lookup fails before the relayer sends anything.
- **URLs have to be HTTPS on port 443, with a host name.** This is a rule of v1, for servers and for gateways: no other port, no IP address, and no user or password. The builders and `validateDispatch` reject a request with another URL for its server, and relayers never execute it. They skip a gateway with another URL. An explicit `:443` is fine. Prefer gateways without `{data}` in the URL, since the calldata can be too long for one.
- Several relayers can ask for the same request, more than once.
- **A server can get a request before its proof is on L1.** A relayer that also makes proofs asks as soon as it has one, so the witnesses are for a root that the Outbox does not have yet, and may never have. Nothing in the request says so. A server that relies on a message being proven has to check that the Outbox has the root for its `epoch` and `numCheckpointsInEpoch`, and that the witness leads to it. If it is not there, answer with status 503 or 425, and with `Retry-After` if you know when to come back: the relayer asks again later. Any other 4xx ends the lookup, and the same request may come again after the proof.
- **The same request can come again with other witnesses**, blocks or checkpoints, if another proof lands first or the L2 chain has a reorg. The `relayRequestId` is the same. The relayer only uses an answer with the exact inputs that it was asked with, so do not answer from a cache that only looks at the ID, unless the answer does not depend on the rest. A relayer sends at most 8 HTTP requests for a relay request, all of these included.
- An L1 contract is only called once the roots are on L1.

`lookups.json` in the fixtures has examples of both.

## Gas

An app sets `maxTotalGasLimit` to `computeMaxTotalGasLimit(params, targetGas)`, and the executor gives the target exactly `targetGas`. The difference is the most that the executor can spend around the call, which only depends on what the request commits to. The model is the same in the Solidity library `RelayGasLib` and in the function `max_overhead_gas` of the Noir library, which does not compute charges.

- It prices a transaction that calls the executor directly, with the higher cost of each item before and after Amsterdam. The prices do not change when it activates.
- `computeReimbursableGas` takes the length of the actual calldata and the gas that the executor measured, so a request can cost less than its limit.
- `computeMaxTotalGasLimit` rejects a target gas with which an execution may not fit in a transaction of 2^24 gas, the most that relayers send. The Solidity and Noir libraries do not check it.
- Call `assertOuterGasLimit` with the final gas limit of every transaction before signing it. That limit is not the one of the request.

The formulas hold for any executor with the calldata of `IRelayExecutor`. What depends on its bytecode is in `gas_coefficients`. After any change to that bytecode, measure it again:

1. In `l1-contracts`, run `forge test --match-contract RelayExecutorCalibration -vv`, and again with `FOUNDRY_PROFILE=amsterdam`. The tests print what each part of the executor costs with the gas rules of each fork next to its bound, and fail if a bound is too low. Take the higher cost of the two.
2. Change `src/gas_coefficients.ts`, and run the tests with `AZTEC_GENERATE_TEST_DATA=1` twice. It updates `gas.json`, `RelayGasCoefficients.sol`, `gas/coefficients.nr`, and the vectors for Noir.

`unmeasuredGas` is part of every charge, so it only has to cover the cost of the longest calls. The others are only part of the maximum, and need a margin. `callGas` and `finishGas` are not part of it: they are what the executor requires to be left before the call. Measure `requestProofGas` with a path of `MAX_WITNESS_PATH_LENGTH` siblings, which a test compares with the largest epoch that a node can build. If a new release allows longer paths, that constant has to grow in the three languages, which takes a new executor.

## Fixtures

`fixtures/v1` has test vectors for every implementation of the format, in any language. Bytes are `0x`-prefixed hex of their exact width, and integers are decimal strings. An optional value that is absent has no key, which is not the same as an empty one (`0x` or `[]`).

| File | Contents |
|---|---|
| `spec_vectors.json` | Agreed vectors, with every intermediate hash. Never regenerate them. |
| `requests.json` | More requests and withdrawals in the same layout: other deployments, handlers, terms and values. The initial executor can only execute those of L1 resolvers, servers and Oxide if they start with `executable`, or have a lower `maxArgsLen`: the rest pay for less gas than its maximum overhead. |
| `credits.json` | Content of the messages that credit an app, and the hash of their secret. The secret is public, and its hash is the protocol's hash of `[0]`, not zero. |
| `debit_calls.json` | Arguments of the debit call without the function selector, and the bucket for payloads of boundary sizes |
| `ledger_selectors.json` | Selectors of the ledger's debit and withdrawal functions, and of their events. A test compares them with the compiled contract. |
| `execute_calls.json` | Calldata of the executor, and the arguments that the target receives without its selector |
| `lookups.json` | What a server and a resolver get for a request, the lookups with which a resolver asks for data from gateways, and the requests and calls that result from them |
| `oxide_withdrawals.json` | Withdrawals of an Oxide deployment that does not exist, with the calls to `OxideWithdrawalAdapter` and to the portal. The code of Oxide made the signatures and the calls to the portal, so never regenerate them with another implementation. |
| `gas.json` | Coefficients of the executor, and the quotes, metered sections, charges and payments that result from them, with their own inputs to reject. Also how the vault splits what the ledger took for a request, and the most gas that a settlement takes, which `RelaySettlementGas.t.sol` measures. |
| `invalid_cases.json` | Inputs to reject. `operation` says how to read `input`, and `reason` is the one in `RelayCodecError`. |
| `abi_selectors.json` | Function selectors and event topics of the L1 contracts. A test compares them, and the interfaces in `abi`, with the compiled ones in `l1-contracts`. |

- In the `decodePayload` cases, an implementation has to decode the payload before it checks the payload hash, or it finds another reason first. The `buildRelayCall` cases are inputs of the relayer: some of them, such as absent resolved arguments, cannot be told apart in the calldata of the executor.
- `dispatch` is `accepted`, or the reason for which no handler accepts the payload.
- In `execute_calls.json`, `placeholderCalldata` is the target call encoded with an empty value for the argument that the executor appends.
- The payloads in `bucketBoundaries` are vanilla calls to target `8` with selector `0x11223344`. Byte `i` of the fixed arguments is `(i % 255) + 1`, message `i` has hash `i + 1`, and the first `explicitTxHashCount` messages have transaction hash `100 + i`. The witnesses flag is set if there are messages. `payloadSha256` is the SHA-256 of all the payload fields, padding included, as 32-byte words.

To add a case, append its inputs and run the tests with `AZTEC_GENERATE_TEST_DATA=1`, which fills in `expected` in all files but the agreed vectors, the invalid cases and the selectors. The metered sections in `gas.json` are not updated either, since TypeScript has no use for them. New cases fail in that run and pass in the next one. Check the new values with another implementation before committing them.

The Solidity libraries `RelayRequestLib`, `RelayWithdrawalLib` and `RelayGasLib`, in `l1-contracts`, read the requests, the withdrawals and the gas cases from these files in their tests. The tests of `RelayExecutor` and `RelayVault` read `execute_calls.json`, and the first ones also the invalid requests and witnesses. The tests of `OxideWithdrawalAdapter` read `oxide_withdrawals.json`. `relay_executor.test.ts` runs the calldata of this package on that contract. The Noir library `relay_request_lib`, in `noir-projects/noir-contracts/contracts/relay`, is tested with the requests, withdrawals, debit calls, gas quotes, and the invalid terms and payloads that it can represent, and the ledger with the credits too. Noir tests cannot read JSON, so `noir_vectors.test.ts` writes them to its `src/test/vectors.nr` when it runs with `AZTEC_GENERATE_TEST_DATA=1`, and fails in any other run if that file is out of date. After changing the fixtures, generate a second time, since the first run may read them before they are updated.

`relay_round_trip.test.ts`, in `yarn-project/txe`, has no vectors. It takes requests and withdrawals from the ledger to the L1 contracts, and the credits back, with each side reading only what the other one emitted.
