# Relay Deployment

Deploys the contracts by which L2 contracts pay for L1 calls, and checks deployments. The `aztec relay-contracts` commands, the tests and the fixtures use the same functions. See [Deploying the relay contracts](../../l1-contracts/README.md#deploying-the-relay-contracts) for the steps and the commands.

**A mistake loses funds for good**: the vault, its first executor and the ledger know each other forever, and none can be changed.

| Module | What it does |
|---|---|
| `prepare` | Computes the addresses of a deployment, and makes its manifest. Only reads |
| `deploy` | Deploys the vault and its executor on L1 |
| `forwarder` | Deploys the contract with which provers record their proofs |
| `ledger` | Deploys the ledger on L2. It has the compiled contract, so it is only in `@aztec-labs/relay-deployment/ledger` |
| `verify` | Compares a deployment with its manifest and with the code of this release |
| `find` | Makes a manifest from what is on L1, given the vault |
| `bindings` | What a vault was deployed for, which relayers also compare with their node |

The manifest is `RelayManifest`, in `@aztec-labs/relay-lib`. It has no secrets.

## One deployment per manifest

The addresses of the L1 contracts come from an account and its nonce, and the one of the ledger from the vault. So the manifest is complete before the first transaction, and **has to be saved before it**: `prepareRelayDeployment` only returns it.

- Every transaction that `deployRelayContracts` sends has the nonce of the manifest, so at most one can be included. After any failure, run it again with the same manifest.
- It reads the nonce and the code at the same L1 block. From two blocks, a deployment that was just included could look like a nonce that was lost.
- If the nonce was used for something else, no transaction can lead to those addresses. It only says to prepare another deployment once that is final.
- The proof forwarder has an address that comes from its bytecode and the vault, through the deterministic deployment proxy. The one of the ledger does not depend on who deploys it. So both can be deployed again without any effect.

The gas limit comes from a simulation with the rules of the chain, and not from the estimate of the RPC. The RPC has to support `eth_simulateV1`, with up to 50M gas after Amsterdam.

## Checks

`verifyRelayDeployment` returns a list of results by name. `failed` means that the deployment must not be used. `manual` is something that a program cannot decide, such as whether the governance is the intended one.

- It compares the code on L1 with the one of this release, so use the release of the manifest.
- The first executor registers itself in an event of the constructor of the vault. If an RPC does not return that event, its list of executors is not complete, and the check fails.
- A manifest from `readRelayDeployment` says what the vault was deployed for, so comparing the two proves little. Pass `isManifestFromChain`, and the registry of the network.

## Tests

`deployRelayForTests`, in `@aztec-labs/relay-deployment/test`, deploys the contracts as the commands do. Tests that use the ledger on L2 pass it `await getRelayRelease()`.
