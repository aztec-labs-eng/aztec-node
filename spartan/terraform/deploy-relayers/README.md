# Relayers for tests on existing networks

Deploys two relayers next to a network that already exists, to test them for a limited time with apps of our own. It deploys no rollup and no validators, and changes nothing in the network. [RUNBOOK.md](./RUNBOOK.md) has the steps, from the contracts to the recovery of the funds.

- **Operator A** is a full node with a relayer, with the `aztec-node` chart.
- **Operator B** is a prover node with a relayer, a broker and agents, with the `aztec-prover-stack` chart. It never proves whole epochs, only the parts of them that a tip pays for.
- **`relay-testing`** is the chart in `spartan/aztec-relay-testing`: the Kubernetes Secrets, an HTTPS service with fixed answers, the accounts that each node has to have, and the job that stops the agents.

Each environment has its own Terraform state, namespace, accounts, volumes, contracts and host name.

| Environment | Network | Profiles |
|---|---|---|
| `environments/sepolia` | testnet, on Sepolia | `rehearsal`, `retiring` |
| `environments/mainnet` | mainnet | `independent`, `combined`, `bundled`, `retiring` |

## Profiles

A profile says which operator executes, and how. `PROFILE` chooses it.

| Profile | A executes | B executes | B proves for tips |
|---|---|---|---|
| `rehearsal` | through the L1 RPC, `execute` | through the L1 RPC, `both` | Yes |
| `independent` | privately, `execute` | No, `prove` | Yes |
| `combined` | No, `collect` | privately, `both` | Yes |
| `bundled` | No, `collect` | privately, and first in a bundle with the proof, `both` | Yes |
| `retiring` | No, `collect` | No, `collect` | No |

