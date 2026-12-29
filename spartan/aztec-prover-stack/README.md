# Aztec Prover Stack Chart

Deploys a prover: a prover node, a broker and its agents. Each is the [aztec-node](../aztec-node/README.md) chart with its own values.

A prover node can also prove part of an epoch, when users pay latency tips to have their messages on L1 sooner. **Something has to ask for those proofs, and only one thing can**:

| | Asks for them | Sends the proofs to | Set with |
|---|---|---|---|
| Neither, the default | Nobody. Only whole epochs are proven | The rollup, or the `RelayProofForwarder` of the vault if [one is set](#record-proofs-without-a-relayer) | |
| Scheduler of the node | The relayer in the prover node | The `RelayProofForwarder` of the vault, which records them in the same transaction, or the rollup while that is not deployed | `node.node.relayer`, or `PROVER_RELAYER` in an environment file |
| Oxide sidecar, **deprecated** | The `oxide-relayer` container next to the prover node | Its own contract | `node.node.oxideSidecar`, or `PROVER_OXIDE_SIDECAR` in an environment file |

The chart does not render if both are on, or if a setting contradicts another. The error says what to change.

## Relayer and scheduler

The [README of the relayer](../../yarn-project/relayer/README.md#settings) explains each setting. The chart has no defaults for a network: whoever operates it has to choose the amounts and the accounts.

| `node.node.relayer` | In `PROVER_RELAYER` | What |
|---|---|---|
| `enabled` | `enabled` | Whether the prover node has a relayer. Off if unset |
| `vaultAddress` | `vault_address` | Optional with a relayer, if the node version has [a default](../../yarn-project/relayer/README.md#which-vault) for the rollup. The node does not start if it has none. An empty string is an error. L1 address of the relay vault of the network. The prover records its proofs there, [also without a relayer](#record-proofs-without-a-relayer) |
| `payeeAddress` | `payee_address` | L1 address that receives what the relayer earns |
| `executionRoute` | `execution_route` | Optional. `private` by default, `builders`, `ordinary`, or `none`, which only settles and collects. `builders` goes only to [L1 builders](../../yarn-project/relayer/README.md#l1-builders), and on mainnet to all the default ones unless `L1_BUILDER_IDS` lists others. On mainnet and Sepolia, `private` goes to [Flashbots Protect in its fast mode](../../yarn-project/relayer/README.md#fast-mode) unless `RELAYER_PRIVATE_RPC_URL` or `RELAYER_PRIVATE_RPC_FAST` say otherwise |
| `minProfitWei` | `min_profit_wei` | Least that an execution has to earn. Not needed with the route `none` |
| `publisherKeyIndexStart` | `publisher_mnemonic_start_index` | Mnemonic index of the first L1 account of the relayer. No other role can use these accounts |
| `publisherCount` | `publishers` | How many accounts. Two or more, so that settlements do not wait for executions |
| `partialProofs.enabled` | `partial_proofs.enabled` | Whether the scheduler is on. Has to be `true` or `false` if there is a relayer |
| `partialProofs.minProfitWei` | `partial_proofs.min_profit_wei` | Least that a proof of part of an epoch has to earn. Does not include the work of the prover |
| `partialProofs.provingTimeSeconds` | `partial_proofs.proving_time_seconds` | Optional. Time that this prover takes for such a proof |
| `proofForwarderAddress` | `proof_forwarder_address` | Optional. Another `RelayProofForwarder` to use. Without it, the prover node finds the one of the vault by itself |
| `env` | `env` | Optional. Other `RELAYER_*` variables without secrets. `PROVER_LATENCY_TIPS_ALLOWED_APPS` goes in `node.node.env` instead |

Write the amounts in wei as strings. Put the variables that can hold a secret, such as `RELAYER_PRIVATE_RPC_URL` for another private endpoint, in a Kubernetes Secret that exists before the deployment. Then add `- name: <Secret>` to `node.node.envFrom.secrets`, or set `secret_name` in `PROVER_RELAYER`. The chart cannot check what is in it, but with a relayer, **the settings of the table that have a value win over the same variables in a Secret**. This does not include `env`.

The L1 accounts come from the mnemonic of the prover node. To keep it out of the values, and so out of the Helm release and of the Terraform state, set the name of a Kubernetes Secret that has it as `MNEMONIC` in `node.node.secret.mnemonicSecretName`, add that Secret to `node.node.envFrom.secrets`, and set `node.node.secret.envEnabled` to `false`. An init container, `setup-relayer-keystore`, writes them next to those of the prover. If the prover node signs with a Web3Signer, the signer needs the keys of the relayer too, and **the `aztec-keystore` chart does not load them**.

The scheduler also needs `PUBLISHERS_PER_PROVER` to be 2 or more, since one account always stays free for the proofs of whole epochs.

### Record proofs without a relayer

A relayer in another node can only collect the latency tips of a prover whose proofs are recorded in the vault. For that, set only `vaultAddress` in `node.node.relayer`, or `vault_address` in `PROVER_RELAYER`, without `enabled`. The prover node then sends its proofs through the proof forwarder of that vault, or through the one in `proofForwarderAddress`. Leave out the other settings, which are only for the relayer.

## Switch from the Oxide sidecar to the scheduler

You need the relay vault of the network with its [proof forwarder](../../l1-contracts/README.md#deploying-the-proof-forwarder), without which the scheduler asks for nothing, and a node version with `RELAYER_PARTIAL_PROOFS_ENABLED`, which 5.x does not have. The names below are those of the files in `spartan/environments`.

1. Check that the node that runs now is the version to use. Do not upgrade it in the same deployment.
2. Make all these changes in **one** commit to the environment file:

   - In `PROVER_OXIDE_SIDECAR`, set `enabled` to `false`, or remove the variable. That also removes the proof submission target.
   - Set `PUBLISHERS_PER_PROVER` to 2 or more.
   - Add `PROVER_RELAYER`, with a value of your own for each `<...>`:

     ```bash
     PROVER_RELAYER='{
       "enabled": true,
       "vault_address": "<relay vault>",
       "payee_address": "<who gets the earnings>",
       "execution_route": "<private, builders, ordinary or none>",
       "min_profit_wei": "<wei>",
       "publisher_mnemonic_start_index": <first index that nothing else uses>,
       "publishers": 2,
       "partial_proofs": { "enabled": true, "min_profit_wei": "<wei>" }
     }'
     ```

     Leave out `vault_address` to use the default vault of the node version, if it has one for the rollup.

     The route `private` uses the relay of Flashbots on mainnet and Sepolia. For another endpoint, and on other L1 chains, it needs `"secret_name"`, with a Secret that has `RELAYER_PRIVATE_RPC_URL`. On mainnet, `ordinary` is not available.

3. Fund the new accounts before the deployment. `spartan/scripts/calculate_publisher_indices.sh <environment>` lists their mnemonic indices with all the others, and `ensure_funded_environment.sh` funds that list.
4. Deploy as usual. A contradiction between these values stops the deployment before it changes the prover.

### What you see

- **One restart of the prover node pod.** The broker and the agents go on. A whole epoch that was being proven starts again, and takes the finished jobs from the broker.
- The `oxide-relayer` container is gone, and so are the `*-oxide-startup` ConfigMap and the `*-oxide-rpc` Secret. There is a new init container, `setup-relayer-keystore`, which logs the addresses of the accounts of the relayer.
- New proofs go to the forwarder of the vault, or to the rollup if that is not deployed, and not to the contract of Oxide. The log of the prover node says which. The metrics `aztec.relayer.partial_proof.*` count those of part of an epoch.
- **The pending jobs of the sidecar are not migrated, on purpose.** The scheduler only looks at the requests in the relay vault, and the sidecar only at those of Oxide. A request that waits for the sidecar during the switch may get no early proof: it waits for the proof of the whole epoch, and its tip may expire.
- The database of the sidecar stays in the volume of the prover node, in `/data/oxide-relayer`, and nothing reads it. Delete it once you will not go back.

### Go back

1. In one commit, set `enabled` to `true` in `PROVER_OXIDE_SIDECAR`, `partial_proofs.enabled` to `false` and `execution_route` to `none` in `PROVER_RELAYER`, and remove `proof_forwarder_address`, and also `RELAYER_EXECUTION_TIMING`, `RELAYER_MAX_IN_FLIGHT_WEI`, `RELAYER_PRIVATE_RPC_FAST`, `RELAYER_PRIVATE_RPC_MAX_BLOCKS` and `RELAYER_PRIVATE_RPC_DELEGATE_REFUNDS` from `env`, which the node rejects with that route. If you used the route `private`, also remove `secret_name`, or name another Secret without `RELAYER_PRIVATE_RPC_URL` and `RELAYER_PRIVATE_RPC_AUTH_KEY`, because the node rejects those variables with another route. Do not edit the Secret in place, since the node that still runs needs it if it restarts. Then deploy.
2. The relayer stays on without its scheduler, to collect what it is owed. This works together with the sidecar.
3. Turn the relayer off once `aztec.relayer.settlement.is_done` has been 1 for an hour. See [how to retire a relayer](../../yarn-project/relayer/README.md#how-to-retire-a-relayer).

## Remove the sidecar

The sidecar can go from this chart, from `terraform/deploy-aztec-infra` and from `aztec-node/scripts` once no environment turns it on. That takes a relay vault on each network that uses it, which today are `testnet` and `testnet-v5`, and the switch above on each. `testnet-v5` runs 5.x, so it either stays with the sidecar until it is shut down, or moves to a later version first.

Renaming the templates that `chartExtensions` in `values.yaml` includes restarts every prover node, because the pod has a hash of its values.

## Checks

`spartan/scripts/prover_relayer_chart.test.sh` renders the chart with each combination, and compares what the prover node gets with a fixture that a test of `yarn-project/aztec-node` reads with the config code of the node. After a change to these settings, run it with `--update`, and then:

```bash
yarn workspace @aztec-labs/aztec-node test src/aztec-node/prover_relayer_chart.test.ts
```
