# Relay Deployment

Deploys the contracts by which L2 contracts pay for L1 calls, and checks deployments. The `aztec relay-contracts` commands, the tests and the fixtures use the same functions. See [Deploying the relay contracts](../../l1-contracts/README.md#deploying-the-relay-contracts) for the steps and the commands.

**A mistake loses funds for good**: the vault, its first executor and the ledger know each other forever, and none can be changed.

| Module | What it does |
|---|---|
| `prepare` | Computes the addresses of a deployment, and makes its manifest. Only reads |
| `deploy` | Deploys the vault and its executor on L1, and their factory if it is not there |
| `proxy` | Deploys a contract through the deterministic deployment proxy |
| `forwarder` | Deploys the contract with which provers record their proofs |
| `forwarder-address` | Computes the address of that contract from the vault. Prover nodes use it too, from `@aztec-labs/relay-deployment/forwarder-address`, so that they look where it is deployed |
| `submission-guard` | Deploys the contract that makes a proof depend on the executions that pay for it, and finds it for a node, with a check of its code and of what it is for. Its address comes from the forwarder |
| `ledger` | Deploys the ledger on L2, and keeps the compiled ledger with a manifest. It has the compiled contract, so it is only in `@aztec-labs/relay-deployment/ledger` |
| `verify` | Compares a deployment with its manifest and with the code of this release |
| `find` | Makes a manifest from what is on L1, given the vault |
| `bindings` | What a vault was deployed for, which relayers also compare with their node |

The manifest is `RelayManifest`, in `@aztec-labs/relay-lib`. It has no secrets.

## One deployment per manifest

The addresses of the L1 contracts come from a factory and how many deployments it made before, and the one of the ledger from the vault. So the manifest is complete before the first transaction, and **has to be saved before it**: `prepareRelayDeployment` only returns it.

- The factory only accepts the vault of a manifest if it is its next one. So at most one deployment can work, no matter how many transactions there are for it, or from which accounts. After any failure, run `deployRelayContracts` again with the same manifest.
- To not pay for a transaction that fails, it first waits for the ones of the account that are pending, also for the proof forwarder, and it sends at most one per run. If the RPC lost an earlier one, the new one has the same nonce.
- **A vault at the address of the manifest can be somebody else's.** Everything that uses one compares its rollup, ledger and governance with the manifest. The event of the factory only says when it was deployed.
- The nodes behind an RPC can have different blocks, and one that is behind can still have a vault that is no longer on the chain. So what is concluded from a deployment being final is read at the number of the last final block. A node without that block fails, and then the command has to be run again.
- If somebody else took the addresses, it only says to prepare another deployment once that is final. Then the factory can never go back, so an earlier transaction for the manifest can only fail, even if it is still pending.
- The proof forwarder has an address that comes from its bytecode and the vault, through the deterministic deployment proxy. The one of the submission guard comes from its bytecode and the forwarder in the same way, and the one of the ledger does not depend on who deploys it. So all of them can be deployed again without any effect.

The gas limit comes from a simulation with the rules of the chain, and not from the estimate of the RPC. The RPC has to support `eth_simulateV1`, with up to 50M gas after Amsterdam, and to have the state of the last final block.

## Checks

`verifyRelayDeployment` returns a list of results by name. `failed` means that the deployment must not be used. `manual` is something that a program cannot decide, such as whether the governance is the intended one.

- The factory only creates the contracts of its release. So its address and its code say what created the vault, and the values of the vault say what it is for.
- It compares the code on L1 with the one of this release, so use the release of the manifest.
- The first executor registers itself in an event of the constructor of the vault. If an RPC does not return that event, its list of executors is not complete, and the check fails.
- A manifest from `readRelayDeployment` says what the vault was deployed for, so comparing the two proves little. Pass `isManifestFromChain`, and the registry of the network.

## Tests

`deployRelayForTests`, in `@aztec-labs/relay-deployment/test`, deploys the contracts as the commands do, with the `development` factory. Tests that use the ledger on L2 pass it `await getRelayRelease()`.
