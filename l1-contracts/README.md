# L1 Contracts

Solidity contracts that belong to this repository. The ones of the protocol, such as the rollup, are in [aztec-packages](https://github.com/AztecProtocol/aztec-packages).

| Path | What it holds |
|---|---|
| `src/relay` | The contracts that execute and settle relay requests, the one that deploys them, and the target of requests that withdraw from Oxide |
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
- Tests that need a rollup extend `RollupFixture`. It has the published code of the rollup, and moves the chain by writing its storage, without proofs or attestations. Tests that submit proofs extend `DeployedRollupFixture` instead. It deploys the rollup with its constructor, and sends it real proposals and proofs, with the mock verifier and no committee.

## Deploying the relay contracts

`RelayDeployer` creates a `RelayVault` and its first `RelayExecutor` from its constructor. Neither can be upgraded, and the ledger on L2, the vault and the executor know each other for good. So the order matters:

1. Choose an account for this only, without code (no EIP-7702 delegation) or pending transactions. Predict the address of the vault from it and its next nonce. In TypeScript, use `computeRelayContractAddresses` of `@aztec-labs/relay-lib`.
2. Compute the address that the ledger will have on L2. Its `immutables_hash` is the address of the vault. Keep every other value of the instance too, such as its salt and class: without them, nobody can deploy the ledger at that address.
3. Check the rollup, the token, the governance and the instance of the ledger with the lists below, since a mistake in any of them needs a new deployment.
4. Deploy `RelayDeployer` with the rollup, the ledger, the governance and the predicted vault. The account has to send the transaction itself, without a recipient: a factory or a multisig leads to other addresses. A failed transaction uses the nonce too, so go back to the first step.
5. Wait until the transaction is finalized, and go through the whole checklist.
6. Only then deploy the ledger. Go through its list before anyone deposits real funds.

The deployment takes about 5M gas before Amsterdam, and about 35M with its rules, nearly all of it for the size of the code. Simulate it with the rules of the chain, and set a gas limit with some margin: some tools estimate with older rules, and some nodes and wallets limit the gas of a transaction.

### Checklist

Read everything from the chain, and compare it with values from another source than the deployment script.

**Code**

- [ ] The transaction has no recipient, and the contract that it created is the predicted deployer.
- [ ] The input of the transaction is the creation code of `RelayDeployer`, built from the release commit, followed by the intended arguments.
- [ ] The code of the vault and of the executor is the `deployedBytecode` of that build, other than the immutable values.
- [ ] `VAULT` and `EXECUTOR` of the deployer are the predicted addresses.

**Vault**

- [ ] `ROLLUP` is the canonical rollup of the network, and `VERSION`, `INBOX`, `OUTBOX` and `AZTEC` are what that rollup returns.
- [ ] `LEDGER` is the computed address of the ledger.
- [ ] `GOVERNANCE` is the intended account, exists on this chain, and can make calls. It can never be changed.
- [ ] `DOMAIN` and `WITHDRAWAL_DOMAIN` are the values that `computeRelayDomain` and `computeWithdrawalDomain` of `relay-lib` return for this deployment.
- [ ] `getExecutionAuthority(0)` is the executor. The vault has no other `ExecutionAuthorityRegistered` event up to the latest block.
- [ ] `getFeePolicy` returns zeros for the largest `uint40`, which also covers the fees that are already scheduled. The vault has no `FeePolicyScheduled` event up to the latest block.

**Executor**

- [ ] `ROLLUP`, `VERSION`, `OUTBOX`, `LEDGER` and `DOMAIN` are the same as in the vault, `VAULT` is the vault, and `AUTHORITY_ID` is zero.
- [ ] No contract or account of this deployment, the protocol or its governance gives it funds, allowances or permissions, and none ever will. It makes any call that anyone asks for, so anyone could use them. Tokens that a stranger sends to it do no harm.

**AZTEC token**

- [ ] Its code, and the code behind it if it is a proxy, transfers exact amounts. It has no pause, no fees, no hooks, and no restrictions on senders or recipients. Nobody can add them later.

**Ledger**

- [ ] The address of its instance is `LEDGER`, and its `immutables_hash` is the address of the vault.
- [ ] Its original and current classes are the one built from the release commit. Its initialization hash is zero, and its public keys are the default ones.
- [ ] Once it is deployed, a small deposit becomes the balance of an app, a request of that app is executed and settled, and a withdrawal brings back the rest.

## Deploying the proof forwarder

The vault pays the tip for a fast proof only if it knows about the proof in time. `RelayProofForwarder` submits a proof to the rollup and records it in the vault, in one transaction. A prover node uses it if `PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS` has its address: see the README of `yarn-project/prover-node`.

It belongs to a vault, and takes the rollup from it. It has no owner, state or funds, and anyone can use it, so one per vault is enough. Anyone can deploy it once the vault exists, from any account:

```bash
forge create src/relay/RelayProofForwarder.sol:RelayProofForwarder \
  --rpc-url <url> --private-key <key> --broadcast --constructor-args <vault>
```

The output has its address, as `Deployed to`. Check that its code is the `deployedBytecode` of the release, other than the immutable values, and that its `VAULT` and `ROLLUP` are the intended ones.

- **The proof comes first.** If the rollup rejects a proof, the transaction fails with the same error. If the vault fails to record it, the proof stays, and the forwarder emits `ProofNotRecorded`. Anyone can then call `recordProvenCheckpoint` of the vault.
- **The prover is the one in the proof.** The rollup never looks at who calls it, so the forwarder changes nothing about rewards.
- **Gas.** It sets aside about 370,000 gas for the vault before it calls the rollup, so a transaction needs a limit that is higher by about 380,000. There is no limit at which the proof succeeds and there is too little gas to record it, so gas estimates are safe. What it does not use is not paid for. The first record of an epoch adds about 65,000 gas to a proof before Amsterdam, and about 155,000 with its rules.

## Deploying the adapter for Oxide

Relay requests withdraw from Oxide portals through `OxideWithdrawalAdapter`. It has no constructor arguments, state or permissions, so one contract serves all the portals and executors of a chain, and it has the same address on all chains: `OXIDE_WITHDRAWAL_ADAPTER_ADDRESS` of `@aztec-labs/relay-lib`. Relayers only know that address, so a request for another copy of the contract is never executed.

Anyone can deploy it, before or after the relay contracts, by sending its creation code to the [deterministic deployment proxy](https://github.com/Arachnid/deterministic-deployment-proxy) with a salt of zero:

```bash
cast send 0x4e59b44847b379578588920ca78fbf26c0b4956c \
  "$(cast concat-hex "$(cast to-bytes32 0)" "$(forge inspect OxideWithdrawalAdapter bytecode)")"
```

The address depends on the bytecode, so any change to the contract or to the settings of the compiler moves it, and a test in `yarn-project/relay-lib` then fails. A new address needs a new deployment on every chain, and a release of the node. Requests for the old one are no longer executed after that release.

## TypeScript

The package `@aztec-labs/l1-contracts.js` exports the ABI and bytecode of the contracts listed in its `scripts/generate.sh`. Add new contracts to that list. The generated files are not in git.
