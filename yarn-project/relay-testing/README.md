# Relay Testing

What it takes to test relayers on a live network: L1 and L2 contracts that make real relay requests, and a server that resolves their arguments. Not for production.

The contracts are in [`l1-contracts/src/relay/testing`](../../l1-contracts/src/relay/testing), `relay_scenario_app_contract` and `relay_test_bridge_contract`. This package computes their addresses, builds the same requests that they make, and has the server. **It sends no transactions**, so whoever uses it can save what it is going to do first.

| Module | What it does |
|---|---|
| `l1_fixtures` | Computes the address and the creation code of each L1 contract, and checks that they are deployed |
| `l2_fixtures` | Computes the address and the arguments of the token, its bridge and the apps |
| `requests` | Builds what each function of the app requests, to know its ID and cost before the transaction and settle it after |
| `scenarios` | The scenarios of the server, and the URLs that select them |
| `answers` | Computes the answer that the L1 contracts expect for a question |
| `server` | The server. It is only in `@aztec-labs/relay-testing/server` |

## Setup

All the addresses are known before the first transaction, and anyone can deploy the contracts without getting any power over them. After a failure, compute them again with the same parameters and continue.

1. Deploy the L1 contracts of `computeL1Fixtures` through the deterministic deployment proxy, and the L2 ones of `computeL2TokenFixtures` and `computeScenarioApp` with `universalDeploy`. There is one app per scenario, so that an operator can choose with `RELAYER_ALLOWED_APPS` which ones to execute.
2. As the first admin of the token, call `set_minter(bridge, true)`, `set_minter(admin, false)` and `set_admin(bridge)`. Then nobody can mint without a deposit on L1.
3. As the operator on L1, call `initialize` in the portal with the address of the bridge. It works once. `findL1FixtureProblems` returns an empty list when all of it is right.

## Who can do what

- Only the operator can make an app request, exit or withdraw. The app withdraws from the ledger only to its `recovery` account.
- The sweeps and the portal only pay the recipient that they were deployed with, whoever calls them. **Anyone can call them before the relayer does**. The tokens get to the same place, but the request then expires and its funds go back to the app.
- Only the operator can deposit for a sweep, because the ID of a run is public on L2 before its deposit, and a run works once.
- Only the operator can claim deposits on L2, so the secret of their messages is public, and the portal always uses the same one.
- An exit needs the authorization of the operator for the bridge to burn the tokens, with the salt of the request as its nonce.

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
