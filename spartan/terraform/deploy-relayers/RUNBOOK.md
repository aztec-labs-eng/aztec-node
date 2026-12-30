# Runbook: testing the relayers on Sepolia and mainnet

This takes two relayers from nothing to a finished experiment, and back to nothing. Read the [README](./README.md) first. Do all of it on Sepolia, and decide [if mainnet goes ahead](#8-go-or-no-go) with that evidence.

**This document does not authorize anything.** Steps marked **LIVE** spend funds, send transactions or change a cluster. Each one needs an approval, in writing, from whoever owns the budget and the environment. The approval says:

| | |
|---|---|
| Network | Sepolia or mainnet. One never covers the other |
| Window | First and last time at which anything can run, in UTC. `STOP_TIME` is inside it |
| Budget | The most ETH, AZTEC and compute that can be spent, and the most that can be [in flight](#1-prepare) |
| People | Who runs it, who can stop it, who verifies zero workers at `STOP_TIME`, and who drains the queues, reconciles the funds and retires the remaining services |
| Keys | On mainnet, in which cluster and GCP project they can be. The module uses the shared `aztec-gke-public`, whose administrators can read them. If that is not accepted, change it before anything else |
| Scope | The profiles and the scenarios |

If something is not covered, or changes on the way, stop and ask again. Steps marked **READ** only read, but still use credentials.

Set these for the commands below:

```bash
export ENV=sepolia                       # or mainnet
export NS=relayers-$ENV
export IMAGE=aztecprotocol/aztec:<tag>   # the same exact tag for everything
export DIR=spartan/terraform/deploy-relayers/environments/$ENV
kubectl config use-context gke_testnet-440309_us-west1-a_aztec-gke-public
```

`aztec` is the CLI of that same image. Do not mix releases: the address of the ledger depends on the exact bytecode.

## 1. Prepare

Nothing here is live, other than creating the secrets.

1. **Choose the image**, of the release line of the target rollup, and check that it has all that this document uses. **Without any of these, stop here**: the funds could go in and not come out.

   ```bash
   in_image() { docker run --rm --entrypoint bash $IMAGE -c "cd /usr/src/yarn-project && $1" > /dev/null && echo "ok: $2" || echo "MISSING: $2"; }
   in_image 'test -f relay-testing/dest/server/start.js' 'HTTPS service'
   in_image 'node aztec/dest/bin/index.js relay-test --help | grep "aztec relay-test"' 'aztec relay-test'
   in_image 'node aztec/dest/bin/index.js relay-test wave --help | grep -q -- --send-until' 'named waves and cutoff'
   in_image 'grep -q RELAYER_MODE relayer/dest/config.js' 'modes of the relayer'
   in_image 'grep -q RELAYER_MAX_IN_FLIGHT_WEI relayer/dest/config.js' 'limit of what is in flight'
   in_image 'grep -q L1_BUILDER_IDS ethereum/dest/private_bundles/builder_settings.js' 'list of L1 builders, for bundled'
   in_image 'grep -q PROVER_NODE_FULL_PROOF_PUBLIC_AFTER_BLOCKS prover-node/dest/config.js' 'another bundle after one that misses, for bundled'
   in_image 'grep -q PROVER_NODE_FAST_PROOF_ROUTE prover-node/dest/config.js' 'route of the proofs that tips pay for'
   in_image 'grep -q RELAYER_PRIVATE_RPC_DELEGATE_REFUNDS relayer/dest/config.js' 'refunds of Flashbots for the payee'
   in_image 'grep -q RELAYER_PRIVATE_RPC_MAX_BLOCKS relayer/dest/config.js' 'private executions for several blocks'
   in_image 'grep -q getPendingCollection stdlib/dest/interfaces/relayer.js' 'relayer_getPendingCollection'
   in_image 'grep -q collectPending stdlib/dest/interfaces/relayer.js' 'relayer_collectPending'
   ```

   Without the command, `relay-test --help` prints the help of `aztec` and does not fail, so look for its own.
2. **Choose the rollup.** Write down its address, its version, the registry and the governance, from a source other than the release. On Sepolia it is the v6 rollup, which may not be the canonical one of the registry.
3. **Check the L1 RPC.** It needs `eth_simulateV1` and `eth_feeHistory`, with 7,168 blocks of history.
4. **Create the accounts**, with two new mnemonics, one for each operator, and separate keys for the others. Never reuse them on the other network.

   | Account | Mnemonic | Index | Pays for | Receives | Funds, and when |
   |---|---|---|---|---|---|
   | Deployer | Its own key | | The relay contracts on L1 | Nothing | ETH, before [step 2](#2-deploy-the-contracts) |
   | Requester on L1 | Its own key | | The bridge to L2, the test contracts and deposits, the withdrawals on L1 | Withdrawals, test tokens | ETH and AZTEC, before step 2 |
   | Requester on L2 | Its own key | | Its own account, the claims of Fee Juice, the apps, the requests | Nothing | Fee Juice, from the requester on L1, in step 2 |
   | Payer of the ledger, on L2 | Its own key | | The ledger | Nothing | Fee Juice, from the requester on L1, in step 2 |
   | Relayer publishers of A | A | 10, 11 | Executions, settlements and collections of A. The last two also with the mode `collect` | Nothing | ETH, after [step 5](#5-before-you-fund-the-operators) |
   | Payee of A | A | 20 | Sending back what it holds | AZTEC of its executions. On mainnet, also ETH of the refunds of Flashbots and BuilderNet, if they pay any | ETH, only [at the end](#7-drain-recover-the-funds-and-shut-down) |
   | Prover publishers of B, in all the profiles | B | 1, 2, 3 | Proofs | Nothing | ETH, after step 5 |
   | Relayer publishers of B | B | 10, 11 | As those of A, for B | Nothing | ETH, after step 5 |
   | Payee of B | B | 20 | Sending back what it holds | The same | ETH, only at the end |
   | Prover ID of B | B | 0 | Sending back what it holds | **AZTEC of the tips for proofs**, and rewards of the rollup | ETH, only at the end |
   | Signer of the bundles, only on mainnet | Its own key | | Nothing | Nothing. The refunds of BuilderNet go to the payee of B | Never |

   The payees and the prover ID have to be those indices. A node does not start with others, since what is paid to an address of nobody is lost.

   Print the address of an index with `cast wallet address --mnemonic-index <index> --mnemonic <file>`, on a machine that you trust.
5. **LIVE: create the secrets** in GCP Secret Manager, with the names in `$DIR/values/relay-testing.yaml`. Those of the L1 endpoints and of the collector already exist.

   | Secret | Content |
   |---|---|
   | `relayers-<env>-operator-a-mnemonic`, `relayers-<env>-operator-b-mnemonic` | The mnemonics |
   | `relayers-<env>-admin-api-key` | A new random key for the admin API of both nodes |
   | `relayers-mainnet-private-rpc-url` | `https://relay.flashbots.net`, for Flashbots Protect. It is also the default of the node, but the checks want it from here. With another endpoint, the mode and the refunds are whatever it decides |
   | `relayers-mainnet-proof-bundles-url` | BuilderNet endpoint with `eth_sendBundle`, that supports `droppingTxHashes`. The relay of Flashbots does not work. It cannot be on the same server as one of the L1 endpoints. `bundled` gives it to the builder that it calls `BUILDERNET` |
   | `relayers-mainnet-proof-bundles-auth-key` | Private key of the signer of the bundles |

6. **Agree on the budget.** Fill this in for the approval:

   | | How to estimate it |
   |---|---|
   | Contracts, paid by the deployer | Table of gas in `l1-contracts/README.md`, at a gas price with margin |
   | Test contracts, deposits, bridge and withdrawals, paid by the requester | Simulate them on Sepolia. For mainnet, what they took in the rehearsal |
   | L2 transactions, in Fee Juice of the requester and of the payer of the ledger | The same |
   | Return of the funds | An AZTEC transfer from each payee and from the prover ID, and an ETH transfer from each account. **Keep this ETH in the publishers until the end** |
   | Each execution, settlement and collection | "What it costs" in `yarn-project/relayer/README.md`. A private execution can be for the third block, where it pays up to 26.6% more base fee than in the next one |
   | Each proof on L1 | Gas of recent proofs of that rollup, plus 410,000 for the forwarder, which includes its check that the proof adds enough checkpoints. If another prover was first, the transaction fails before it verifies the proof, and only pays for that check |
   | Tips and deposits | Number of requests times the tip. Most of it comes back to our own payees |
   | Agents | Number of agents times hours times the price of a machine with 16 cores and 64 GB |
   | In flight, `RELAYER_MAX_IN_FLIGHT_WEI` | More than one execution can cost in the last of its blocks, with room for all those whose requests L1 has no proof of yet, and less than what a publisher holds. An operator that also proves needs room for a partial proof too, which is its gas limit at the highest fee. It is for each operator that executes or proves for tips, and **both environments need it**. It limits what is committed at once, **not what can be lost over time**, and it does not count proofs of full epochs, settlements or collections |

   What limits the total is the balance of the publishers, with any limit of what is in flight, so do not fund them with more than the budget.

   The requester needs more than what it spends. Each of its L1 transactions can pay 4 times the base fee, with 15% more gas than in the simulation, and `aztec relay-test` counts all of that until the block is final. So **`--max-eth` and the ETH of the requester have to be about 4.6 times the ETH that you expect it to spend**. `--max-aztec` is the sum of all the deposits. Both are for everything that the directory has ever sent. **The tool has no limit for Fee Juice**, so the only one is what you bridge.

### Fund and return ETH safely

**Estimate gas for every ETH transfer**, including funding and returning funds. Call `eth_estimateGas` with the actual sender (`from`), recipient (`to`) and amount (`value`). Add a 20% margin to the estimate, rounding up. On Sepolia with Amsterdam active, funding a new address used 204,600 gas. A transfer capped at 21,000 gas can be mined and charged without moving any ETH.

Check every L1 receipt for success (`status = 0x1`) **before proceeding**. Verify each transfer against the recipient’s balance at the receipt block. Check L2 execution success and checkpoint inclusion before relying on a credit. If a receipt is missing or reports failure, stop and reconcile the transaction and recipient balance before retrying.

## 2. Deploy the contracts

**For another test on the same deployment**, reuse the pinned image and digest, manifest and ledger artifact, original accounts, server host, app addresses and journal. Keep signing keys separate from the journal and reports. Check the rollup and registry again, repeat the verification in step 5, and run `aztec relay-test status` and `balances` with the original `TEST` arguments. Reconcile outstanding work before using that journal. Resume missing setup steps with the original parameters. Start a fresh deployment for a different network.

For a fresh deployment, prepare the operator settings and probe the RPC, snapshot sources and telemetry while L1 reaches finality. Verify predicted addresses against the deployed contracts before using them. Record finality, wallet proving, checkpoint waits, node sync and certificate issuance separately.

`l1-contracts/README.md` explains each command. Use the `development` factory, always. Keep the keys in the environment, not in the command line.

1. **LIVE (network, budget): fund the deployer and the requester.** This is an approval of its own, with an amount for each one, and nothing for the operators yet. The deployer gets ETH. The requester gets ETH and AZTEC on L1. Write down the balances and the L1 block.
2. **LIVE (network, budget): create the L2 account of the requester**, with Fee Juice from L1. `PRIVATE_KEY` is that of the requester here. The first Fee Juice pays for the account itself, so bridge enough for both.

   ```bash
   aztec-wallet create-account --register-only -a requester
   aztec-wallet bridge-fee-juice <amount> accounts:requester --l1-rpc-urls <urls> --l1-chain-id <11155111|1>
   aztec-wallet deploy-account requester --payment method=fee_juice,claim
   aztec-wallet get-fee-juice-balance accounts:requester
   ```

   The first command prints the keys of the account. Keep them with those of the other accounts, and out of the evidence.

   **The same key gives other addresses in other tools**, since the address depends on the type of the account. Before you bridge to an account, check that its address is the one that the tool prints. That goes for `aztec relay-test` too.
3. **READ:** compute the addresses. This sends nothing.

   ```bash
   aztec relay-contracts prepare --l1-rpc-urls <urls> --l1-chain-id <11155111|1> --factory development \
     --rollup <address> --rollup-version <version> --governance <address> --registry-address <address> --manifest relay.json
   ```

   Check that `factoryKind` is `development`, and the rollup, its version and the governance against your notes. Keep a copy of `relay.json` and `relay.json.ledger.json`.
4. **LIVE (network, budget): deploy** the vault, the proof forwarder and the ledger. `PRIVATE_KEY` is that of the deployer here.

   ```bash
   aztec relay-contracts deploy --l1-rpc-urls <urls> --manifest relay.json
   aztec relay-contracts deploy-forwarder --l1-rpc-urls <urls> --manifest relay.json
   aztec relay-contracts verify --new --l1-rpc-urls <urls> --registry-address <address> --manifest relay.json
   SECRET_KEY=$LEDGER_KEY aztec relay-contracts deploy-ledger --l1-rpc-urls <urls> --node-url <url> --registry-address <address> --manifest relay.json
   ```

   The first time, the last command stops, says `Account <address> has no Fee Juice`, and sends nothing. That is the payer of the ledger. Bridge to that address, with `PRIVATE_KEY` of the requester again, let the requester claim it, and run the command again:

   ```bash
   aztec-wallet bridge-fee-juice <amount> <address> --l1-rpc-urls <urls> --l1-chain-id <11155111|1>
   aztec-wallet send claim -ca contracts:FeeJuice -c <yarn-project>/protocol-contracts/artifacts/FeeJuice.json \
     --args <address> <claimAmount> <claimSecret> <messageLeafIndex> -f accounts:requester
   ```

   **Wait until the L1 transactions are final before you verify.** Go through the checklist there, also what is marked as *by hand*. If the ledger or the vault are not what the manifest says, stop.
5. **LIVE (network, budget): deploy the test contracts and apps**, and deposit AZTEC for the apps. The requester pays on both chains. All the commands of `aztec relay-test` take the options in `TEST`, and the keys of the requester from `PRIVATE_KEY`, on L1, and `L2_SIGNING_KEY`.

   ```bash
   TEST=(--l1-rpc-urls <urls> --node-url <url> --manifest $PWD/relay.json --directory $PWD/relay-test-$ENV --account <L2 address of the requester>)
   LIMITS=()                             # On mainnet: (--mainnet --max-eth <ETH> --max-aztec <AZTEC>)
   aztec relay-test setup "${TEST[@]}" "${LIMITS[@]}" --server-host relay-test-$ENV.rpc.aztec-labs.com --deposit vanilla=<AZTEC> split=<AZTEC> ...
   ```

   It prints the address of each app, for [step 3](#3-fill-in-the-environment). The directory has a journal of all that it sends, so if it stops, run it again with the same directory. Nothing else can send from the L1 account of the requester meanwhile.

   Deposit only for the apps in the next wave. Allow for the sum of simultaneous reservations per app, withdrawals and tips, and keep Fee Juice for refunds and the final withdrawal. An app credit needs an allowance, an L1 deposit, L1-to-L2 message availability and a checkpointed L2 claim. Check `aztec relay-test balances "${TEST[@]}"` before submitting requests.

   **Use the original round for missing apps** (default 0). An app receives at most one deposit per round. For another deposit to the same app, use `--round 1`, then `--round 2`, and so on. A new round also mints and bridges test tokens. Keep setup writes serial through one journal. Batching token role changes, repeated app deployments or independent credits needs separate recovery tests for duplicate operations and checks of every role, address and credit after interruption.

   **Use this same image until the last withdrawal.** Another version can have other apps, and it cannot get back the AZTEC of these ones.

## 3. Fill in the environment

In `$DIR`, on a branch, and have somebody else review it:

- `relay-manifest.json`: the manifest, after `deploy-forwarder`.
- `values/network.yaml`: the version of the rollup.
- `values/operator-a.yaml` and `values/operator-b.yaml`: the vault, the payees and the lists of apps.
- `values/operator-a-execution.yaml` and `values/operator-b-execution.yaml`: the limit of what is in flight, from the approval, in both files and in both environments. They have 0.2 ETH, so change it if the approval says something else. The checks fail without one.
- `values/relay-testing.yaml`: the addresses of all the accounts.

The apps in each list:

| App | `RELAYER_ALLOWED_APPS` of A | `RELAYER_ALLOWED_APPS` of B | `PROVER_LATENCY_TIPS_ALLOWED_APPS` of B |
|---|---|---|---|
| `vanilla` | Sepolia, mainnet | | |
| `http` | Sepolia | | |
| `resolver` | Sepolia | | |
| `unlisted-host` | Sepolia, mainnet | | |
| `split` | Sepolia, mainnet | | Sepolia, mainnet |
| `combined` | | Sepolia, mainnet | Sepolia, mainnet |
| `competition` | Sepolia | Sepolia | Sepolia |
| `unlisted` | | | |

`unlisted-host` has to be in the list of A. What no list has is the host that its resolver leads to, and A would never get to look at that if it rejected the app. `unlisted` goes in none.

Then check each profile that was approved, and also `retiring`, which has no agents:

```bash
spartan/scripts/check_relayers.sh --environment $ENV --profile <profile> --image $IMAGE --agents <n> --stop-time <time> --output /tmp/relayers
spartan/scripts/check_relayers.sh --environment $ENV --profile retiring --image $IMAGE --stop-time <time>
```

Read what it wrote to `/tmp/relayers`. The mode, the lists of apps, the route and the limit are in the environment of `operator-a` and `operator-b-node`. In `bundled`, also see that `operator-b-node` has `L1_BUILDER_IDS` with `BUILDERNET` and nothing else, since without a list the node uses its default builders.

### Check the rendered pods and network services

- Render both zero and four agents. Check each container for duplicate environment names. The base chart and agent override can both supply `CRS_PATH`. Keep one effective value for the agent (`/usr/src/crs`), suppressing the default when overridden. A fresh install can accept duplicates that break a Helm upgrade. Rehearse the upgrade from zero to four agents on Sepolia. After a failed upgrade, compare the live Deployment with the Helm manifest and correct the values or chart at zero replicas before retrying.
- From the cluster, check the snapshot indexes for **this network and rollup**. Time HEAD and GET with bounded retries for each source in parallel. Record status, latency, compatibility and snapshot height. A timeout or 404 for one rollup says little about other networks. Keep the per-network defaults and older compatible fallbacks where possible. If a stalled source blocks sync, set `SYNC_SNAPSHOTS_URLS` just for these operators to a verified source, such as `https://aztec-labs-snapshots.com/testnet/` for testnet. Check that the chosen snapshot is compatible and both nodes reach the tip. [A-2781](https://linear.app/aztec-labs/issue/A-2781) tracks bounded lookups by the node.
- From the cluster, send an empty OTLP metrics POST to the configured collector’s `/v1/metrics` endpoint with `Content-Type: application/x-protobuf`. Expect HTTP 200. If it times out, verify a working collector and set `global.otelCollectorEndpoint` to its base URL only in this environment. Leave shared settings unchanged. Verify actual samples after deployment.

## 4. Deploy the nodes

1. **READ:** `terraform -chdir=$DIR init`, and then a plan **without agents**:

   ```bash
   terraform -chdir=$DIR plan -var PROFILE=<profile> -var AZTEC_DOCKER_IMAGE=$IMAGE -var STOP_TIME=<time> -out=tfplan
   ```

   Starting at zero lets you check identity, sync, storage, the forwarder and the stop job before paying for workers. Keep embedded agents off so the stop job controls every worker. The broker can accumulate work during sync.

   The first plan only creates things: a namespace, three releases, an address, a DNS record. **If it changes or destroys anything, stop.** Look for the names of the networks: none of them can be there.
2. **LIVE (network, window, budget):** `terraform -chdir=$DIR apply tfplan`.
3. **READ:** wait for the Secrets, the certificate and the nodes. The certificate takes up to an hour, and so does the first sync.

   ```bash
   kubectl -n $NS get externalsecrets,pods,ingress,managedcertificates,cronjobs
   curl -fsS https://relay-test-$ENV.rpc.aztec-labs.com/health
   ```

   On mainnet, `proof-bundles` has an error until its secrets exist, which only matters for `bundled`. A node whose accounts are not the declared ones does not start, and its log says `not those of the declared accounts`. Fix the secret or the declared addresses, whichever is wrong.

   After a restart, a node does not start either if it cannot read the record of what it signed, and its log says which directory it is. **Never delete one of those to make it start**, since the node could then pay twice. Stop, and ask.
4. **READ:** ask each relayer for its state. The admin port is only inside of the cluster.

   ```bash
   kubectl -n $NS port-forward svc/operator-a-admin 8880 &        # operator-b-node-admin for B
   admin() {
     jq -cn --arg method "$1" --argjson params "${2:-[]}" \
       '{jsonrpc:"2.0",id:1,method:$method,params:$params}' |
       curl -fsS localhost:8880 -H @<(printf 'x-api-key: %s\n' "$ADMIN_API_KEY") \
         -H 'content-type: application/json' --data-binary @- |
       jq -e 'if .error then error(.error.message) else . end'
   }
   admin relayer_getStatus
   ```

## 5. Before you fund the operators

All of these, or the publishers get no funds:

- [ ] `relayer_getStatus` of both says `running`, with the vault and the ledger of the manifest, and the declared publishers and payee.
- [ ] The log of each node says the mode of its relayer, as `RELAYER_MODE is '<mode>'`, and it is the one of the [profile](./README.md#profiles).
- [ ] `aztec relay-contracts verify --l1-rpc-urls <urls> --node-url http://localhost:8080 --registry-address <address> --manifest relay.json` passes, with `kubectl -n $NS port-forward svc/operator-a 8080`.
- [ ] The log of `operator-b-node` has `Sending proofs through the relay proof forwarder at`, with the address in the manifest. If it has `Cannot use the relay proof forwarder` instead, the tips would be lost. That also happens with a forwarder of an earlier build. Then run `deploy-forwarder` again with this image, which is **LIVE** and gives another address, and update `relay-manifest.json`.
- [ ] On mainnet, the log of the operator that executes has `The relayer sends executions only to a private endpoint, relay.flashbots.net, in the fast mode`, or the server of your endpoint, and `Flashbots pays the gas refunds of <address> to the payee`, with the declared one. If it has `It is not confirmed that Flashbots pays`, it tries again by itself, and only the refunds depend on that. Write down the address, which is the identity of that relayer for Flashbots. Its key is in the file `relayer-private-rpc-key` of its volume.
- [ ] The log of `operator-b-node` has `The proofs that latency tips pay for go to the L1 RPC of the node`. In `bundled`, it also has `Any proof that has exits goes with them to the L1 builders BUILDERNET`, and nobody else.
- [ ] Run `admin relayer_getPendingCollection` separately for A and B. Record `isComplete=true`, `completion=done`, empty `problems` and `waiting`, and zero `collectible.amount`. **Skip `relayer_collectPending` when empty.** Investigate missing fields, errors or unexpected work before funding. See [the drain](#7-drain-recover-the-funds-and-shut-down).
- [ ] The init container `check-payee` of both nodes says `The payee is of the mnemonic of this operator`.
- [ ] Both nodes are at the tip of the chain. A node that was not synced when a request was sent may never see its payload.
- [ ] The CronJob ran at least once: `kubectl -n $NS logs job/<last job>` says until when the agents can run, and that is the approved time.
- [ ] The volumes exist: `kubectl -n $NS get pvc` has one for each of `operator-a`, `operator-b-node` and `operator-b-broker`.
- [ ] Argus shows fresh `aztec_relayer_snapshot_valid` samples for both `aztec_relayer_id` values. Check the in-flight series is valid for both.

**LIVE (network, budget): fund** the two relayer publishers of each operator and the three prover publishers of B, with ETH, up to the budget and no more. Each prover publisher has to be able to pay for a proof, or B does not count it as free. An operator that does not execute also needs it, to settle and collect. Include what the payees and the prover ID need at the end, but do not send it to them now. Follow [the ETH transfer checks](#fund-and-return-eth-safely) for each publisher. Write down the balances and the L1 block. With those of step 2, they are the start of the accounts at the end.

**LIVE (window, budget): start the agents**, with a plan and an apply as before with `-var AGENTS=<n>`. Only the agents may change. Start with four external agents. Check ready replicas, broker queue depth, the first completed job and block proving times before measuring tips. The agents prove rollup blocks for B. If they fall behind, partial proofs can miss their tip deadlines. The requester makes its own wallet proofs.

**Somebody has to look at the cluster at `STOP_TIME`**, and see that `operator-b-agent` has no pods within 10 minutes. The CronJob stops workers only. Nodes, broker, test service and other infrastructure remain up until the [drain and shutdown](#7-drain-recover-the-funds-and-shut-down). The job depends on the scheduler of the cluster, and there is no other limit. If the pods are still there, scale the Deployment to zero by hand, as in [stop at once](#stop-at-once-if).

## 6. Run the scenarios

Each request is **LIVE (network, window, budget)**, with the scope of the approval. First write `operators.json`, which tells the reports who did what. The operators are named `a` and `b`, and the accounts are all that send L1 transactions, so those of B include its prover publishers:

```json
{
  "a": { "accounts": ["0x..", "0x.."], "payee": "0x.." },
  "b": { "accounts": ["0x..", "0x..", "0x..", "0x..", "0x.."], "payee": "0x..", "proverId": "0x.." }
}
```

### Run compatible requests together

**Use named waves by default on both networks.** Keep one profile, requester and journal per wave. Submit requests in order through one writer. Once a request reaches a checkpoint the next can start, while relayers execute previous requests. The CLI then reads their progress in parallel and serializes deposits, refunds and report writes. Allow a proof, settlement or collection to cover several requests. No separate settlement or manual collection is required between cases.

Set `SEND_UNTIL` to an approved UTC timestamp ending in `Z`, **at least two hours before `STOP_TIME`**. Allow extra time for requests with a two-hour deadline to expire, reach a proof and settle. An epoch takes about 38 minutes. Set `TIP` to the approved AZTEC amount **per tipped request**. Use `TEST` and `LIMITS` from [step 2](#2-deploy-the-contracts), including all three mainnet flags on mainnet.

```bash
WAVE=("${TEST[@]}" "${LIMITS[@]}" --operators "$PWD/operators.json" --send-until "$SEND_UNTIL")
aztec relay-test status "${TEST[@]}"                                    # READ
aztec relay-test balances "${TEST[@]}" --operators "$PWD/operators.json"  # READ
```

Choose a new name for each approved measurement (one to 48 lowercase letters, digits or hyphens, starting with a letter or digit). Use one to eight cases. Only `split` and `combined` may repeat, with `--shared-proof`. Size the wave to fit available app credits, publisher balances, free accounts and in-flight limits. Keep the delayed `sweep` last so its five-minute timer starts after the other submissions.

**Resume with the same command and journal** after a timeout or interruption. Preserve the name, case order, tip, operators and cutoff. The name identifies a paid measurement. Changing it creates fresh requests. After the cutoff, resume to follow submitted requests and record skipped cases as untested. `--timeout` limits observation time after submission. It cannot extend the cutoff. Stop new submissions if any [stop condition](#stop-at-once-if) occurs.

For a single diagnostic, use `aztec relay-test run <scenario> "${TEST[@]}" "${LIMITS[@]}" --operators "$PWD/operators.json"`. It resumes the last standalone run of that scenario and app. Only use `--new` for a fresh standalone request. Enforce the cutoff manually for diagnostics.

### Standalone Sepolia checks

The optional Spartan tests use the same directory. They always send fresh requests and refuse mainnet. Run one suite at a time, with no other writer. They take everything from the environment, and **all the paths have to be absolute**:

```bash
export RELAY_TEST_L1_RPC_URLS=<urls> RELAY_TEST_NODE_URL=<url> RELAY_TEST_L2_ACCOUNT=<address>
export RELAY_TEST_MANIFEST=$PWD/relay.json RELAY_TEST_DIRECTORY=$PWD/relay-test-$ENV RELAY_TEST_OPERATORS=$PWD/operators.json
export RELAY_TEST_L1_PRIVATE_KEY=$PRIVATE_KEY RELAY_TEST_L2_SIGNING_KEY=$L2_SIGNING_KEY
./spartan/bootstrap.sh single_test relayers-sepolia relayer/<refusals|calls|exits|restart>.test.ts
```

For a test interrupted mid-request, check `status` and reconcile its journal before proceeding. Use `withdraw` during the drain to recover outstanding credits. Restart tests need their own window.

### Sepolia, with `rehearsal`

**LIVE.** Run the refusals first. Save the request IDs, both operator logs and any host access logs. Verify cases 1–4 before proceeding. The rehearsal uses public L1 submission. Test Protect and BuilderNet separately on mainnet.

```bash
aztec relay-test wave sep-refusals-01 unlisted unlisted-host only-b unlisted-tip wrong-answer unfunded \
  --latency-tip "$TIP" "${WAVE[@]}"
```

The unlisted sweep, unlisted host, wrong answer and unfunded call have 20-minute deadlines. For the unlisted host, use a host you control and can monitor (`setup --unlisted-host`). Keep it off both allowlists. If no access logs are available, record that gap. The combined exit and unlisted tip have two hours. Verify full refunds for expired calls. Check B’s logs for evidence that it refused the unlisted tip and never started a proof for it. A network proof can still earn it.

| | What to see |
|---|---|
| 1. `unlisted` | Nobody executes it |
| 2. `unlisted-host` | It is rejected, and the host never gets a connection |
| 3. `only-b` (combined app) | A never executes it. On Sepolia B executes once |
| 4. `unlisted-tip` | B does not start a proof for it |

**LIVE.** Run compatible calls together. Keep the untipped network exit clear of tipped proofs. Group the positive proof cases to measure throughput. Run the lines separately, checking results and headroom between waves.

```bash
aztec relay-test wave sep-calls-01 vanilla http slow-http retry-http resolver retry-resolver withdrawal sweep "${WAVE[@]}"
aztec relay-test wave sep-resolver-01 slow-resolver wrong-resolver "${WAVE[@]}"
aztec relay-test wave sep-control-01 exit "${WAVE[@]}"
aztec relay-test wave sep-proofs-01 combined split proof competition --latency-tip "$TIP" --shared-proof "${WAVE[@]}"
```

`--shared-proof` permits multiple paying requests to share a proof. They can still land in separate epochs. Record the actual proof hashes. To measure the standalone cost or latency of one proof, issue one tipped case in its own wave without other eligible tips and verify that its proof was independent. Never mix `unlisted-tip` with another tip.

Use a separate window for each restart, with one outstanding request for the operator being restarted. Verify its journal and single execution before the next restart. For B, start a fresh `only-b` wave, wait for the checkpoint and confirm the exit is still awaiting a proof before restarting `operator-b-node`. If it executed earlier, record the restart as untested.

| | What to see |
|---|---|
| 5. Vanilla control | A executes once, after the checkpoint and before any proof. Then compare [5a and 5b](#sepolia-pickup-timing-without-restarting-a) |
| 6. Sweep with a delayed deposit | It fails in simulation, and works once after the deposit. No L1 transaction before that. The report only has executions that worked, and **a transaction of A that reverted does not show in it**, so look at the relayer publishers of A in an explorer |
| 7. HTTP, and an L1 resolver (ERC-3668) | The known arguments on L1. Also with a slow answer, a wrong one, and failures before the right one |
| 8. Exit without a tip | Executed once after the proof of the network. The tokens arrive |
| 9. Combined exit with a tip | B proves part of the epoch and executes. Look at the proof, the record in the vault, and both payments |
| 10. Split exit with a tip | B proves, A executes |
| 11. Only a proof | B gets the tip, and there is no execution |
| 12. Competition | One receipt and one payment, whoever wins |
| 13. Restart of A, and then of B, with a request on the way | Executed once, and settled. `kubectl -n $NS rollout restart statefulset/<name>` is **LIVE** too. The test `restart` does A, and waits up to 45 minutes for you: once the relayer runs again, run `touch $PWD/relay-test-$ENV/done` to let it go on |
| 14. Expiry, refund and withdrawal | The app gets its credit back, and withdraws it |
| 15. The stop time | Let the job stop the agents once, with somebody looking, and do not do it by hand unless it fails |

If another prover wins a tip, the payment to it is right. Write it down as that, and not as a failure or as a success of B.

### Sepolia pickup timing without restarting A

**LIVE (Sepolia rehearsal, window, budget).** Compare two fresh vanilla requests with the checkpoint control in case 5. Early execution can cost A real gas even if a request disappears. Use only the trusted test app. Keep the allowlist, price, payload and publisher configuration fixed. Check the bid covers A’s current fee estimate. A refusal for price gives no timing measurement.

If case 5 needed an approved higher relay tip, use that same bid for all three measurements. In the helper below, replace the wave line with `aztec relay-test run vanilla --new --relay-tip "$RELAY_TIP" --deadline 120 --timeout 1 "${TEST[@]}" "${LIMITS[@]}" --operators "$PWD/operators.json"`. Enforce the cutoff manually and finish each standalone report before starting another vanilla request. Resume outside the helper without `--new` or `--timeout 1`.

Use the private `admin` helper from step 4, forwarded to **A**. Recheck its identity and the chain against the manifest. Stop other config writers and wait for any earlier vanilla executions to finish. Keep the same Bash session. Save only the timing settings. If the fields are absent, the image cannot run this test. A successful RPC response alone is insufficient.

```bash
set -o pipefail
VANILLA=$(jq -er 'select(.config.l1ChainId == 11155111) | .apps.vanilla' "$PWD/relay-test-$ENV/journal.json")
operator_process() {
  kubectl -n "$NS" get pod operator-a-0 -o json |
    jq -er '.metadata.uid as $uid | .status.containerStatuses[] | select(.name=="aztec" and .ready) |
      [$uid,.containerID,.restartCount] | @tsv'
}
read_timing() {
  admin aztecAdmin_getConfig | jq -ce '.result | select(.relayerExecutionTiming=="l1-checkpoint") |
    .relayerExecutionTimingByApp | select(type=="array")'
}
ORIGINAL=$(read_timing)
PROCESS=$(operator_process)
printf 'Original overrides %s\nA before %s\n' "$ORIGINAL" "$PROCESS"
apply_timing() (
  set -e
  [[ $ENV == sepolia && $NS == relayers-sepolia && -n $PROCESS ]]
  [[ $(operator_process) == "$PROCESS" ]]
  admin aztecAdmin_setConfig "$(jq -cn --argjson rules "$1" '[{relayerExecutionTimingByApp:$rules}]')" >/dev/null
  actual=$(read_timing)
  jq -e --argjson expected "$1" 'sort_by(.app)==($expected|sort_by(.app))' <<<"$actual"
  current=$(operator_process)
  printf 'A now %s, overrides %s\n' "$current" "$actual"
  [[ $current == "$PROCESS" ]]
)
timing_trial() (
  set -e
  [[ -n $VANILLA && -n $ORIGINAL ]]
  jq -e --arg app "$VANILLA" 'all(.[]; .app!=$app or .timing=="l1-checkpoint")' <<<"$ORIGINAL"
  [[ $1 == mempool || $1 == l2-block ]]
  current_rules=$(read_timing)
  jq -e --argjson expected "$ORIGINAL" 'sort_by(.app)==($expected|sort_by(.app))' <<<"$current_rules"
  rules=$(jq -c --arg app "$VANILLA" --arg timing "$1" \
    'map(select(.app!=$app)) + [{$app,$timing}]' <<<"$ORIGINAL")
  trap 'apply_timing "$ORIGINAL"' EXIT
  apply_timing "$rules"
  aztec relay-test wave "$2" vanilla --timeout 1 "${WAVE[@]}"
)
```

The node also accepts a global change through `aztecAdmin_setConfig`, for example `[{"relayerExecutionTiming":"l2-block"}]`. These trials deliberately change only the vanilla app. The array replaces **all** per-app rules. An empty array clears them. Omitting `relayerExecutionTiming` keeps the global default. These changes last until another update or restart. Save the printed original array for recovery. If interrupted, reconnect to A and check its identity. On the same container, run `apply_timing "$ORIGINAL"` and verify readback before continuing. A restart restores the startup configuration and invalidates the trial.

Run one line at a time. Follow A’s logs by request ID. For the mempool trial, submit through A’s node RPC if possible (set the single `--node-url` in `TEST` before constructing `WAVE`). Confirm A actually saw the pending transaction.

```bash
timing_trial mempool sep-pool-01
# Check the signature, execution and restored checkpoint policy before proceeding.
timing_trial l2-block sep-block-01
```

| Case | Evidence in A’s `Signed an L1 transaction for relay request` log |
|---|---|
| 5a. Mempool | `executionStage=mempool` on the attempt that executed. Compare signing time with A’s first sight of the L2 block. |
| 5b. Proposed block | `executionStage=l2-block` on that attempt. Compare signing time with the L2 block and its publication on L1. |

`executionStage` records when the attempt started. Report separately if signing crossed a boundary. A later stage is a missed window, even if the call worked. Early detection or the time of the mined L1 transaction alone cannot establish pickup.

Expect a nonzero exit with `Still open after 60s` if settlement is pending. The exit trap restores the policy even on timeout. Check the restore output. Treat other errors as failures. After submission, resume each named wave with the same arguments under the restored policy, omitting `--timeout 1`. Check the journal first if submission was interrupted. Never resume an unsent case under a different policy.

Verify exactly one successful call and one payment per request. Save the request ID, L2 hash and submission time, first sight, block, checkpoint, signature and L1 receipt. Report submission to L1 inclusion and receipt gas minus a direct call with the same arguments simulated at the parent block. Account for shared settlement separately.

### If an L1 transaction of the requester is stuck

`aztec relay-test status` lists the L1 transactions that no block has, with their nonce and what they pay. Nothing raises their fees. If the base fee is over what one pays, wait for it to fall, or replace it by hand, which is **LIVE (network, budget)**:

1. From the requester, send a transaction to itself with no value, that nonce, and both fees at least 10% higher. Its cost does not count for `--max-eth`.
2. Wait until its block is final, about 15 minutes.
3. Run again the command that was waiting. It stops, and names the transaction that it cannot find and the step that it was for. It never signs that step again by itself.
4. **Check in an explorer that yours used the nonce, and not that one.** Otherwise the next step pays twice.
5. Keep a copy of `journal.json`, remove that step from its `operations`, and run the command again.

If the old one gets into a block instead, run the command again, and it goes on.

### Mainnet, one profile at a time

In this order: `independent`, `combined`, `bundled`. Each one is a separate **LIVE** approval.

1. Under `independent`, repeat Sepolia checks 1–4 at the smallest approved amounts that work. Use `aztec relay-test wave main-refusals-01 unlisted unlisted-host only-b unlisted-tip --latency-tip "$TIP" "${WAVE[@]}"`. Here B only proves and A excludes the combined app. Expect no execution of `only-b` and verify the refund.
2. **Give every wave a new name that includes its profile.** Run only the line for the current approved profile. These examples measure two exits with a potential shared proof. For independent proof measurements use a single exit, omit `--shared-proof` and ensure no other tip can share the proof.

   ```bash
   aztec relay-test wave main-independent-01 split split --latency-tip "$TIP" --shared-proof "${WAVE[@]}"
   aztec relay-test wave main-combined-01 combined combined --latency-tip "$TIP" --shared-proof "${WAVE[@]}"
   aztec relay-test wave main-bundled-01 combined combined --latency-tip "$TIP" --shared-proof "${WAVE[@]}"
   ```

3. Use the same app behavior, target gas, amounts and tips in the three, at similar hours, and the same number of requests. Use the split app with `independent`, and the combined app with the others. Do not change the number of blocks of the private executions between them. For each execution, write down in which of its blocks it was mined.
4. Wait for settlement and refunds across the wave, check both collection queues as in [the drain](#7-drain-recover-the-funds-and-shut-down) and reconcile the accounts. Change the profile only when [nothing is open](#check-that-nothing-is-open), with a plan and an apply. **That restarts both nodes**, so check them again as in [step 5](#5-before-you-fund-the-operators). The journals and the volumes always stay.
5. In `bundled`, B offers each proof in a bundle with the exits that are ready, to a single builder, `BUILDERNET`, which gets nothing else. If the target block does not have it, B makes another bundle for the next one, for as long as the proof pays. Each exit goes from an account of its own, so B can have up to two exits in one bundle. If no exit is ready, there is no bundle, and the proof goes through the L1 RPC. For each request, write down the target block, the hashes of the proof and of the exit, their blocks and their order. The outcomes of each bundle are: both in the target block in order, same block but builder not known, exit dropped, bundle missed, and another prover won. Also write down how many bundles each proof took, and if the proof went without an exit in the end. **The same block does not prove that it was our bundle.**

   After a miss, the next bundle has the same account and nonce for the proof, with the fees of that moment. **B does not send the proof through its L1 RPC while it has an exit**, so if the builder never includes a bundle, neither lands before the epoch closes. The metric `aztec.l1_builder.offer_count` says what the builder answered, and with `aztec.reason`, if it did not like the fees or the nonce. If the block has the proof without the exit, B executes the exit alone afterwards, for any of three blocks.

   **If the proof does not pay any more after a miss, such as because another prover won, B loses the use of one account.** It does not replace that proof, and the account sends no proof of another epoch until something uses the nonce. One of the same epoch can use it. A restart changes nothing. B needs two free accounts for each proof, and has three. So it goes on after the first such miss, and **stops sending proofs after a second one**. Its log then says `the prover has no publisher account to spare` the next time that a tip could pay for a proof.

   [Free the account by hand](#free-a-prover-account-by-hand) after the first such miss, so that the next one does not stop B. If B has stopped, send no requests until it is done.

### Check that nothing is open

**READ.** A private transaction asks for some blocks, but its signature is good for as long as its nonce is free, and nothing takes it back. So the blocks that passed say nothing. Look at these, after the last request is settled:

1. **No proof is running**, as in step 2 of [the drain](#7-drain-recover-the-funds-and-shut-down).
2. **No execution is open.** In the metrics of both relayers, at the same time:

   ```
   aztec_relayer_in_flight_committed_eth                         # 0
   aztec_relayer_snapshot_valid{aztec_source="in_flight"}        # 1
   ```

   The log of each node says its `aztec_relayer_id`, after `The metrics of the relayer have the name`. A metric that stops goes on with its last value, so a 0 is only good if the other is 1, and if `aztec.relayer.exported_at` is of the last minutes. The admin API does not have this. An execution counts until its nonce is used and its request is proven on L1, so this can take an epoch or more.
3. **No proof has its nonce free.** The metric does not count proofs. For each prover publisher of B:

   ```bash
   for block in finalized latest pending; do cast nonce <address> --block $block --rpc-url <url>; done
   ```

   `pending` has to be the same as `latest`, or a transaction is on its way. For `bundled`, look also at each `Offered the proof of epoch` in the log of B, which has the `sender` and the `nonce`: the number for `finalized` has to be higher than that nonce.

If an execution stays open, the relayer uses its nonce for the next transaction that it sends from that account. **Do not send one by hand from a relayer publisher**: the relayer would not know what used the nonce, and would not use that account any more. If a proof stays open, [free its account](#free-a-prover-account-by-hand). If something is still open after that, do not change the profile, and ask.

### Free a prover account by hand

**LIVE (network, budget).** For an account of B whose nonce nothing is going to use:

1. Wait until B has no request on the way, and no proof running.
2. **Stop B, so that it sends nothing from that account meanwhile**: `kubectl -n $NS scale statefulset/operator-b-node --replicas=0`. Nothing stops only one account. Its volume stays. Wait until the pod is gone.
3. Get the nonce from the log of B, in `Offered the proof of epoch`. Check that `latest` of the account is that same number, and `pending` too, as in [nothing is open](#check-that-nothing-is-open), and that an explorer shows no pending transaction of the account. If `latest` is higher, the nonce is used already, so send nothing. If `pending` is higher, a replacement or a cancellation is on its way: wait for it instead.
4. From that prover publisher, send a transaction to itself with no value and that nonce, which pays enough for the next blocks.
5. **Wait until its block is final**, about 15 minutes, and `finalized` of the account is higher than the nonce. The account does not count as recovered before that. Check in an explorer which transaction used the nonce. If it was the proof, write that down with what it cost.
6. Start B again, with `--replicas=1`, and check it as in [step 5](#5-before-you-fund-the-operators) before the next request.

B does not know what that transaction was for, so its metrics of what it earned and paid in the last 7 and 30 days say that they are incomplete. Use the balances.

### Stop at once if

- A call goes to an address or carries a value that is not ours, or a request is executed twice.
- The ETH of the publishers goes down faster than the budget, or anyone gets a payment that you cannot explain.
- An execution shows up in a public mempool on mainnet.
- A relayer restarts again and again, or its state is not `running` for more than a few minutes.
- The network itself has trouble. This is an experiment, so it goes last.

To stop: send no more requests, scale the agents to zero with `kubectl -n $NS scale deployment/operator-b-agent --replicas=0`, and apply `retiring`. The person with the approval can do this without asking again. Do not wait for open transactions first. One that was already sent can still be mined until something uses its nonce, and nothing takes it back, so [check what is open](#check-that-nothing-is-open) afterwards. Then go on with the next section.

## 7. Drain, recover the funds, and shut down

The scheduled stop only covers workers. Reserve enough time and budget to drain claims and retire services. Keep the nodes available through reconciliation, and arrange an extension if the approved window will end first.

1. **Stop sending requests.** Wait until each one is executed, expired or refunded.
2. **Wait until no proof runs, and stop the agents.** `admin prover_getJobs`, on the admin port of B, has no job with `isDiscretionary` in a state other than `completed`, `superseded`, `failed`, `stopped`, `cancelled` or `timed-out`. Then **LIVE:** plan and apply with the same profile and `AGENTS=0`. If the stop time comes first, the job does it, and the tip of a proof that was running is lost.
3. **Retire the relayers. LIVE:** plan and apply with `PROFILE=retiring`. It restarts both nodes, which start no more executions or proofs, and still settle and collect. What they sent before can still be mined, so [check what is open](#check-that-nothing-is-open) before and after.
4. **Read each queue first.** Use the [admin connection](#4-deploy-the-nodes) for `svc/operator-a-admin`, then `svc/operator-b-node-admin`. Run `admin relayer_getPendingCollection` (**READ**) separately for each operator and record its L1 block and result.

   | Getter result | Action |
   |---|---|
   | `isComplete=true`, `completion=done`, empty `problems` and `waiting`, `collectible.amount=0` | Record it and **skip collection** |
   | RPC failure, missing data, `completion=unknown`, incomplete snapshot or problems | Investigate and read again. Never infer an empty queue |
   | Collection already running, or only `waiting` items (proof or finality) | Wait and poll the getter. Check the reason and the progress of `run` |
   | Complete snapshot with work ready now | Compare `collectible.value` with `collectible.gasCost` in wei. Check the remaining window and budget |

   **LIVE (window, budget).** Only for actionable work, run `admin relayer_collectPending` once on that operator. This can pay more gas than it recovers because it bypasses automatic settlement limits. It returns immediately. Poll the getter until `run.state` leaves `running`. If incomplete, inspect `blockers`. After an interruption, check the node and its store. In either case read the queue again before deciding whether another call is warranted.
5. **Wait for both getters to show the complete, empty result above.** Keep the original volumes. A new volume can miss outstanding claims. Reconcile against every request, including those that shared settlement, and record outstanding amounts if you cannot finish.
6. **Withdraw the balances of the apps. LIVE:** `aztec relay-test withdraw "${TEST[@]}" "${LIMITS[@]}"`, with the same image that did the setup, and wait until the withdrawals are on L1, which takes a proof of the network. The requester pays, in Fee Juice on L2 and in ETH on L1. It also gets back what a request that nobody executed still holds, and names the requests that hold something. Run it again until there are none. Do not ask a relayer to finish the withdrawals, since none executes any more. This final withdrawal is separate from the `withdrawal` test case while the relayers were active.
7. **Do the accounts.** For each account, the balances now and at the start. The differences have to match the reports: ETH spent by each publisher, AZTEC of each payee and of the prover ID, tips, refunds of the requests, Fee Juice. The refunds of Flashbots and BuilderNet are ETH that the payees got, and no report has them. Explain what does not match before you go on.
8. **Return the funds. LIVE**, to the account that the approval names, and in this order, since a token transfer needs ETH in the account that sends it:

   1. If the prover ID has rewards in the rollup, claim them. Any account can pay for that, such as a prover publisher.
   2. From a relayer publisher of each operator, send ETH for one token transfer and one ETH transfer to its payee. From a prover publisher of B, to the prover ID.
   3. From both payees, the prover ID and the requester, send all the AZTEC.
   4. From every account, the ETH that is left: the deployer, the requester, the seven publishers, both payees and the prover ID.

   Apply [the ETH transfer checks](#fund-and-return-eth-safely) on every transfer, including the final sweep. Allow for gas in the sending account. Wait until all of these are final. Until then, a transaction that a node signed before and that was not mined can still take the place of one of them.

   The Fee Juice that is left on L2 cannot come back, so bridge little.
9. **Stop the nodes. LIVE:** `kubectl -n $NS scale statefulset/operator-a statefulset/operator-b-node statefulset/operator-b-broker --replicas=0`. The volumes stay. To start them again, scale them to 1.
10. **Keep the volumes for a month**, and then ask for approval to remove everything. The namespace has `prevent_destroy`, so it takes a change in the module, on purpose. Destroy the secrets last, once the accounts are empty.

**If something cannot be collected**, write down the request, the amount, why it waits and until when, and who follows it. Keep the nodes with the mode `collect`, or their volumes and the mnemonics.

## Evidence

Start the transaction inventory before funding. For every L1 and L2 attempt, record the chain, hash and explorer link, purpose, sender, block, receipt status, amount and actual fee. Include setup, bridging, approvals, credits, failed and replacement transactions, checkpoints, proofs, executions, settlements, collections, refunds, withdrawals and returns. Keep pending and dropped attempts visible. Record private offers separately from mined transactions.

Keep one row per **(chain, hash)** and link it to every affected wave and request ID. Count its fee once. Check the request event, target result, execution count, payee, proof winner, settlement, tip and refund for each request. Use operator and server logs to verify refusals and retries. A clean `problems` list alone cannot establish that a scenario passed. Use balance changes to reconcile a whole wave or profile, since overlapping requests can change the same account. Separate individual costs from shared costs and identify any allocation method.

Produce a small HTML report listing what was tested, the expected and observed outcome of each case, links to the transactions, shared costs and unresolved or skipped checks. Keep the following supporting material privately, with secrets removed.

- The approval, the image and its digest, the commit, the manifest, and the Terraform plan as text.
- What `check_relayers.sh --output` wrote for each profile.
- The directory of `aztec relay-test`, which has no keys: its journal, and the JSON report of each run with the hashes and the IDs of the requests.
- The balances at the start, at each change of profile, and at the end, with their L1 blocks.
- The logs of both nodes for the whole window. They expire, so export them.
- Screenshots or exports of the dashboard.
- Each problem: when, what was seen, what was done. Also what was not tested, and why.

## 8. Go or no-go

Mainnet goes ahead only if all of this is true, and somebody other than who ran the rehearsal agrees:

- [ ] Each scenario on Sepolia passed, or has an explanation and a decision. 1 to 4, 12 and 13 passed, without exceptions.
- [ ] No request was executed or paid twice, and no payment is unexplained.
- [ ] B won at least one tip with a partial proof, and you know how many agents and how long it took.
- [ ] The job stopped the agents at the stop time by itself.
- [ ] Both relayers were retired, until `completion` was `done`, and the funds are back, other than the gas.
- [ ] The accounts match the reports. The mainnet budget includes each scenario’s direct costs and shared costs counted once, plus headroom for proofs that land separately.
- [ ] The image for mainnet is the one that was rehearsed, or the differences were reviewed.
- [ ] The accounts, the secrets and the contracts of mainnet are new, and the checks pass for the three profiles.
- [ ] There is an approval for mainnet, with its own window, budget and people.

Write the decision down with its reasons, also if it is a no.
