# Relaying for Aztec apps

Your app can pay in AZTEC for someone to call an Ethereum contract or prove an Aztec transaction early. For example, a user can withdraw a token on Aztec and receive it on Ethereum without sending a second transaction or keeping ETH for gas.

Independent operators watch Aztec for **relay requests**. A relayer pays ETH to submit the Ethereum call. A prover can publish a proof that covers your transaction before the usual end-of-epoch proof. One operator can do both jobs.

You publish the request on Aztec (L2). You don't need to pick an operator or call a relayer API. Operators choose which requests to serve. They can decline a request because of price, timing, screening or the features it needs. **Always give users a way to finish if nobody responds.**

> **Relay v1 preview.** The SDK snapshot used here has no published deployments in its registry. For testing, use a verified manifest for your network. Check that operators serve that deployment before funding your app.

## Choose what to request

| What your app needs | What to request | When it can happen |
|---|---|---|
| Run a permissionless Ethereum (L1) function, such as moving a funded balance to a fixed recipient | An execution with the call data | As soon as the target can succeed. Some relayers act before L2 inclusion. |
| Finish a bridge withdrawal | An execution that references the bridge's L2-to-L1 message | Once Ethereum has a proof covering the message. The proof and call can land in the same L1 block, in that order. |
| Get a transaction proven sooner, with no Ethereum call | A proof-only request with a **latency tip** | When a prover covers the checkpoint containing the request and the vault observes it in time. |
| Speed up an exit and finish it | One execution with a latency tip | The proof can earn its tip even if the call never succeeds. |

An **exit** is a call that releases something on Ethereum using a proven message from Aztec. It can use the regular proof. Adding a latency tip gives provers a reason to publish sooner. It doesn't change what the portal must verify.

