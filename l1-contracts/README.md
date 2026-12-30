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

## Deploying the relay contracts

`RelayFactory` creates a `RelayVault` and its first `RelayExecutor`, for anyone and for any rollup. Neither can be upgraded, and the ledger on L2, the vault and the executor know each other for good. So the order matters, and `aztec relay-contracts` follows it:

1. Choose [the factory](#the-factory): `production` for deployments that others will use, and `development` for anything else. Any L1 account with ETH can send the transactions, since the addresses do not depend on it.
2. **Prepare.** This computes all the addresses, and saves them in a manifest with everything that the ledger needs. It also saves the compiled ledger next to it, in `relay.json.ledger.json`. It sends nothing.

   ```bash
   aztec relay-contracts prepare --l1-rpc-urls <urls> --l1-chain-id <id> --factory <production|development> \
     --rollup <address> --rollup-version <version> --governance <address> --registry-address <address> \
     --manifest relay.json
   ```

3. Check the rollup, the token and the governance of the manifest with the lists below, since a mistake in any of them needs a new deployment. **Keep a copy of the manifest and of the compiled ledger**: without them, it is hard to deploy the ledger that the vault is for, or to use it.
4. **Deploy on L1.** This sends one transaction to the factory, and another one before it if the chain does not have the factory yet. The key of the account goes in `PRIVATE_KEY` or `MNEMONIC`, or in the options with the same names.

   ```bash
   aztec relay-contracts deploy --l1-rpc-urls <urls> --manifest relay.json
   ```

   If it stops or fails, run it again with the same manifest, from any account: the factory deploys each vault only once, and a failed transaction does not change the addresses. The exception is when [somebody else took them](#if-somebody-else-takes-the-addresses).
5. **Verify** once the transaction is final, and do the rest of the checklist by hand. The command says what is left.

   ```bash
   aztec relay-contracts verify --new --l1-rpc-urls <urls> --registry-address <address> --manifest relay.json
   ```

6. **Deploy the ledger on L2.** The command verifies the L1 contracts again, and refuses if anything is wrong. Any L2 account with Fee Juice can pay. Its key goes in `SECRET_KEY`, or in `--secret-key`.

   ```bash
   aztec relay-contracts deploy-ledger --l1-rpc-urls <urls> --node-url <url> --registry-address <address> --manifest relay.json
   ```

7. Go through the list of the ledger before anyone deposits real funds. Then add the manifest to the table of `@aztec-labs/relay-lib`, where apps find it. That does not make it [the default of relayers](../yarn-project/relay-lib/README.md#the-default-deployment-of-a-rollup), which is a separate decision.

Anyone can check a deployment, with its manifest or only with the address of its vault, using the release that deployed it:

```bash
aztec relay-contracts verify --l1-rpc-urls <urls> --node-url <url> --registry-address <address> --vault <address> --from-block <block>
```

The address of the ledger depends on its class, and so on the exact bytecode that the compiler made. `deploy` and `deploy-ledger` refuse a manifest with another class than the one of the release, so do every step with the same release.

| Transaction | Gas before Amsterdam | Gas with its rules | Calldata |
|---|---|---|---|
| Factory, once per chain | 0.44M | 3.0M | 1.9 KB |
| Vault and executor | 4.9M | 34.4M | 26 KB |

Nearly all of it is for the size of the code. Both fit in a transaction: the limit is 16.8M gas before Amsterdam, and its rules only apply that limit to execution, not to new code. The command simulates each transaction with the rules of the chain, so the RPC has to support `eth_simulateV1` with that gas.

### The factory

`RelayFactory` has no owner, funds or rights over what it deploys. It only accepts the creation code of the vault and the executor of its release, which each deployment sends as calldata, since both together do not fit in the code of a contract. It creates the executor and then the vault, or nothing at all if anything fails.

- **Its address is the same on every chain.** It comes from its creation code and a salt, through the [deterministic deployment proxy](https://github.com/Arachnid/deterministic-deployment-proxy), so it does not matter who deploys it. `computeRelayFactoryAddress` of `@aztec-labs/relay-lib` returns it.
- **The addresses of a pair come from the factory and from how many pairs it made before**, and not from the account or the arguments. That breaks the circle: the address of the ledger depends on the one of the vault, which has the address of the ledger. On two chains, the same number leads to the same addresses.
- **There are two factories** with the same code, `production` with a salt of zero and `development` with a salt of one. So experiments do not move the addresses of real deployments. The manifest says which one it is for, `verify` shows it, and the table of known deployments rejects the ones of `development`.
- **Any change to the vault or the executor needs a new factory.** `RelayFactory.sol` has the hashes of their creation code, and a forge test fails if they are out of date. Get the new ones with `cast keccak $(forge inspect <contract> bytecode)`. After changing them, or anything else in the factory, update `RELAY_FACTORY_CODE_HASH` in `relay-lib` the same way.

### If somebody else takes the addresses

Nothing reserves the predicted addresses. Anyone can deploy with the same factory first, by chance or on purpose, for another rollup, ledger or governance. **That vault is not yours, even if its address is the one of your manifest**, and neither the event of the factory nor a ledger on L2 at the expected address says otherwise. The commands compare the values of the vault with the manifest:

- `deploy` fails, and says what is different. While that is not final, wait: the block can still be replaced, and then your transaction could work.
- Once it is final, no transaction for that manifest can ever work, not even one that is still pending, since the factory never goes back. Only then prepare another manifest. It has other addresses for the vault, the executor **and the ledger**.
- To make it harder to do on purpose, send the transaction through an RPC that does not publish it before it is included.

### Checklist

`aztec relay-contracts verify` checks everything here, other than what is marked as *by hand*. For those, read from the chain, and compare with values from another source than the manifest.

**Code**

- [ ] The factory is at the address that results from its creation code, built from the release commit, and from the salt of `production`. For tests, it can be the one of `development`.
- [ ] The code of the factory, the vault and the executor is the `deployedBytecode` of that build, other than the immutable values.
- [ ] The factory emitted `RelayDeployed` with the vault. The vault and the executor have the addresses that result from the factory and the number of the deployment.

**Vault**

- [ ] `ROLLUP` is the canonical rollup of the network, and `VERSION`, `INBOX`, `OUTBOX` and `AZTEC` are what that rollup returns.
- [ ] That rollup has the `getVkTreeRoot` and `getProtocolContractsHash` of the release.
- [ ] `LEDGER` is the computed address of the ledger.
- [ ] *By hand:* `GOVERNANCE` is the intended account, exists on this chain, and can make calls. It can never be changed.
- [ ] `DOMAIN` and `WITHDRAWAL_DOMAIN` are the values that `computeRelayDomain` and `computeWithdrawalDomain` of `relay-lib` return for this deployment.
- [ ] `getExecutionAuthority(0)` is the executor. The vault has no other `ExecutionAuthorityRegistered` event up to the latest block.
- [ ] `getFeePolicy` returns zeros for the largest `uint40`, which also covers the fees that are already scheduled. The vault has no `FeePolicyScheduled` event up to the latest block.

**Executor**

- [ ] `ROLLUP`, `VERSION`, `OUTBOX`, `LEDGER` and `DOMAIN` are the same as in the vault, `VAULT` is the vault, and `AUTHORITY_ID` is zero.
- [ ] *By hand:* No contract or account of this deployment, the protocol or its governance gives it funds, allowances or permissions, and none ever will. It makes any call that anyone asks for, so anyone could use them. Tokens that a stranger sends to it do no harm.

**AZTEC token**

- [ ] *By hand:* Its code, and the code behind it if it is a proxy, transfers exact amounts. It has no pause, no fees, no hooks, and no restrictions on senders or recipients. Nobody can add them later.

**Ledger**

- [ ] The address of its instance is `LEDGER`, and its `immutables_hash` is the address of the vault.
- [ ] Its original and current classes are the one built from the release commit. Its initialization hash is zero, and its public keys are the default ones.
- [ ] *By hand:* Once it is deployed, a small deposit becomes the balance of an app, a request of that app is executed and settled, and a withdrawal brings back the rest.

## Deploying the proof forwarder

The vault pays the tip for a fast proof only if it knows about the proof in time. `RelayProofForwarder` submits a proof to the rollup and records it in the vault, in one transaction. A prover node with the vault in `RELAYER_VAULT_ADDRESS` finds it by itself once it is deployed, and sends its proofs straight to the rollup until then. See the README of `yarn-project/prover-node`.

It belongs to a vault, and takes the rollup from it. It has no owner, state or funds, and anyone can use it, so one per vault is enough. Anyone can deploy it once the vault exists, from any account, with its key in `PRIVATE_KEY` or `MNEMONIC`:

```bash
aztec relay-contracts deploy-forwarder --l1-rpc-urls <urls> --manifest relay.json
```

It prints the address, and adds it to the manifest. The address comes from the bytecode and the vault, through the [deterministic deployment proxy](https://github.com/Arachnid/deterministic-deployment-proxy), so running it again finds the same contract. `aztec relay-contracts verify` then checks its code, its vault and its rollup too.

- **The proof comes first.** If the rollup rejects a proof, the transaction fails with the same error. If the vault fails to record it, the proof stays, and the forwarder emits `ProofNotRecorded`. Anyone can then call `recordProvenCheckpoint` of the vault, but neither the prover node nor the relayer does.
- **A proof can ask for a minimum.** `submitEpochRootProofGuarded` does the same, but fails unless the proof moves the proven tip by at least some checkpoints when it is mined. It is for proofs that are only worth their gas if they prove something new. It checks that before the verification, so a proof that comes too late costs little gas. A prover that has to prove an epoch uses `submitEpochRootProof`, which also takes a proof of what is proven already.
- **The prover is the one in the proof.** The rollup never looks at who calls it, so the forwarder changes nothing about rewards.
- **Gas.** It sets aside about 370,000 gas for the vault before it calls the rollup, so a transaction needs a limit that is higher by about 380,000. There is no limit at which the proof succeeds and there is too little gas to record it, so gas estimates are safe. What it does not use is not paid for. The guard adds about 30,000 gas. The first record of an epoch adds about 65,000 gas to a proof before Amsterdam, and about 155,000 with its rules.

## Deploying the submission guard

Some proofs are only worth their gas if the prover also earns the executions that they make possible. `SubmissionGuard` is for a prover that sends such a proof and those executions in one private bundle. The relayer uses it with [`RELAYER_PARTIAL_PROOFS_EXITS=guarded`](../yarn-project/relayer/README.md#exits-that-pay-for-a-proof). The bundle has three parts, in this order:

1. `submitProof` sends the proof through the proof forwarder. It fails, before it verifies the proof, if anything is not as in the plan of the prover: the block and the one before it, the proven tip, the deadline of the latency tips, or an execution that is there already. After the proof it checks that the prover is the first one for all the new checkpoints and, if the plan counts on latency tips, that the vault recorded them now.
2. The executions, from other accounts.
3. `assertTips` fails unless `submitProof` had the same plan in the same block, and enough of the executions paid the account of the prover. One that is missing, or that pays somebody else, adds nothing. One that pays less than its minimum makes it fail, so that the others cannot hide a loss.

**It is not atomic. If `assertTips` fails or is missing, L1 keeps the proof, and the prover pays for it.** Only a builder that includes a bundle as a whole or not at all, and drops it if one of these two transactions fails, prevents that. The most that a prover can lose is the gas limit times the highest fee of every transaction that it signed for the bundle, also the executions.

It belongs to a proof forwarder, and takes the vault, the rollup and the first executor of the vault from it. It has no owner and no funds, and only remembers the last plan of each account. Anyone can deploy it after the forwarder, and use it:

```bash
aztec relay-contracts deploy-guard --l1-rpc-urls <urls> --manifest relay.json
```

It prints the address, and adds it to the manifest. The address comes from the bytecode and the forwarder, so running it again finds the same contract. `aztec relay-contracts verify` then checks its code and its four addresses.

- **The account that sends both transactions has to be the one of the plan, and cannot have code.** So an account with an EIP-7702 delegation cannot use it.
- **Each account can have one plan in each block**, with up to 8 executions. All that the prover signs for the bundle has to be in it, with a weight of zero if the proof does not depend on it.
- **It does not check the protocol fee.** The vault only takes changes for deadlines more than 7 days ahead, so a plan should have no tip with a later deadline.
- **It does not check the price of AZTEC.** The weights are in wei, at the price that the prover expects. A proposal in the same block can change that price, by 1% at most.
- **Gas.** Both transactions together add about 109,000 gas to the proof with one execution, and 189,000 with eight. With the rules of Amsterdam it is about 125,000 and 206,000. The first plan of an account adds 17,000 more, or 98,000 with Amsterdam.

## Deploying the adapter for Oxide

Relay requests withdraw from Oxide portals through `OxideWithdrawalAdapter`. It has no constructor arguments, state or permissions, so one contract serves all the portals and executors of a chain, and it has the same address on all chains: `OXIDE_WITHDRAWAL_ADAPTER_ADDRESS` of `@aztec-labs/relay-lib`. Relayers only know that address, so a request for another copy of the contract is never executed.

Anyone can deploy it, before or after the relay contracts, by sending its creation code to the [deterministic deployment proxy](https://github.com/Arachnid/deterministic-deployment-proxy) with a salt of zero:

```bash
cast send 0x4e59b44847b379578588920ca78fbf26c0b4956c \
  "$(cast concat-hex "$(cast to-bytes32 0)" "$(forge inspect OxideWithdrawalAdapter bytecode)")"
```

The address depends on the bytecode, so any change to the contract or to the settings of the compiler moves it, and a test in `yarn-project/relay-lib` then fails. A new address needs a new deployment on every chain, and a release of the node. Requests for the old one are no longer executed after that release.

## TypeScript

The package `@aztec-labs/l1-contracts.js` exports the ABI and bytecode of the contracts listed in its `scripts/generate.sh`, and also generates the browser-safe ABI subset in `yarn-project/relay-lib/src/abi.gen.ts`. Add new contracts to that list. The generated files are not in git.