The table has the [mode of each relayer](../../../yarn-project/relayer/docs/operator-guide.md#choose-a-role), in `RELAYER_MODE`. All of them settle and collect.

Private executions go through Flashbots Protect in its Fast mode, which shows each call to Flashbots, all the builders that it has registered and the searchers in its secure enclaves. The refunds of Flashbots go to the payee. This is also what the node does by default on mainnet and Sepolia, but the files of `independent`, `combined` and `bundled` set the route, the endpoint, the mode, the number of blocks and the refunds, and those of `rehearsal` set the route `public`. To compare with the standard mode, set `RELAYER_PRIVATE_RPC_FAST` to `"false"` in the `operator-*-execution.yaml` of the environment. In `rehearsal`, the lists of allowed apps decide who executes each one.

**Each private execution can be mined in any of the next three L1 blocks**, with `RELAYER_PRIVATE_RPC_MAX_BLOCKS=3`, and its account is busy until the last one. If none of them has it, the relayer makes another one with the same account and nonce. The blocks are only what the relayer asks for: whoever has the transaction can have it mined for as long as its nonce is free. Set it to `"1"` in the `operator-*-execution.yaml` for executions that are only for the next block. Bundles, proofs and settlements are always for one block, and so are the executions of `rehearsal`.

In `bundled`, the bundles go to one builder, with the ID `BUILDERNET`, and only those: neither a proof nor an exit alone goes to it. `L1_BUILDER_IDS` has to say so, since without it the node sends bundles to all of its default builders. Its URL and its key come from the Secret `proof-bundles`, and the rest is in `operator-b-bundles.yaml`.

**B sends its proofs through the L1 RPC in all the profiles**, with `PROVER_NODE_PROOF_ROUTE` and `PROVER_NODE_FAST_PROOF_ROUTE` set to `public`. The default of the second one is Flashbots Protect. In `bundled`, that is only for a proof without an exit. One with an exit goes in a bundle, and in another one for the next L1 block after each miss, for as long as it pays. It does not go through the L1 RPC while it has an exit, so if the builder does not work, neither the proof nor its exit lands. `PROVER_NODE_SAME_BLOCK_PUBLISH` stays at its default, `off`, in all the profiles.

`modules/relayers/profiles.json` lists the values files of each profile, where the last one wins. The ones in `environment/` are those of `environments/<name>/values`.

## Variables

| Variable | |
|---|---|
| `PROFILE` | See above. On mainnet it has no default |
| `AZTEC_DOCKER_IMAGE` | Image of everything, with an exact tag |
| `STOP_TIME` | When the agents stop, in UTC, such as `2030-01-31T18:00:00Z`. Always required |
| `AGENTS` | Number of prover agents, 0 by default. If there are any, `STOP_TIME` has to be in the next 72 hours on Sepolia, and 24 on mainnet. A saved plan with agents is also rejected if that time has passed when it is applied |

Everything else is in the files of the environment, so that a review sees it. That includes the names of the secrets in GCP Secret Manager. Their values are never in the files, the Terraform state or its outputs: External Secrets copies them to the cluster.

## Checks

Every plan runs `spartan/scripts/check_relayers.sh`, which renders the charts with the same values and fails if they are not safe. It needs `helm`, `jq` and `yq`. It can also run without Terraform, a cluster or credentials:

```bash
spartan/scripts/check_relayers.sh --environment mainnet --profile combined \
  --image aztecprotocol/aztec:<tag> --agents 4 --stop-time 2030-01-31T18:00:00Z
```

It checks these, among others, and `check_relayers.test.sh` has a mistake of each kind:

- The manifest of the relay contracts is of a development deployment on that chain, and has the vault that both use and its proof forwarder. The version of the rollup is that number, and not `canonical`.
- The lists of apps, of apps with tips and of HTTP hosts are there, and not empty.
- Each relayer has the mode of the profile, and only the prover node of `bundled` has bundles.
- Executions wait for the L1 checkpoint, and have a limit of what is in flight.
- On mainnet, executions are private, with every setting of that route in the values, and only one operator executes.
- Only the prover node of `bundled` has a builder, which is `BUILDERNET`, only for bundles with a proof and an exit.
- Proofs without an exit go through the L1 RPC, and no proof goes in the block of a proposal, which is experimental.
- B makes real proofs of parts of epochs, with three publishers or more: one for a proof, one that stays free, and one in case that a bundle that missed keeps another.
- All the accounts and payees are declared, and different.
- Settlements happen soon enough for the run to finish.
- Nothing can start the agents again after the stop time, there is one HTTPS service, and nothing else is reachable from outside.
- The nodes and the broker keep their data in their volumes.
- The environment only comes from the ConfigMaps and Secrets of this deployment.
- Nothing that could be a secret has its value in the release. No values file has what looks like a private key or a mnemonic either, not even in a comment or in a setting that nothing uses, since Terraform keeps the files in its state as they are. This is the first check, and it never prints what it found.

What a Secret has inside is not known until the nodes start. So before that, each one derives the addresses of its keys, compares them with the declared ones, and does not start if they differ. **An init container also checks that the payee is account 20 of the mnemonic of its operator**, since nobody could get back what is paid to another address.

## The stop time

The agents are most of the cost. A job in the cluster looks at the time every 5 minutes, and from `STOP_TIME` on it scales them to zero, each time. So it works if nobody is there, and also if somebody starts them again. It cannot change anything else. The prover node has no agents inside, which the job could not stop. There is no autoscaler, since the proofs of blocks never stop and it would keep the agents on.

**The job depends on the scheduler of the cluster.** If that, or the image of the job, is not available, the agents go on, and nothing else stops them. So a person has to look at the stop time.

A proof that is running then is lost, with its tip, and nothing else is: the nodes, the broker and the relayers stay on, to settle and collect. Without agents, the prover node still adds the proofs of new blocks to the queue of the broker, so do not leave it like that for days.

## Data

The volumes have the only record of what each relayer and the prover signed, and of what they are owed. A node does not start if it cannot read what it signed. Do not delete that to make it start, since it could then pay twice. The namespace has `prevent_destroy`, and the volumes stay if a release is removed. Do not delete them before the end of the runbook.