If you don't know every argument yet, the relayer can fetch the missing bytes from a resolver or server. That's a variation on execution. [Choose a payload](#request-types-and-target-interfaces) after you know what your target needs.

## Follow the funds

The **RelayVault** on Ethereum holds the AZTEC. Its paired **RelayLedger** on Aztec tracks how much each app can spend. The **RelayExecutor** on Ethereum calls your target and records successful executions.

### Fund the app once

1. **Choose a deployment.** Pin the L1 chain, rollup address and version, vault and ledger. Check the ledger artifact against the deployment. A new deployment has a separate balance. Keep the old one in your records until you've recovered everything.
2. **Lock AZTEC on Ethereum.** Anyone can approve the vault to spend the AZTEC token returned by `vault.AZTEC()` and call `vault.deposit(app, amount)`. Use the L2 address of the contract that will call the ledger. The depositor gives the funds to that app and has no right to reclaim them.
3. **Deliver the credit on Aztec.** The vault emits `CreditSent` and sends an L1-to-L2 message. Once the message is available, anyone can call `ledger.credit_public(app, amount, leafIndex)`. A private caller can use `credit_private`. Both consume the same message once. Neither hides the app or amount.
4. **Check `ledger.balance_of(app)`.** You can reuse that balance for many users and requests. Fund the L2 transaction fees separately.

**Implement a withdrawal function before you deposit.** Only the app can withdraw its balance. Without that function, the only way to use the funds is to sponsor requests.

### Authorize each request on L2

Your Noir contract decides who may spend the balance, which call to buy and how much to offer. It calls the ledger from a private function. The ledger charges its immediate caller. If a router calls the ledger, the router needs the balance.

The ledger reserves the maximum cost up front. It publishes the request in public calldata and sends a **payment message** to the vault. That message identifies the request. If the debit fails, the ledger doesn't issue a funded request.

A bridge exit also sends an **application message** to its portal. The two messages have different jobs. The portal consumes the application message to release assets. The vault consumes the payment message to settle the relayer's bill.

### Wait for the outcome

Relayers can see a request in the mempool, in an L2 block or once a group of blocks reaches Ethereum as a checkpoint. Those are operator choices. A checkpoint can still be unproven. If your target needs proof, enforce that on Ethereum.

The first successful execution through the selected executor earns the gas payment and relay tip. A reverted call leaves the request open until its deadline. The first eligible prover to cover the request can earn the latency tip independently.

### Reuse the change or cash out

Anyone can **settle** a proven request on the vault once its outcomes are known. The vault allocates the rewards and adds what remains to the app's pending credits. Expiry alone doesn't restore your balance.

- **To spend again**, [recover it](#settle-and-recover-unused-funds). That calls `vault.pushCredits(app)` and delivers the resulting credit on L2 just like a deposit. One push can cover many settlements.
- **To take AZTEC back to Ethereum**, have your app call `ledger.withdraw(amount, recipient, salt)`. Once that withdrawal is proven, anyone can call `vault.finalizeWithdrawal`. The recipient gets the full amount.

These paths start in different places. If you want to cash out a refund that's still in the vault, first push and deliver it, then withdraw it from the ledger.

## Build a first request

Suppose your Ethereum contract holds a token balance for each payment run. Anyone can call `sweep(bytes32 runId, uint256 minimum)` to send a run's entire balance to a fixed recipient. It reverts if the balance is empty, below the minimum or already paid.

The recipient and payout rules live on Ethereum, so the call can safely run before an Aztec proof. The tokens in the run are separate from the AZTEC your app pays for relaying.

The code of this example is compiled with the SDK, as [`SweepApp`](../../../noir-projects/noir-contracts/contracts/test/relay_sweep_app_contract/src/main.nr) and [its TypeScript](../../relay-testing/src/guide.ts). The Noir contract restricts spending to its owner. The TypeScript functions below form one module. Supply your wallet, node, L1 client, deployed app address and storage callbacks.

### 1. Authorize the sweep in Noir

Add `aztec`, `relay_request_lib` and `relay_ledger_contract` from the same release to your Noir project. The two relay packages live under `noir-projects/noir-contracts/contracts/relay/`. Compile the contract and generate the Aztec.js binding as `generated/SweepApp.ts`.

```noir
use aztec::macros::aztec;

#[aztec]
pub contract SweepApp {
    use aztec::{
        macros::{functions::{external, initializer}, storage::storage},
        protocol::address::{AztecAddress, EthAddress},
        state_vars::PublicImmutable,
    };
    use relay_ledger_contract::RelayLedger;
    use relay_request_lib::{ledger::request_relay, payload::RelayPayload, terms::RelayTerms};

    #[storage]
    struct Storage<Context> {
        owner: PublicImmutable<AztecAddress, Context>,
        ledger: PublicImmutable<AztecAddress, Context>,
        sweep: PublicImmutable<EthAddress, Context>,
        recovery: PublicImmutable<EthAddress, Context>,
    }

    #[external("public")]
    #[initializer]
    fn constructor(owner: AztecAddress, ledger: AztecAddress, sweep: EthAddress, recovery: EthAddress) {
        sweep.validate();
        recovery.validate();
        assert(!owner.is_zero() & !ledger.is_zero());
        assert(!sweep.is_zero() & !recovery.is_zero());
        self.storage.owner.initialize(owner);
        self.storage.ledger.initialize(ledger);
        self.storage.sweep.initialize(sweep);
        self.storage.recovery.initialize(recovery);
    }

    #[external("private")]
    fn request_sweep(terms: RelayTerms, salt: Field, run_id: Field, minimum: u128) -> Field {
        assert(self.msg_sender() == self.storage.owner.read());
        self.context.set_expiration_timestamp(terms.deadline);
        let ledger = self.storage.ledger.read();
        let args = run_id.to_be_bytes::<32>().concat((minimum as Field).to_be_bytes::<32>());
        // sweep(bytes32,uint256)
        let payload = RelayPayload::vanilla(self.storage.sweep.read(), 0xb7535bc8, args);
        request_relay(self.context, ledger, terms, salt, payload)
    }

    #[external("private")]
    fn withdraw(salt: Field, amount: u128) {
        assert(self.msg_sender() == self.storage.owner.read());
        let ledger = self.storage.ledger.read();
        let recipient = self.storage.recovery.read();
        self.enqueue(RelayLedger::at(ledger).withdraw(amount, recipient, salt));
    }
}
```

Deploy with the owner's Aztec account, the ledger address, the L1 sweep contract and an L1 recovery address you control. Check that the recovery address can receive and use AZTEC and differs from the vault. The example fixes these addresses at deployment.

The owner chooses the terms. For a public app, enforce your sponsorship limits **in Noir** before calling `request_relay`. `terms.reservation()` is the most that the request can cost. A budget check in the UI only protects the person using that UI.

### 2. Connect

Use `@aztec-labs/aztec.js`, `@aztec-labs/relay-client` and `@aztec-labs/relay-lib` from a matching release, plus `viem`. The wallet should already know your app instance.

Verify the deployment with `aztec relay-contracts verify` and pass the verified manifest JSON to `connect`. `RelayClient.create` checks the networks and ledger, then registers the ledger with the wallet. It doesn’t check L1 bytecode. For a deployment the SDK knows, pass `release` instead of `manifest`.

```ts
import type { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { AztecNode } from '@aztec-labs/aztec.js/node';
import type { Wallet } from '@aztec-labs/aztec.js/wallet';
import { RelayClient, type RelayL1Wallet } from '@aztec-labs/relay-client';
import { parseRelayManifest, serializeRelayDepositRecord, serializeRelayRequestRecord } from '@aztec-labs/relay-lib';
import { encodeFunctionData, parseAbi } from 'viem';

import { SweepAppContract } from './generated/SweepApp.js';

export async function connect(
  node: AztecNode,
  l1Client: RelayL1Wallet,
  wallet: Wallet,
  manifestJson: string,
  appAddress: AztecAddress,
) {
  const manifest = await parseRelayManifest(manifestJson);
  const relay = await RelayClient.create({ node, l1Client, wallet, manifest });
  const app = SweepAppContract.at(appAddress, wallet);
  return { relay, app };
}

type App = Awaited<ReturnType<typeof connect>>;
```

Use a viem client with public actions for `l1Client`. Sending on Ethereum requires an L1 account. Sending on Aztec requires an L2 wallet. You can read either chain without its signer.

### 3. Fund the ledger balance

`fundApp` approves and deposits AZTEC on L1, then delivers the credit on L2. Pass your **L2 app address** and an amount in AZTEC base units. A deposit to the wrong address is irreversible.

```ts
export async function fund(
  { relay, app }: App,
  from: AztecAddress,
  amount: bigint,
  save: (json: string) => Promise<void>,
) {
  const result = await relay.fundApp(app.address, amount, {
    from,
    save: record => save(serializeRelayDepositRecord(record)),
  });
  if (result.status !== 'delivered') {
    throw new Error(`The deposit is ${result.status}. Resume it from its record.`);
  }
  return { balance: result.balance, isFinal: result.isFinal };
}
```

Approvals can cost gas and leave an allowance even if saving fails. `fundApp` waits for `save` before broadcasting the deposit. **Always save the record** so you can resume safely.

**Each call to `fundApp` makes another deposit.** After a failure or a timeout, load the saved record with `await parseRelayDepositRecord(json)` and pass it to `relay.resumeFunding(record, { from })`. That never starts another deposit. If you only have the hash of the L1 transaction, pass `{ txHash }`.

| Status | What it means | What to do |
|---|---|---|
| `delivered` | The app can spend it, whoever delivered it | Keep the record until `isFinal` is true. Until then, an Ethereum reorg can undo the deposit. |
| `deposited` | The vault has it. L2 doesn't have its message yet, or you gave no L2 account | Resume |
| `pending` | No L1 block has the transaction, or a reorg took it out | Resume. With a key, that sends the same signed transaction again. With a browser wallet, check that the wallet still has it. |
| `not-deposited` | It reverted, or another transaction used its nonce. `transactionHash` tells which one. | Deposit again only if `isFinal` is true. A reorg can still bring the first one back. |
| `unknown` | Nobody can tell. `reason` is `nonce-not-confirmed` if the RPC never showed the wallet's transaction, `history-unavailable` if the RPC doesn't have the blocks that would tell, and `contradictory` if the transaction isn't the deposit of the record. | Don't deposit again yet. Look for the transaction in the wallet, and pass its hash as `{ txHash }` to `relay.resumeFunding`, or try another RPC. `candidates` has the transactions that can be the deposit. |

If the vault's allowance is lower than the amount, `fundApp` sets it to exactly the amount. It's never unlimited. An allowance that is enough stays as it is.

With a private key, the record has the signed transaction. **Whoever has the record can send that deposit, and nothing else.**

From the command line, with the L1 account in `PRIVATE_KEY` and any L2 account in `SECRET_KEY`:

```sh
aztec relay fund --app "$APP" --amount 1000 --manifest manifest.json --save deposit.json --dry-run
aztec relay fund --app "$APP" --amount 1000 --manifest manifest.json --save deposit.json
aztec relay fund --resume deposit.json --manifest manifest.json
```

**The CLI takes `--amount` in AZTEC.** Without `--save`, it creates a file in the current directory and prints its name before sending the deposit. Resume with `--resume` and the file or `--deposit-tx` and the L1 transaction hash.

### 4. Quote, simulate and send

Use the same `runId` as the deposit at the sweep contract. Pass `minimum` in that token's base units, in the range of a Noir `u128`. The budget is in AZTEC base units. The one-hour window and target gas are examples for this call.

```ts
export async function requestSweep(
  { relay, app }: App,
  owner: AztecAddress,
  sweep: EthAddress,
  runId: Fr,
  minimum: bigint,
  budget: bigint,
  save: (id: string, json: string) => Promise<void>,
) {
  const calldata = encodeFunctionData({
    abi: parseAbi(['function sweep(bytes32 runId, uint256 minimum)']),
    functionName: 'sweep',
    args: [runId.toString(), minimum],
  });
  const request = await relay.buildVanillaRequest(
    app.address,
    { target: sweep, calldata },
    { targetGas: 350_000, validForS: 3_600, maxCost: budget },
  );
  const { id, salt, noirTerms, costs } = request;
  const call = app.methods.request_sweep(noirTerms, salt, runId, minimum);
  const record = await relay.sendRequest(request, call, {
    from: owner,
    save: draftOrRecord => save(id.toString(), serializeRelayRequestRecord(draftOrRecord)),
  });
  return { record, costs };
}
```

To show a price before there is a request, call `relay.quoteExecution({ targetGas, fixedArgsLength, validForS })`. The length is in bytes, without the selector: 64 for this call. It returns the offer, the costs, the gas limit and the prices that they assume, and needs no wallet. Give it your limits to know [which ones the offer is above](#price-the-request-and-set-deadlines).

`buildVanillaRequest` gets the L1 prices from the node, or from L1 if the node doesn't know them, and offers enough gas payment for them to double. [You can set any of the terms yourself](#price-the-request-and-set-deadlines). `costs.reserved` is what the ledger takes, and `costs.expected` is what the request is likely to cost. If the reservation is over `maxCost`, it fails and says both numbers. For the other kinds of requests, use `relay.buildRequest` with any [builder](#pick-a-builder).

`sendRequest` checks three things before sending.

- The quote is at most 10 minutes old and the deadlines are still ahead, measured at the L2 block the wallet uses. Restored drafts lack a quote timestamp, so the SDK skips the age check for them.
- The app can cover the reservation.
- The simulated function returns the expected request ID. If it returns more data, supply `getRequestId` to extract the ID.

The simulation doesn't run the Ethereum target.

For example, with a cap of `10^12` AZTEC base units per gas, this SDK calculates a total limit of 546,240 gas. Add a 1 AZTEC tip and the ledger reserves **1.54624 AZTEC**. If the execution earns 0.3 AZTEC for gas plus the tip, settlement returns 0.24624 AZTEC.

### 5. Confirm what happened

`sendRequest` returns before the inclusion of the L2 transaction. It calls `save` twice: with a draft before it proves the transaction, and with the full record once it has the hash. Keep the last one under the request ID.

If the process stops in between, load the draft with `parseRelayRequestDraft`. `relay.findRequestById(draft)` finds the record if L2 has the request, whatever transaction made it:

- `found`: save the `record` and go on.
- `not-found`: no block has it, but the transaction can still be on its way. Send **the same draft** again. The ledger never issues the same request twice, so you never pay twice for the call. If both transactions get to a block, you pay the L2 fee of both. A new quote is another request, and both can be charged.
- `history-unavailable`: L2 has the request, and this node lost its transaction. Ask another node, and don't send it again.

```ts
import type { RelayRequestRecord } from '@aztec-labs/relay-lib';

export async function follow(
  { relay }: App,
  record: RelayRequestRecord,
  save: (id: string, json: string) => Promise<void>,
) {
  const result = await relay.waitForExecution(record, { timeoutS: 1_800 });
  await save(result.status.requestId.toString(), serializeRelayRequestRecord(result.record));
  return result;
}
```

| Outcome | What it means |
|---|---|
| `executed` | A relayer made the call. `status.execution` has the gas payment. |
| `expired` | Nobody made the call in time. [Recover the funds](#settle-and-recover-unused-funds). |
| `not-issued` | The transaction didn’t issue this request. If `status.inclusion.isReverted` is false, check the record against the transaction. |
| `no-execution` | The request only rewards a proof, and a block has it. There's no call to wait for. `status.latency` tells whether the reward was earned. |
| `timed-out` | None of these yet. Call it again. |

`relay.getRequestStatus(record)` reads the same status once. It tells inclusion, proof, execution, latency tip and settlement apart. A part that nobody can tell from the RPCs is `unknown`, with a reason, and says nothing about the others. If you lost the records, `relay.findRequestsByTxHash(txHash)` finds those of an L2 transaction, without their payloads.

On Ethereum, also check the sweep contract's `Swept` event or `getRun(runId)`. Someone can sweep directly, so the recipient may already have the tokens even if the relay request expires.

Keep the latest record through settlement and credit delivery. The wallet may have replaced the transaction. [Recover unused funds](#settle-and-recover-unused-funds) even if the sweep never happens.

`relay.getAppBalance(app.address, { requests })` shows where the AZTEC of your app is: what it can spend, what waits in the vault, what is on its way to L2, and what the given requests still hold.

## Request types and target interfaces

A request has two parts. The **core** identifies the paying app, a request salt, a payload hash and two packed words of payment terms. The **payload** describes an Ethereum call. A proof-only request has no payload and a zero payload hash.

The request ID commits to the core and its deployment domain (L1 chain ID, rollup version, ledger and vault). The ledger rejects a repeated ID. The SDK handles packing and hashing. Use `relayTermsToNoir` to pass the terms to your contract.

### Pick a builder

| Builder in `@aztec-labs/relay-lib` | What you supply | What the relayer adds |
|---|---|---|
| `buildVanillaRequest` | Target, encoded call and optional message references | Outbox witnesses for the referenced messages, if any |
| `buildResolverRequest` | Call, L1 resolver address and `maxArgsLen` | Bytes returned by the resolver, plus any witnesses |
| `buildHttpRequest` | Call, HTTPS URL and `maxArgsLen` | Bytes from your server, plus any witnesses |
| `buildOxideRequest` | Oxide withdrawal, its message and the portal's fleet URL | The witness and the fleet signature for the withdrawal adapter |
| `buildFinalizeWithdrawalRequest` | A withdrawal from the relay ledger and, if earlier, its source transaction | The withdrawal witness for the vault. This is a vanilla execution. |
| `buildProofRequest` | A positive `latencyTip` and a `latencyDeadline` | No call. The prover publishes a proof covering the request. |

For an execution, call `request_relay` from Noir. Build its payload with the constructor for that kind of call, `RelayPayload::vanilla`, `exit`, `with_resolver` or `with_server`, and the same values. They set the type and the flags. If you've already assembled a typed payload in TypeScript, `buildExecutionRequest` is the general builder. Use Noir's `request_encoded_relay` only when you need the lower-level form. Derive the hash and the encoded fields from the same constrained payload inside your contract.

For proof only, call `request_proof(self.context, ledger, salt, latency_tip, latency_deadline)` in the transaction you want proven. Issuing it later moves the reward to the later transaction. To offer both rewards for one request, set both latency fields on the execution itself.

### Define the Ethereum function

The executor calls a contract with zero ETH. The target sees the executor as `msg.sender`. Success means the call returned without reverting. **Revert if the intended action didn't happen.** Returning `false` still counts as a successful execution.

Keep all fixed arguments first. When the executor supplies data, reserve the final ABI argument for it. In TypeScript, encode an empty placeholder. The Noir constructors only take the arguments before it, as ABI words of 32 bytes, and add its offset themselves. If one of your own arguments has a dynamic type, such as `bytes` or an array, fill in the fields of `RelayPayload` instead: `fixed_args` then has every offset, and leaves the last tail for the executor.

| Extra data | Last Solidity argument | Placeholder in viem |
|---|---|---|
| None | No extra argument | Omit it |
| Messages | `OutboxWitness[]` | `[]` |
| Resolved bytes | `bytes` | `'0x'` |
| Both | One `RelayInputs` tuple | `{ witnesses: [], relayerResolvedArgs: '0x' }` |

A witness contains `epoch`, `numCheckpointsInEpoch` and `leafIndex` as `uint256` values, followed by a `bytes32[] path`. The tuple contains `OutboxWitness[] witnesses` and `bytes relayerResolvedArgs` in that order.

### Decide what has to be proven

| What Ethereum must know | What your app should do |
|---|---|
| Anyone may do the action | Use a plain call like the sweep. No proof flag is needed. |
| A bridge authorized a particular exit | Reference the bridge message. The portal must reconstruct and consume it in the Outbox as part of the payout. |
| This specific Aztec app authorized the request | Set `requireProven: true` and `exposeContext: true`. The target must check that its caller is the trusted executor and that `getProvenApp()` returns the expected app. |
| Both the bridge message and this request must be proven | Combine the two checks. The messages can come from different transactions. |

`requireProven` makes the executor verify the ledger's payment message before calling the target. It leaves that message for the vault to consume at settlement. `exposeContext` alone just makes the request readable during the call. An unproven app field is no evidence of authorization.

In Noir, set both on the payload of a constructor with `payload.flags |= REQUIRE_PROVEN_FLAG | EXPOSE_CONTEXT_FLAG`. The other flags, `WITNESSES_FLAG` and `RESOLVED_ARGS_FLAG`, are already right. Match the TypeScript builder on both sides.

## Price the request and set deadlines

Quote fees and tips in AZTEC base units (`1 AZTEC = 10^18` base units). Gas prices are AZTEC base units per unit of Ethereum gas. The relayer spends ETH. The executor uses the rollup's ETH price for AZTEC to calculate reimbursement.

`relay.buildVanillaRequest` and `relay.buildRequest` read the current prices and suggest the caps and the tip:

- `maxAztecPerGas` and `maxPriorityAztecPerGas` are twice the current execution prices. The execution priority fee is the higher of the L1 RPC suggestion (`eth_maxPriorityFeePerGas`) and the median of recent per-block rewards from `eth_feeHistory` (25th percentile over the last 8 blocks by default, including zero rewards, falling back to the RPC suggestion if fee history fails or is unusable). You can customize the percentile and block count with the `priorityFee` option on `RelayClient.create` or on each quote/build call. The Ethereum base fee can double in about six full blocks. The priority fee has no such limit. A higher cap lets a request wait through a busier market, but holds more of your balance until settlement. You only pay the actual price.
- `relayTip` pays for the settlement, which the gas payment doesn't cover, and 25% more. The settlement counts as 230,000 gas at the price that relayers wait for: a low base fee of the last day plus the raw L1 RPC priority fee suggestion (`settlementPriorityFee`), and at most 20 gwei. If nobody knows that low base fee, it's the current one. Then the tip is raised so that this is what the protocol fee leaves of it, with the fee at the execution deadline. If the fee takes the whole tip, no tip is enough, and the quote fails until you choose one.

For example, with a low base fee and a priority fee that add up to 3 gwei, no protocol fee and 0.001 ETH per AZTEC, the settlement is 0.00069 ETH and the tip is 0.8625 AZTEC. `tipMarkupBps` changes the 25%, which is `2500`.

**If you set a price cap under the current price**, the suggested tip also pays for the gas that the cap doesn't cover, for all the gas of the request. A latency tip doesn't change the relay tip. You always choose it yourself.

These are suggestions. No relayer has to accept them, and a quote doesn't guarantee an execution. You can give any of the terms yourself.

**The SDK never lowers an offer to fit your budget.** If your app sponsors requests, give the SDK the limits that your contract enforces. Then the quote has the ones that the offer is above in `exceeded`, with both numbers, and you can choose a lower offer or not sponsor the call. `buildVanillaRequest` and `buildRequest` take the same `limits`, and throw a `RelayBudgetError` with that list:

```ts
import type { RelayLimits } from '@aztec-labs/relay-lib';

export async function quoteSponsoredSweep({ relay }: App, limits: RelayLimits, maxCost: bigint) {
  const call = { targetGas: 350_000, fixedArgsLength: 64, validForS: 3_600 };
  const { offer, costs, exceeded } = await relay.quoteExecution({ ...call, limits, maxCost });
  return { offer, costs, isSponsored: exceeded.length === 0 };
}
```

**Maximum reservation = `maxTotalGasLimit × maxAztecPerGas + relayTip + latencyTip`.** A proof-only request reserves just the latency tip.

| Term | How to choose it |
|---|---|
| `targetGas` | Measure the gas your target needs with realistic inputs. For executor 0 the builder adds the executor's worst-case overhead to get `maxTotalGasLimit`. |
| `executionAuthorityId` | Use the initial executor (0) through `targetGas`. An explicit authority and total limit require an executor you trust and operators who support it. |
| `maxAztecPerGas` | Cap the total gas price you're willing to reimburse. A low cap can leave the request waiting for cheaper gas. |
| `maxPriorityAztecPerGas` | Cap the priority portion within the total price. It doesn't add to the total cap. |
| `relayTip` | Reward a successful call. Leave room for the operator's settlement gas, which the executor doesn't reimburse. The first request of an app or for a payee costs more to settle than the suggestion counts. |
| `deadline` | Last L1 second for execution. Set it after the L2 anchor timestamp and at most seven days later. Allow time for inclusion, any required proof and execution. |
| `latencyTip` and `latencyDeadline` | Set both to zero to skip the reward. Otherwise give a positive tip and a deadline after the anchor, at most 24 hours later. |
| `maxArgsLen` | Maximum ABI argument bytes including offsets, padding, witnesses and resolved data. Exclude the four-byte selector. Limit it to 65,536. |

Use whole Unix seconds. The anchor is the L2 block the wallet builds on. The ledger compares deadlines with that block's timestamp. An old transaction could otherwise be included too late to be useful. Set `set_expiration_timestamp` in Noir to bound inclusion.

Both deadlines are inclusive and independent. The proof reward depends on when the vault first observes coverage of the request's checkpoint. A proof can land without a timely observation. A regular proof can qualify if it arrives and is observed in time.

| Outcome | What the app spends from the reservation |
|---|---|
| Call succeeds and proof earns a tip | Actual gas payment and both tips |
| Call succeeds and proof misses its deadline | Actual gas payment and relay tip |
| No successful call, proof earns a tip | Latency tip only |
| Neither earns payment | Nothing after recovery. The L2 transaction fee still applies. |

Any protocol fee comes out of the earned tip at the rate for that tip's deadline. It doesn't increase the reservation. Use `computeMaxCost` before authorizing, `computeExpectedGasPayment` for an estimate and `computeCost` to reconcile the settlement.

## Build an exit with a unique message

Suppose a user withdraws 10 tokens to the same recipient twice. You need two distinct authorizations. If you retry the first exit, you still want only two payouts.

**Give the withdrawal and the relay request separate identities.** A fresh relay request salt distinguishes fee offers. Only a unique message lets the portal tell two withdrawals apart.

1. Generate a fresh withdrawal nonce. Bind it to the operation, token, amount and recipient in the message content. Enforce uniqueness on L2, for example by emitting a nullifier for the withdrawal ID. Apply the same encoding in the portal.
2. Send the message to the portal once. Reference it with `MessageReference::from_message` in Noir, and compute its leaf hash with `computeL2ToL1MessageHash` from `@aztec-labs/stdlib/hash` in TypeScript. Use the actual sending contract, portal, content, rollup version and chain ID. A bridge can be the sender while another contract pays for the relay.
3. Reference that leaf in the request. The relayer supplies a membership proof, or **witness**, for each reference in order.
4. Have the portal reconstruct the expected message and call `Outbox.consume` in the same transaction that releases the funds. Revert if consumption or payment fails. The executor doesn't consume your application's messages.

Here's the Noir side in the SDK's `RelayScenarioApp`, whose bridge sends the message with `content`. The app that pays doesn't have to be the sender.

```noir
let message = MessageReference::from_message(
    config.bridge,
    config.target,
    content,
    self.context.version(),
    self.context.chain_id(),
);
let args = salt.to_be_bytes::<32>().concat((amount as Field).to_be_bytes::<32>());
// exit(bytes32,uint256,(uint256,uint256,uint256,bytes32[])[])
let payload = RelayPayload::exit(config.target, 0x22befe41, args, [message]);
```

Use the same salt, amount and message hash in TypeScript. Here the first request uses the withdrawal nonce as `context.salt`. A retry changes only the request salt and offer.

```ts
import { type ExecutionTerms, type RelayRequestContext, buildVanillaRequest } from '@aztec-labs/relay-lib';

export function buildExit(
  context: RelayRequestContext,
  portal: EthAddress,
  amount: bigint,
  messageHash: Fr,
  terms: ExecutionTerms,
) {
  const calldata = encodeFunctionData({
    abi: parseAbi([
      'struct OutboxWitness { uint256 epoch; uint256 numCheckpointsInEpoch; uint256 leafIndex; bytes32[] path; }',
      'function exit(bytes32 salt, uint256 amount, OutboxWitness[] witnesses)',
    ]),
    functionName: 'exit',
    args: [context.salt.toString(), amount, []],
  });
  return buildVanillaRequest(context, { target: portal, calldata, messages: [{ hash: messageHash }] }, terms);
}
```

Use `{ hash }` for a message in the request transaction and `{ hash, txHash }` for an earlier one. Supply the zero-based `index` among **all** messages of that transaction if the hash occurs more than once. In Noir, that's `message.in_tx(tx_hash)` and `message.at_index(index)`. The payload commits to the ordered hashes. The transaction hash and index help locate them. They cannot make identical withdrawals unique.

The encoded payload must fit a ledger bucket of up to 2,048 fields. This limit applies to data you publish, independently of the final call’s argument limit. One request can reference up to eight messages. One L2 transaction can emit eight total, including one payment message per request and one message per ledger withdrawal. With a single request, at most seven other messages can originate in that transaction.

## Retries and cancellations

**An issued v1 request can't be cancelled or replaced.** Its deadline stops new executions. It doesn't undo a successful call, cancel the underlying withdrawal or stop a previously earned reward from being settled.

| What happened | What to do |
|---|---|
| The wallet timed out | Check the L2 transaction and the target's state before resending. Early execution may already have happened. |
| An L1 attempt reverted | A relayer can try the same request again until its deadline. There's no second reservation for another attempt at the same ID. |
| An exit still needs execution and the offer is too low | Offer a new request for the original message. Keep the withdrawal nonce. Use a new request salt. |
| A call without messages still needs execution | Check the target first. Only make a new request if repeating the action is safe. `buildRetryRequest` rejects this case. |
| The exit is already paid | Stop offering new requests. Track every existing request until settlement and recover its unused funds. |

### Increase the offer on an exit

Use a saved **exit** record here. The first example's sweep has no message. Replace the illustrative target gas with the gas your portal needs.

```ts
import { buildRetryRequest, computeMaxCost, parseRelayRequestRecord } from '@aztec-labs/relay-lib';

type Offer = {
  maxAztecPerGas: bigint;
  maxPriorityAztecPerGas: bigint;
  relayTip: bigint;
  budget: bigint;
};

export function retryExit(originalExitJson: string, anchorTimestamp: bigint, offer: Offer) {
  const record = parseRelayRequestRecord(originalExitJson);
  const retry = buildRetryRequest(
    record,
    { salt: Fr.random(), anchorTimestamp },
    {
      targetGas: 400_000,
      maxAztecPerGas: offer.maxAztecPerGas,
      maxPriorityAztecPerGas: offer.maxPriorityAztecPerGas,
      relayTip: offer.relayTip,
      deadline: anchorTimestamp + 86_400n,
    },
  );
  if (computeMaxCost(retry.terms).total > offer.budget) {
    throw new Error('Over budget');
  }
  return retry;
}
```

The helper only builds a new offer. Your app needs a separate Noir entry point that authorizes the new terms and references the original transaction. **Do not burn tokens or send the withdrawal message again.** Use `retry.core.salt`, `relayTermsToNoir(retry.terms)` and the references in `retry.payload.messages`, including each source transaction hash, which `in_tx` takes in Noir. Save a new record with the new L2 transaction hash.

The helper keeps `maxArgsLen` unless you override it. Supply the other terms again, including any new latency offer. That offer rewards coverage of the retry transaction.

You can retry before expiry. Both requests then reserve funds, and either can win, even the cheaper one. With a unique, single-use message, the other call must revert. Settle it after its own deadline. If both offers included latency tips, budget for both tips.

## Supply arguments at execution time

Use fixed arguments whenever you can. When you need fresh data, such as a signed quote, put the user's constraints in the fixed arguments and let the relayer fetch the quote. The request commits to the lookup instructions. **The target must validate the returned bytes.** Check the signer, intended action, amount, recipient and expiry as appropriate.

### App server

Pass an absolute HTTPS URL to `buildHttpRequest`. Use a DNS hostname on port 443 with no embedded credentials. The URL is public. Set `maxArgsLen` for the full ABI encoding, including the largest response you accept.

Relayers POST the JSON produced by `encodeServerRequest`. It includes the payload, request context and referenced messages with their witnesses. Integers wider than 40 bits use decimal strings. Return HTTP 200, content type `application/json` and a JSON object such as `{"data":"0xabcd"}`. Return the raw bytes in hex. The executor supplies the ABI wrapper.

Several relayers may ask more than once. A request can arrive before its proof reaches Ethereum. Witnesses or block references can change after a reorg. If you need a proven message, check its witness against the Outbox root on L1. While you wait, return 425 or 503 and, if possible, `Retry-After`. Keep lookups free of side effects. Cache by every input that affects the answer.

### L1 resolver and Oxide

An L1 resolver implements `IRelayResolver.resolveRelayRequestExtraArgs`. It can return bytes directly or use an ERC-3668 `OffchainLookup` callback. For v1 the lookup's `sender` must be the resolver, and `callData` must match the full original resolver call, including on subsequent lookups. Gateways follow the same HTTPS restrictions. Check that operators support both the resolver and any gateways it uses.

For Oxide, use `buildOxideRequest` with the exact portal withdrawal, matching message and the portal's fleet URL. The builder can't verify that the fleet belongs to the portal or that the message authorizes that withdrawal.

## Settle and recover unused funds

Operators have a reason to settle winning requests. **Your app may be the only party with a reason to settle an expired one.** Run a recovery job or provide a wallet action. Anyone can submit the L1 calls and pay their gas in ETH.

Settling adds what the request didn't use to the app's credits in the vault. A push sends those credits to L2, and a delivery adds them to the balance. `relay.recoverFunds` does all three, from the records you saved.

### Recover with the SDK

```ts
import type { FundsRecovery } from '@aztec-labs/relay-client';
import { parseRelayRequestRecord } from '@aztec-labs/relay-lib';

export async function recover(
  { relay, app }: App,
  from: AztecAddress,
  savedRequests: string[],
  confirm: (preview: FundsRecovery) => Promise<boolean>,
) {
  const requests = savedRequests.map(parseRelayRequestRecord);
  const preview = await relay.recoverFunds(app.address, { requests, dryRun: true });
  if (await confirm(preview)) {
    return relay.recoverFunds(app.address, { requests, from });
  }
}
```

Show the dry run before asking for confirmation. `estimate.recovered` includes credits already in transit, in AZTEC base units. `estimate.cost` covers L1 gas in wei. Compare the additional refund with gas in a common currency and allow for L2 delivery fees.

**Calling it again never pays anything twice.** The vault settles each request once, and the ledger takes each credit once. It can cost gas again if an earlier transaction was sent and you don't know what became of it. After a failure, a timeout or a race with somebody else, a new call goes on with what is left.

`settlements` has one result for each request:

| Status | What it means | What to do |
|---|---|---|
| `ready` | The dry run could settle it | Review the estimated cost |
| `settled` | This call settled it. `credit` is what the vault owes the app for it. | Drop the record once that L1 block is final |
| `already-settled` | A relayer or an earlier call did | The same |
| `waiting` | `not-included`, `not-proven`, `not-executed` or `latency-tip` | Retry later. Even after expiry, settlement needs proof of the request and a decision on any latency tip. |
| `not-issued` | This transaction didn’t issue the request | Check `getRequestStatus` and reconcile by ID with `findRequestById`. Keep the record until the transaction is proven. |
| `unknown` | The RPCs can't tell, for a `reason` | Check them, and try again |
| `failed` | It could not be settled, for a `cause`, such as an account without ETH | Fix that, and try again |

`credits.delivered` is what reached the balance of the app in this call, and `credits.waiting` is what's still on its way. **Don't match a credit to a request:** one push sends what's left of all the settled requests of the app, whoever settled them.

To do one part only, use `relay.settle(records)`, which takes requests of any app, or `relay.recoverCredits(app.address, { from })`. To send the calls with another tool, build them with `buildSettlementItem`, `encodeSettle` and `encodePushCredits`. One request that is settled or not ready reverts the whole batch.

Show each outcome separately. Check the target contract for the user’s payout, `relay.getRequestStatus` for relay settlement and `relay.getAppBalance` for spendable funds.

### Recover with the CLI

`aztec relay` does the same for the person who operates the app. Set `ETHEREUM_HOSTS` and `AZTEC_NODE_URL` to endpoints for that deployment, and keep the `.json` files of the requests, and nothing else, in one directory.

```sh
aztec relay balance --app "$APP" --manifest manifest.json --requests ./requests
aztec relay status --request requests/1.json --manifest manifest.json
aztec relay recover-funds --app "$APP" --manifest manifest.json --requests ./requests --dry-run
aztec relay recover-funds --app "$APP" --manifest manifest.json --requests ./requests
```

The last one needs an L1 account with ETH, in `PRIVATE_KEY` or `MNEMONIC`, and any L2 account in `SECRET_KEY` to deliver the credits. The app doesn't have to know either. `aztec relay settle` and `aztec relay recover-credits` do one part. For a deployment that your release knows, pass `--vault` or nothing instead of `--manifest`: the files of the requests name their deployment.

For scripts, `--json` prints the result with amounts in base units. The exit code is 2 if something has to wait. `aztec relay --help` lists the others.

## Withdraw your app's remaining AZTEC

This is the app's relay budget. A user's bridge withdrawal follows the bridge's own rules.

Only the app can initiate a ledger withdrawal. It can withdraw any available amount, including the entire balance, but can't touch reservations. The ledger debits it immediately. Once issued, the withdrawal has no cancellation or expiry. The recipient is fixed.

For the sample app, use the recovery address from its constructor and a fresh `Fr.random()` salt. Save the withdrawal details before sending and persist the returned JSON as `withdrawal.json` as soon as you have the hash. Track the hash that actually gets included.

```ts
import { NO_WAIT } from '@aztec-labs/aztec.js/contracts';
import { assertWithdrawal, createRelayWithdrawalRecord, serializeRelayWithdrawalRecord } from '@aztec-labs/relay-lib';

export async function withdraw(
  { relay: { deployment }, app }: App,
  owner: AztecAddress,
  recovery: EthAddress,
  amount: bigint,
  salt: Fr,
) {
  const withdrawal = { app: app.address, salt, amount, recipient: recovery };
  assertWithdrawal(withdrawal, deployment);
  const { txHash } = await app.methods.withdraw(salt, amount).send({ from: owner, wait: NO_WAIT });
  return serializeRelayWithdrawalRecord(createRelayWithdrawalRecord(deployment, withdrawal, txHash));
}
```

### Finish with the SDK

`finalizeWithdrawal` sends one transaction at most, once the withdrawal is ready. The L1 account of the client pays the gas in ETH, and the recipient gets the AZTEC. It's safe to call again.

```ts
import { parseRelayWithdrawalRecord } from '@aztec-labs/relay-lib';

export function finalize({ relay }: App, json: string) {
  return relay.finalizeWithdrawal(parseRelayWithdrawalRecord(json));
}
```

To sign with another account, read `relay.getWithdrawalStatus(record)`. When it's `ready`, `status.call` has the `chainId`, `to`, `data` and `value` of the unsigned Ethereum call. Verify the network and recipient, and simulate it before you send it. `getWithdrawalStatus` of `@aztec-labs/relay-lib/client` does the same with just a viem client and a node.

| SDK status | What to do |
|---|---|
| `waiting` | Wait for L2 inclusion or for a proof covering the withdrawal. |
| `ready` | Check again just before signing. Someone else may finish first. |
| `finalized` | The vault paid as of the reported L1 block. Keep the record until that block is final. |
| `mismatch` | Check the L2 receipt and compare the saved fields with `WithdrawalRequested`. |
| `unknown` | Check node sync, RPCs and transaction history. Don't assume the withdrawal failed. Use `describeWithdrawalStatus` for display. |

### Finish with the CLI

Use the saved withdrawal record. The CLI expects `serializeRelayWithdrawalRecord` output. Set `L1_RPC_URL` and `NODE_URL` to endpoints for that deployment. Start with the read-only commands.

```sh
aztec relay-withdrawals status --l1-rpc-urls "$L1_RPC_URL" --node-url "$NODE_URL" --withdrawal withdrawal.json
aztec relay-withdrawals prepare --l1-rpc-urls "$L1_RPC_URL" --node-url "$NODE_URL" --withdrawal withdrawal.json
```

`prepare` prints a call for a separate signer. To have the CLI simulate and send it, configure the L1 signer and run the following command. The sender pays ETH for gas and receives no relay reward.

```sh
aztec relay-withdrawals finalize --l1-rpc-urls "$L1_RPC_URL" --node-url "$NODE_URL" --withdrawal withdrawal.json
```

If the file is missing, recover the app, salt, amount and recipient from `WithdrawalRequested` on L2. Keep the original deployment and transaction hash. The vault emits `WithdrawalFinalized` with the withdrawal ID. You still need a node with the relevant transaction effects to prove an unpaid withdrawal.

### Pay a relayer to finish instead

Use `buildFinalizeWithdrawalRequest` and authorize the call in Noir with `withdrawal.finalization_payload(deployment)` on a `RelayWithdrawal`. You can do this in the withdrawal transaction or later. Keep enough on the ledger for the withdrawal **plus** the relay reservation.

For a complete shutdown, stop issuing requests, settle outstanding ones, deliver pending credits, then withdraw everything and finalize directly. Paying a relayer from that last balance would require leaving funds behind and could generate another refund.

## Griefing risks and safeguards

| Risk to your app | Safeguard |
|---|---|
| Users tie up your budget with requests that can't execute | Restrict who can spend. Bind sponsorship to a real app action. Cap the reservation, deadline and total outstanding amount per user. Enforce these rules in the contract. |
| A call succeeds on Ethereum even though the L2 transaction disappears | Allow early execution only for actions safe to perform independently. Require proven authorization for anything else. A reorg on one chain doesn't reverse a transaction on the other. |
| Two offers pay for the same action | Give each action a unique ID. Consume its message or mark the action complete atomically with the effect. Revert on duplicates. |
| A caller supplies unexpected target data | Fix or validate the ledger, target, selector, message contents and handler in Noir. Check resolved data on L1. The ledger checks the payment terms. Your app has to check the call. |
| Someone delivers a credit or finalizes a withdrawal first | Read the resulting state. Keep permissionless recovery calls separate from unrelated operations so losing the race doesn't revert an entire batch. |
| Proof or settlement costs more than the app expected | Budget for both rewards, each live retry and L2 fees. Bound gas and tips. Account for the ETH needed to recover small refunds. |
| Request data exposes user information | Treat fixed arguments, message references, URLs and credits as public. Keep secrets and personal data out of the payload. Private issuance still publishes the debit and payload. |
| Operators skip an unsupported request | Test the exact deployment, handler, target gas and maximum argument size. Provide a direct completion path and show the user when to use it. |

## Before you launch

- Compare the SDK request ID with the Noir result and the issued L2 event. Test both an authorized owner and a denied caller.
- Run two equal withdrawals to one recipient. Retry one while its first offer is live. Confirm two payouts in total and reconcile every reservation.
- Test a target revert, a missed proof deadline and an unserved request. Recover the unused balance without help from a relayer.
- Try a direct payout while a request is live. Show the payout once in your UI, even when someone else finalizes it.
- Restore the app from saved records. Run `aztec relay recover-funds --dry-run` on them. Finish a withdrawal with the CLI and confirm the recipient received the exact amount.

### SDK examples and interfaces

The examples follow the [relay SDK](../../relay-lib/README.md) and its [request builders](../../relay-lib/src/builders.ts). For the sweep and other kinds of requests, see the [Noir app](../../../noir-projects/noir-contracts/contracts/test/relay_scenario_app_contract/src/main.nr), [TypeScript calls](../../relay-testing/src/requests.ts) and [Ethereum target](../../../l1-contracts/src/relay/testing/RelayTestSweep.sol).

For exits and recovery, see [the ledger](../../../noir-projects/noir-contracts/contracts/relay/relay_ledger_contract/src/main.nr), [the vault interface](../../../l1-contracts/src/relay/interfaces/IRelayVault.sol), [the execution context](../../../l1-contracts/src/relay/interfaces/IRelayExecutionContext.sol) and [lookup examples](../../relay-lib/fixtures/v1/lookups.json).
