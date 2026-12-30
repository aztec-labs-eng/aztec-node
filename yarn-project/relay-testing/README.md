# Relay Testing

What it takes to test relayers on a live network: L1 and L2 contracts that make real relay requests, and a server that resolves their arguments. Not for production.

The contracts are in [`l1-contracts/src/relay/testing`](../../l1-contracts/src/relay/testing), `relay_scenario_app_contract` and `relay_test_bridge_contract`. This package computes their addresses, builds the same requests that they make, and has the server. Only `live` sends transactions: it sets up the contracts, makes requests, and reports what became of them. `aztec relay-test` and the tests in `end-to-end/src/spartan/relayer` use it.

| Module | What it does |
|---|---|
| `l1_fixtures` | Computes the address and the creation code of each L1 contract, and checks that they are deployed |
| `l2_fixtures` | Computes the address and the arguments of the token, its bridge and the apps |
| `requests` | Builds what each function of the app requests, to know its ID and cost before the transaction and settle it after |
| `scenarios` | The scenarios of the server, and the URLs that select them |
| `answers` | Computes the answer that the L1 contracts expect for a question |
| `server` | The server. It is only in `@aztec-labs/relay-testing/server` |
| `live` | What runs a test on a live network. It is only in `@aztec-labs/relay-testing/live` |

## Setup

`setUpLiveTest` does all of this. All the addresses are known before the first transaction, and anyone can deploy the contracts without getting any power over them. After a failure, compute them again with the same parameters and continue.

1. Deploy the L1 contracts of `computeL1Fixtures` through the deterministic deployment proxy, and the L2 ones of `computeL2TokenFixtures` and `computeScenarioApp` with `universalDeploy`. There is one app per scenario, so that an operator can choose with `RELAYER_ALLOWED_APPS` which ones to execute.
2. As the first admin of the token, call `set_minter(bridge, true)`, `set_minter(admin, false)` and `set_admin(bridge)`. Then nobody can mint without a deposit on L1.
3. As the operator on L1, call `initialize` in the portal with the address of the bridge. It works once. `findL1FixtureProblems` returns an empty list when all of it is right.

## Who can do what

- Only the operator can make an app request, exit or withdraw. The app withdraws from the ledger only to its `recovery` account.
- The sweeps and the portal only pay the recipient that they were deployed with, whoever calls them. **Anyone can call them before the relayer does**. The tokens get to the same place, but the request then expires and its funds go back to the app.
- Only the operator can deposit for a sweep, because the ID of a run is public on L2 before its deposit, and a run works once.
- Only the operator can claim deposits on L2, so the secret of their messages is public, and the portal always uses the same one.
- An exit needs the authorization of the operator for the bridge to burn the tokens, with the salt of the request as its nonce.

## Live tests

`aztec relay-test --help` lists the commands. `aztec --help` does not, since they are only for whoever operates the tests.

| Command | What it does |
|---|---|
| `setup` | Deploys the contracts, reads back what they were set to, and only then deposits for the apps |
| `wave <name> <cases...>` | Default for Sepolia and mainnet. Submit compatible cases in order and follow them together. Each request has its own report |
| `run <scenario>` | For a standalone diagnostic. Makes a request, follows it until the vault settles it, and saves a report. Again with the same options, it goes on with that request or makes its report again. **Only `--new` pays for another one** |
| `status [id]`, `balances`, `report` | Only read, also while another command runs |
| `withdraw` | Takes the AZTEC of the apps back to L1 |

They need the manifest of a deployment of the `development` factory, and refuse any other. On L1 mainnet they also need `--mainnet`, `--max-eth` and `--max-aztec`. The limits are for everything in the directory. A transaction counts for the most that it can cost until its block is final, about four times what it ends up costing, so `--max-eth` needs that margin. There is no limit for the Fee Juice of the L2 account.

### Running a wave

