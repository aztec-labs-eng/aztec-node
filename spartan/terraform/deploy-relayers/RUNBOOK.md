# Runbook: testing the relayers on Sepolia and mainnet

This takes two relayers from nothing to a finished experiment, and back to nothing. Read the [README](./README.md) first. Do all of it on Sepolia, and decide [if mainnet goes ahead](#8-go-or-no-go) with that evidence.

**This document does not authorize anything.** Steps marked **LIVE** spend funds, send transactions or change a cluster. Each one needs an approval, in writing, from whoever owns the budget and the environment. The approval says:

| | |
|---|---|
| Network | Sepolia or mainnet. One never covers the other |
| Window | First and last time at which anything can run, in UTC. `STOP_TIME` is inside it |
| Budget | The most ETH, AZTEC and compute that can be spent, and the most that can be [in flight](#1-prepare) |
| People | Who runs it, who can stop it, and who looks at the cluster at `STOP_TIME` |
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
   in_image 'grep -q RELAYER_MAX_IN_FLIGHT_WEI relayer/dest/config.js' 'limit of what is in flight'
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
   | Relayer publishers of A | A | 10, 11 | Executions, settlements and collections of A. The last two also with route `none` | Nothing | ETH, after [step 5](#5-before-you-fund-the-operators) |
   | Payee of A | A | 20 | Sending back what it holds | AZTEC of its executions | ETH, only [at the end](#7-drain-recover-the-funds-and-shut-down) |
   | Prover publishers of B | B | 1, 2 | Proofs | Nothing | ETH, after step 5 |
   | Relayer publishers of B | B | 10, 11 | As those of A, for B | Nothing | ETH, after step 5 |
   | Payee of B | B | 20 | Sending back what it holds | AZTEC of its executions | ETH, only at the end |
   | Prover ID of B | B | 0 | Sending back what it holds | **AZTEC of the tips for proofs**, and rewards of the rollup | ETH, only at the end |
   | Signer of the bundles, only on mainnet | Its own key | | Nothing | Nothing | Never |

   The payees and the prover ID have to be those indices. A node does not start with others, since what is paid to an address of nobody is lost.

   Print the address of an index with `cast wallet address --mnemonic-index <index> --mnemonic <file>`, on a machine that you trust.
5. **LIVE: create the secrets** in GCP Secret Manager, with the names in `$DIR/values/relay-testing.yaml`. Those of the L1 endpoints and of the collector already exist.

   | Secret | Content |
   |---|---|
   | `relayers-<env>-operator-a-mnemonic`, `relayers-<env>-operator-b-mnemonic` | The mnemonics |
   | `relayers-<env>-admin-api-key` | A new random key for the admin API of both nodes |
   | `relayers-mainnet-private-rpc-url` | Endpoint with `eth_sendPrivateTransaction`, for Flashbots Protect |
   | `relayers-mainnet-proof-bundles-url` | BuilderNet endpoint with `eth_sendBundle`, that supports `droppingTxHashes`. The relay of Flashbots does not work |
   | `relayers-mainnet-proof-bundles-auth-key` | Private key of the signer of the bundles |

6. **Agree on the budget.** Fill this in for the approval:

   | | How to estimate it |
   |---|---|
   | Contracts, paid by the deployer | Table of gas in `l1-contracts/README.md`, at a gas price with margin |
   | Test contracts, deposits, bridge and withdrawals, paid by the requester | Simulate them on Sepolia. For mainnet, what they took in the rehearsal |
   | L2 transactions, in Fee Juice of the requester and of the payer of the ledger | The same |
   | Return of the funds | An AZTEC transfer from each payee and from the prover ID, and an ETH transfer from each account. **Keep this ETH in the publishers until the end** |
   | Each execution, settlement and collection | "What it costs" in `yarn-project/relayer/README.md` |
   | Each proof on L1 | Gas of recent proofs of that rollup, plus 380,000 for the forwarder |
   | Tips and deposits | Number of requests times the tip. Most of it comes back to our own payees |
   | Agents | Number of agents times hours times the price of a machine with 16 cores and 64 GB |
   | In flight, `RELAYER_MAX_IN_FLIGHT_WEI` | More than one execution can cost, and less than what a publisher holds. It limits what is committed at once, **not what can be lost over time** |

   What limits the total is the balance of the publishers, so do not fund them with more than the budget.

## 2. Deploy the contracts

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
5. **LIVE (network, budget): deploy the test contracts and apps** with `aztec relay-test setup`. The requester pays on both chains. It keeps a journal, so run it again with the same directory if it stops. It prints the address of each app.

## 3. Fill in the environment

In `$DIR`, on a branch, and have somebody else review it:

- `relay-manifest.json`: the manifest, after `deploy-forwarder`.
- `values/network.yaml`: the version of the rollup.
- `values/operator-a.yaml` and `values/operator-b.yaml`: the vault, the payees and the lists of apps.
- `values/operator-a-execution.yaml` and `values/operator-b-execution.yaml`: the limit of what is in flight, from the approval.
- `values/relay-testing.yaml`: the addresses of all the accounts.

The apps in each list:

| App | `RELAYER_ALLOWED_APPS` of A | `RELAYER_ALLOWED_APPS` of B | `PROVER_LATENCY_TIPS_ALLOWED_APPS` of B |
|---|---|---|---|
| Vanilla | Sepolia, mainnet | | |
| Split | Sepolia, mainnet | | Sepolia, mainnet |
| Combined | | Sepolia, mainnet | Sepolia, mainnet |
| Competition | Sepolia | Sepolia | Sepolia |

Then check each profile that was approved, and also `retiring`, which has no agents:

```bash
spartan/scripts/check_relayers.sh --environment $ENV --profile <profile> --image $IMAGE --agents <n> --stop-time <time> --output /tmp/relayers
spartan/scripts/check_relayers.sh --environment $ENV --profile retiring --image $IMAGE --stop-time <time>
```

Read what it wrote to `/tmp/relayers`. The lists of apps, the route and the limit are in the environment of `operator-a` and `operator-b-node`.

## 4. Deploy the nodes

1. **READ:** `terraform -chdir=$DIR init`, and then a plan **without agents**:

   ```bash
   terraform -chdir=$DIR plan -var PROFILE=<profile> -var AZTEC_DOCKER_IMAGE=$IMAGE -var STOP_TIME=<time> -out=tfplan
   ```

   The first plan only creates things: a namespace, three releases, an address, a DNS record. **If it changes or destroys anything, stop.** Look for the names of the networks: none of them can be there.
2. **LIVE (network, window, budget):** `terraform -chdir=$DIR apply tfplan`.
3. **READ:** wait for the Secrets, the certificate and the nodes. The certificate takes up to an hour, and so does the first sync.

   ```bash
   kubectl -n $NS get externalsecrets,pods,ingress,managedcertificates,cronjobs
   curl -fsS https://relay-test-$ENV.rpc.aztec-labs.com/health
   ```

   On mainnet, `proof-bundles` has an error until its secrets exist, which only matters for `bundled`. A node whose accounts are not the declared ones does not start, and its log says `not those of the declared accounts`. Fix the secret or the declared addresses, whichever is wrong.
4. **READ:** ask each relayer for its state. The admin port is only inside of the cluster.

   ```bash
   kubectl -n $NS port-forward svc/operator-a-admin 8880 &        # operator-b-node-admin for B
   admin() { curl -fsS localhost:8880 -H "x-api-key: $ADMIN_API_KEY" -H 'content-type: application/json' \
     -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":[]}" | jq .; }
   admin relayer_getStatus
   ```

## 5. Before you fund the operators

All of these, or the publishers get no funds:

- [ ] `relayer_getStatus` of both says `running`, with the vault and the ledger of the manifest, and the declared publishers and payee.
- [ ] `aztec relay-contracts verify --l1-rpc-urls <urls> --node-url http://localhost:8080 --registry-address <address> --manifest relay.json` passes, with `kubectl -n $NS port-forward svc/operator-a 8080`.
- [ ] The log of `operator-b-node` has `Sending proofs through the relay proof forwarder at`, with the address in the manifest. If it has `Cannot use the relay proof forwarder` instead, the tips would be lost.
- [ ] `relayer_getPendingCollection` answers in both, with nothing pending. `relayer_collectPending` answers too, and has nothing to collect. The publishers have no ETH yet, so it cannot spend anything.
- [ ] The init container `check-payee` of both nodes says `The payee is of the mnemonic of this operator`.
- [ ] Both nodes are at the tip of the chain. A node that was not synced when a request was sent may never see its payload.
- [ ] The CronJob ran at least once: `kubectl -n $NS logs job/<last job>` says until when the agents can run, and that is the approved time.
- [ ] The volumes exist: `kubectl -n $NS get pvc` has one for each of `operator-a`, `operator-b-node` and `operator-b-broker`.
- [ ] The dashboard of the relayers has data of both.

**LIVE (network, budget): fund** the two relayer publishers of each operator and the two prover publishers of B, with ETH, up to the budget and no more. An operator that does not execute also needs it, to settle and collect. Include what the payees and the prover ID need at the end, but do not send it to them now. Write down the balances and the L1 block. With those of step 2, they are the start of the accounts at the end.

**LIVE (window, budget): start the agents**, with a plan and an apply as before with `-var AGENTS=<n>`. Only the agents may change. Start with 4, and look at how long the blocks of an epoch take to prove. If they fall behind, the partial proofs miss the deadline of their tips.

**Somebody has to look at the cluster at `STOP_TIME`**, and see that `operator-b-agent` has no pods within 10 minutes. The job depends on the scheduler of the cluster, and there is no other limit. If the pods are still there, scale the Deployment to zero by hand, as in [stop at once](#stop-at-once-if).

## 6. Run the scenarios

Each request is **LIVE (network, window, budget)**, with the scope of the approval. Use the CLI, or on Sepolia also the tests:

```bash
aztec relay-test run <scenario> ...
aztec relay-test status <request-id>
./spartan/bootstrap.sh single_test relayers-sepolia relayer/<file>.test.ts
```

One scenario at a time, and wait until it is settled before the next. If a command stops, resume it with the same journal, and **never send a request again because an answer was lost**. The tests refuse to run on mainnet.

**Stop sending requests at least two hours before `STOP_TIME`.** An epoch takes 38 minutes, and its proof and the transactions after it come on top.

### Sepolia, with `rehearsal`

First what must not happen, since mainnet relies on it:

| | What to see |
|---|---|
| 1. A request of an app in no list | Nobody executes it |
| 2. A request whose resolver leads to a host that is not in the list | It is rejected, and the host never gets a connection |
| 3. A request of the combined app | A never executes it |
| 4. A tip from an app in no list | B does not start a proof for it |

Then the rest:

| | What to see |
|---|---|
| 5. Vanilla call | A executes once, after the checkpoint and before any proof |
| 6. Sweep with a delayed deposit | It fails in simulation, and works once after the deposit. No L1 transaction before that |
| 7. HTTP, and an L1 resolver (ERC-3668) | The known arguments on L1. Also with a slow answer, a wrong one, and failures before the right one |
| 8. Exit without a tip | Executed once after the proof of the network. The tokens arrive |
| 9. Combined exit with a tip | B proves part of the epoch and executes. Look at the proof, the record in the vault, and both payments |
| 10. Split exit with a tip | B proves, A executes |
| 11. Only a proof | B gets the tip, and there is no execution |
| 12. Competition | One receipt and one payment, whoever wins |
| 13. Restart of A, and then of B, with a request on the way | Executed once, and settled. `kubectl -n $NS rollout restart statefulset/<name>` is **LIVE** too |
| 14. Expiry, refund and withdrawal | The app gets its credit back, and withdraws it |
| 15. The stop time | Let the job stop the agents once, with somebody looking, and do not do it by hand unless it fails |

If another prover wins a tip, the payment to it is right. Write it down as that, and not as a failure or as a success of B.

### Mainnet, one profile at a time

In this order: `independent`, `combined`, `bundled`. Each one is a separate **LIVE** approval.

1. Before the first one, repeat 1 to 4 of Sepolia, with the smallest amounts that work.
2. Use the same app behavior, target gas, amounts and tips in the three, at similar hours, and the same number of requests. Use the split app with `independent`, and the combined app with the others.
3. Change the profile only when nothing is in flight, with a plan and an apply. **That restarts both nodes**, so check them again as in [step 5](#5-before-you-fund-the-operators).
4. In `bundled`, for each request write down the target block, the hashes of the proof and of the exit, their blocks and their order. The outcomes are: both in the target block in order, same block but builder not known, exit dropped, bundle missed, another prover won, and private fallback. **The same block does not prove that it was our bundle.**

### Stop at once if

- A call goes to an address or carries a value that is not ours, or a request is executed twice.
- The ETH of the publishers goes down faster than the budget, or anyone gets a payment that you cannot explain.
- An execution shows up in a public mempool on mainnet.
- A relayer restarts again and again, or its state is not `running` for more than a few minutes.
- The network itself has trouble. This is an experiment, so it goes last.

To stop: send no more requests, scale the agents to zero with `kubectl -n $NS scale deployment/operator-b-agent --replicas=0`, and apply `retiring`. The person with the approval can do this without asking again. Then go on with the next section.

## 7. Drain, recover the funds, and shut down

Only the first two steps depend on the stop time. The rest has no hurry, and the nodes stay on for as long as it takes.

1. **Stop sending requests.** Wait until each one is executed, expired or refunded.
2. **Wait until no proof runs, and stop the agents.** `admin prover_getJobs`, on the admin port of B, has no job with `isDiscretionary` in a state other than `completed`, `superseded`, `failed`, `stopped`, `cancelled` or `timed-out`. Then **LIVE:** plan and apply with the same profile and `AGENTS=0`. If the stop time comes first, the job does it, and the tip of a proof that was running is lost.
3. **Retire the relayers. LIVE:** plan and apply with `PROFILE=retiring`. It restarts both nodes, which execute and prove nothing more, and still settle and collect.
4. **Collect, in each operator.** `admin relayer_getPendingCollection` says what can be collected now, what is waiting and why. **LIVE (budget):** `admin relayer_collectPending` collects all that it can, paid by the relayer publishers of that operator. It ignores the limits of the automatic settlements, so it **can pay more gas than it collects**: look at the gas price first.
5. **Wait for the completion flag** of `relayer_getPendingCollection`. What waits for a proof or for a final L1 block needs time, and then another `relayer_collectPending`. **Unknown is not complete.** The flag only covers what that node has in its data, so a new volume can say that there is nothing left while there is.
6. **Withdraw the balances of the apps. LIVE:** `aztec relay-test withdraw`, and wait until the withdrawals are on L1, which takes a proof of the network. The requester pays, in Fee Juice on L2 and in ETH on L1. Do not ask a relayer to finish them, since none executes any more.
7. **Do the accounts.** For each account, the balances now and at the start. The differences have to match the reports: ETH spent by each publisher, AZTEC of each payee and of the prover ID, tips, refunds, Fee Juice. Explain what does not match before you go on.
8. **Return the funds. LIVE**, to the account that the approval names, and in this order, since a token transfer needs ETH in the account that sends it:

   1. If the prover ID has rewards in the rollup, claim them. Any account can pay for that, such as a prover publisher.
   2. From a relayer publisher of each operator, send ETH for one token transfer and one ETH transfer to its payee. From a prover publisher of B, to the prover ID.
   3. From both payees, the prover ID and the requester, send all the AZTEC.
   4. From every account, the ETH that is left: the deployer, the requester, the six publishers, both payees and the prover ID.

   The Fee Juice that is left on L2 cannot come back, so bridge little.
9. **Stop the nodes. LIVE:** `kubectl -n $NS scale statefulset/operator-a statefulset/operator-b-node statefulset/operator-b-broker --replicas=0`. The volumes stay. To start them again, scale them to 1.
10. **Keep the volumes for a month**, and then ask for approval to remove everything. The namespace has `prevent_destroy`, so it takes a change in the module, on purpose. Destroy the secrets last, once the accounts are empty.

**If something cannot be collected**, write down the request, the amount, why it waits and until when, and who follows it. Keep the nodes with route `none`, or their volumes and the mnemonics.

## Evidence

Keep all of this for each run, together, and without any secret in it:

- The approval, the image and its digest, the commit, the manifest, and the Terraform plan as text.
- What `check_relayers.sh --output` wrote for each profile.
- The JSON report of each run of `aztec relay-test`, with the hashes and the IDs of the requests.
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
- [ ] Both relayers were retired, up to the completion flag, and the funds are back, other than the gas.
- [ ] The accounts match the reports, and the cost of each scenario is known. The budget for mainnet uses those numbers.
- [ ] The image for mainnet is the one that was rehearsed, or the differences were reviewed.
- [ ] The accounts, the secrets and the contracts of mainnet are new, and the checks pass for the three profiles.
- [ ] There is an approval for mainnet, with its own window, budget and people.

Write the decision down with its reasons, also if it is a no.
