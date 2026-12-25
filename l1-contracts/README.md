# L1 Contracts

Solidity contracts that belong to this repository. The ones of the protocol, such as the rollup, are in [aztec-packages](https://github.com/AztecProtocol/aztec-packages).

| Path | What it holds |
|---|---|
| `src/relay` | The contracts that execute and settle relay requests, and the one that deploys them |
| `src/mock` | Contracts that only tests deploy, in Solidity or TypeScript |
| `test` | Forge tests |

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
- Tests that need a rollup extend `RollupFixture`. It has the published code of the rollup, and moves the chain by writing its storage, without proofs or attestations.

## Deploying the relay contracts

`RelayDeployer` creates a `RelayVault` and its first `RelayExecutor` from its constructor. Neither can be upgraded, and the ledger on L2, the vault and the executor know each other for good. So the order matters:

1. Predict the address of the vault from the account that deploys and its next nonce. In TypeScript, use `computeRelayContractAddresses` of `@aztec-labs/relay-lib`.
2. Compute the address that the ledger will have on L2. Its `immutables_hash` is the address of the vault.
3. Deploy `RelayDeployer` with the rollup, the ledger, the governance and the predicted vault. The account has to send the transaction itself, without a recipient: a factory or a multisig leads to other addresses. A failed transaction uses the nonce too, so go back to the first step.
4. Wait until the transaction is finalized, and go through the checklist.
5. Only then deploy the ledger, and only after that deposit funds.

The deployment takes about 5M gas before Amsterdam, and 35M with its rules, nearly all of it for the size of the code. Set the gas limit by hand if the tools do not know the rules of the chain.

### Checklist

Read everything from the chain, and compare it with values from another source than the deployment script.

**Code**

- [ ] The input of the transaction is the creation code of `RelayDeployer`, built from the release commit, followed by the intended arguments.
- [ ] The code of the vault and of the executor is the `deployedBytecode` of that build, other than the immutable values.
- [ ] `VAULT` and `EXECUTOR` of the deployer are the predicted addresses.

**Vault**

- [ ] `ROLLUP` is the canonical rollup of the network, and `VERSION`, `INBOX`, `OUTBOX` and `AZTEC` are what that rollup returns.
- [ ] `LEDGER` is the computed address of the ledger.
- [ ] `GOVERNANCE` is the intended account, exists on this chain, and can make calls. It can never be changed.
- [ ] `DOMAIN` and `WITHDRAWAL_DOMAIN` are the values that `computeRelayDomain` and `computeWithdrawalDomain` of `relay-lib` return for this deployment.
- [ ] `getExecutionAuthority(0)` is the executor. There is no other `ExecutionAuthorityRegistered` event.
- [ ] `getFeePolicy` returns zeros for any deadline. There is no `FeePolicyScheduled` event.

**Executor**

- [ ] `ROLLUP`, `VERSION`, `OUTBOX`, `LEDGER` and `DOMAIN` are the same as in the vault, `VAULT` is the vault, and `AUTHORITY_ID` is zero.
- [ ] It has no funds, allowances or permissions in any contract, and nothing will ever give it any. It makes any call that anyone asks for, so anyone could use them.

**AZTEC token**

- [ ] Its code, and the code behind it if it is a proxy, transfers exact amounts. It has no pause, no fees, no hooks, and no restrictions on senders or recipients. Nobody can add them later.

**Ledger, once it is deployed on L2**

- [ ] Its address is `LEDGER`, and its class is the one built from the release commit.
- [ ] The `immutables_hash` of its instance is the address of the vault.
- [ ] Before anyone deposits more, a small deposit becomes the balance of an app, and a withdrawal by that app brings it back.

## TypeScript

The package `@aztec-labs/l1-contracts.js` exports the ABI and bytecode of the contracts listed in its `scripts/generate.sh`. Add new contracts to that list. The generated files are not in git.