See the [live runbook](../../spartan/terraform/deploy-relayers/RUNBOOK.md#run-compatible-requests-together) for funding,
network checks and examples. Use one writer per requester. Each request waits for a checkpoint, then the next can start
while relayers work. Read-only checks run concurrently. Delayed deposits, refunds and journal writes run in order.

Use a fresh name for each paid measurement. Resume by repeating the same name, cases in order, operators, tip and
`--send-until` UTC cutoff. The cutoff stops new requests. Follow outstanding requests through settlement and record
skipped cases separately. A second `wave` name or a standalone `run` can pay for a new request.

A wave takes up to eight cases. To allow several tips to share a proof, pass `--shared-proof` and budget
`--latency-tip` per tipped request. Only `split` and `combined` may repeat with this flag. Keep controls and operator
restarts separate. Compare events by request ID and count shared transactions once by chain and hash. Reconcile
account balances across the wave.

### The L2 account

It has to be deployed and have Fee Juice before the setup. `aztec-wallet create-account` creates it. **The address depends on the type of the account and not only on its key**, so the commands take the address that `aztec-wallet` printed in `--account`, and stop if their own is another one. They never bridge Fee Juice.

### The journal

The directory of a test has everything that it did and is about to do. Each transaction is there, signed, before it is sent, and so is each request with its ID. After any failure, **run the same command again with the same directory**:

- What the chain has already is not sent again.
- A transaction without an outcome is sent again with the same bytes. It gets a new one only when the old one cannot have an effect any more: on L1, when it reverted, and that is final. On L2, when it expired, its anchor block is not in the chain, or the node says that it is not valid. A node that fails or is behind is no reason for a new one.
- A run keeps the terms and the ID of its request. Other terms need another run.
- The journal has the addresses of the apps. **Finish with the version that did the setup**: another one can have other apps, and then it stops, since it cannot call the ones with the AZTEC.

An L1 transaction can pay four times the base fee of when it was signed, and **it never gets a higher fee**. `status` says if one waits, and why. If the base fee is over what it pays, either wait for it to fall, or replace it by hand:

1. From the L1 account of the tests, send a transaction to itself with no value, the nonce that `status` prints, and both fees at least 10% higher. Its cost does not count for the limits.
2. Wait until its block is final, about 15 minutes.
3. Run again the command that was waiting. It stops and names the transaction that it lost and its step. **Check in an explorer that the nonce was used by yours and not by that one.** Then remove the step from `operations` in `journal.json`, and run the command again.

If the old one gets into a block instead, there is nothing to do: the same command goes on with it.

Only one process can send with a directory at a time, and nothing else can use the L1 account meanwhile. A process that was killed leaves its lock behind, and the error of the next one names the process, its host and when it started. Delete the file only if that process does not run any more. It has no keys, but do not lose it or share it: the relay requests that it has are the only record of what to get back.

### Reports

There is a JSON file for each run in `reports`, whose format is `runReportSchema`. It comes from what both chains say. The logs of the operators, with `report --operator-logs`, only add when a proof started and what happened with each bundle.

- `problems` is empty unless something happened that never should, such as two executions or a payment to the wrong account, or a check could not be done.
- What the recipient got comes from the event of the target. `balances` are the ones of when the report is made, and other runs change them too.
- If another prover has the first proof, `provenBy` is `somebody else` and the tip goes to it. That is right, and it is not a success of the operator.
- If somebody else makes the call before the relayer, `execution` is `done-by-somebody-else`, and the request then expires.
- **A proof and an exit in the same block do not show that a bundle worked**, so `bundle` is `unknown` without the logs of the operator that made it.

### Standalone Spartan tests

```bash
spartan/bootstrap.sh single_test relayers-sepolia relayer/calls.test.ts
```

`end-to-end/src/spartan/relayer/config.ts` lists the variables that they need. They use the directory of `aztec relay-test setup`, never run on L1 mainnet, and are in no list of tests. Run `refusals` first. `restart` asks a person to restart a node, and waits.

## The server

```bash
node dest/server/start.js
```

It speaks HTTP, and needs something in front of it with the certificate of its host name. Relayers only use HTTPS, on port 443.

| Variable | Default | |
|---|---|---|
| `RELAY_TEST_SERVER_PORT` | `8080` | |
| `RELAY_TEST_SERVER_HOST` | `0.0.0.0` | Address to listen on |

`GET /health` answers with status 200. A POST to `/<scenario>` answers a question, from the body that a relayer sends to the server of a request or to the gateway of a resolver:

| Scenario | What the server does |
|---|---|
| `ok` | Answers |
| `delay-<ms>` | Answers after up to 10,000 ms. Relayers wait for 5,000 |
| `fail-<n>` | Answers up to 10 times with status 503, and then right. It counts for each relay request |
| `bad-json`, `bad-hex`, `bad-type`, `bad-status` | Answers with something that relayers do not accept |
| `wrong-answer` | Answers with something that only the L1 contracts reject |
| `too-large` | Answers with more than relayers read |

Anyone can call it. It has no secrets and makes no requests, and the scenarios are fixed. It answers at most 32 requests at once and the others get status 503. It keeps its counters in memory, for the last 10,000 relay requests, so **run only one instance** behind a host name. A restart makes it fail again.
