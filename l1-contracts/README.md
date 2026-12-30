# L1 Contracts

Solidity contracts that belong to this repository. The ones of the protocol, such as the rollup, are in [aztec-packages](https://github.com/AztecProtocol/aztec-packages).

| Path | What it holds |
|---|---|
| `src/relay` | The contracts that execute and settle relay requests, the one that deploys them, the ones through which provers submit proofs, and the target of requests that withdraw from Oxide |
| `src/relay/testing` | The targets and the resolver of the requests that test relayers on live networks. Not for production |
| `src/mock` | Contracts that only tests deploy, in Solidity or TypeScript |
| `test` | Forge tests |

## Relay execution

`execute` stores a receipt for later settlement. Use it for exits checked by `SubmissionGuard`, which reads the receipt.
For requests committed with `REQUIRE_PROVEN_FLAG`, `executeAndSettle` can use the same payment witness to execute and settle in one call.
The reimbursement formula keeps the receipt allowance from `execute`, which helps pay for settlement. The caller budgets separately for settlement gas. If settlement fails, the target call rolls back too.
After success, `getReceipt` returns zeros. Check the Outbox for consumption and the vault's `RequestSettled` event for payment details.

## Commands

```bash
./bootstrap.sh            # Build. Needs the npm dependencies of yarn-project: see below.
./bootstrap.sh test       # Format check, solhint, contract sizes, and the tests under the current and Amsterdam gas rules
./bootstrap.sh clean      # Delete the output

forge test --match-test <name> -vvv
forge fmt
FOUNDRY_PROFILE=amsterdam forge test
```

After changing a contract, run `yarn-project/bootstrap.sh` to update TypeScript too. It installs the npm dependencies, builds this project and then the packages. For a quicker update of a tree that is already built:

```bash
l1-contracts/bootstrap.sh
cd yarn-project
yarn workspace @aztec-labs/l1-contracts.js generate
yarn build
```

To build only this project in a new clone, run `yarn-project/bootstrap.sh install_deps` first.

## Dependencies

The sources of the protocol contracts, OpenZeppelin and forge-std come from the npm package `@aztec-foundation/l1-artifacts`, at the version pinned in the `resolutions` of `yarn-project/package.json`. There are no git submodules, and no second pin. The build fails if the installed package is not the pinned one, or if its solc or EVM versions are not the ones in `foundry.toml`. After moving the pin to a release with other versions, copy them here.

| Import | Path |
|---|---|
| `@aztec-node/` | `src/` |
| `@aztec/` | Sources of the protocol contracts |
| `@aztec-blob-lib/` | The blob library that those sources import. Only tests need it. |
| `@oz/` | OpenZeppelin |
| `forge-std/` | forge-std |

- Call deployed protocol contracts through the narrow interfaces `IAztecRollup`, `IAztecInbox` and `IAztecOutbox`. A test in `yarn-project/relay-lib` checks them against the ABIs of the pinned release.
- In tests, deploy protocol contracts from the artifacts in the package, with `deployCode`, and not with `new`. The latter would compile them with the settings of this project, so their gas and bytecode could differ from the deployed ones. Compiler profiles do not prevent it, since `new` uses the profile of the test.
- Tests that need a rollup extend `RollupFixture`. It has the published code of the rollup, and moves the chain by writing its storage, without proofs or attestations. Tests that submit proofs extend `DeployedRollupFixture` instead. It deploys the rollup with its constructor, and sends it real proposals and proofs, with the mock verifier and no committee.

## TypeScript

The package `@aztec-labs/l1-contracts.js` exports the ABI and bytecode of the contracts listed in its `scripts/generate.sh`, and also generates the browser-safe ABI subset in `yarn-project/relay-lib/src/abi.gen.ts`. Add new contracts to that list. The generated files are not in git.
