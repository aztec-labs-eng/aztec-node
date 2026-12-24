# Relayer

Optional role of an Aztec node that will execute relay requests: L1 calls that L2 contracts pay for. It is off by default. For now it only checks its configuration, accounts and vault, and reports whether it could run. **It does not relay anything yet.**

The relayer runs inside the node, next to its other roles, and works on a node that is neither a validator nor a prover. The other roles do not depend on it.

## Settings

| Comes from | What |
|---|---|
| Operator | Whether it is enabled, the vault address, the payee and the publisher accounts |
| Vault contract | The L2 ledger |
| Node | L1 chain and RPC, rollup address and version, Inbox, Outbox, fee asset, governance, telemetry |

| Environment variable | CLI flag | Keystore field | Notes |
|---|---|---|---|
| `RELAYER_ENABLED` | `--relayer-enabled` | | `false` by default |
| `RELAYER_VAULT_ADDRESS` | `--relayer.relayerVaultAddress` | | Required |
| `RELAYER_PAYEE_ADDRESS` | `--relayer.relayerPayeeAddress` | `relayer.payee` | Required. L1 address that receives what the relayer earns |
| `RELAYER_PUBLISHER_PRIVATE_KEYS` | `--relayer.relayerPublisherPrivateKeys` | `relayer.publisher` | Comma-separated |
| `RELAYER_PUBLISHER_ADDRESSES` | `--relayer.relayerPublisherAddresses` | `relayer.publisher` | Comma-separated. Sign with `WEB3_SIGNER_URL` |

If `KEY_STORE_DIRECTORY` is set, the accounts and the payee come from the keystore. The publisher variables are then rejected, and `RELAYER_PAYEE_ADDRESS` can only repeat the payee of the keystore. See an [example keystore](../node-keystore/examples/v1/simple-relayer.json).

The publishers have to be dedicated: the relayer never borrows an account from another role, and the node does not start if a validator, the prover, the slasher or the funding account of its keystore uses one of them. This includes the attesters of validators that have their own publishers.

## Failures

A mistake that can be found by looking at the configuration alone stops the node before it starts anything, with an error that names the setting. Any other problem only affects the relayer:

| State | Meaning |
|---|---|
| `starting` | Checking the vault and the remote signers, or starting components |
| `retrying` | L1, a remote signer or a component failed. Tries again with a backoff |
| `misconfigured` | The vault belongs to another deployment, is not a vault, or does not exist. Tries again only in the last two cases |
| `running` | The vault and the accounts are usable, and every component has started |
| `failed` | A component failed to start and then did not stop. Needs a restart of the node |
| `stopped` | The node is stopping |

The `relayer_getStatus` method of the admin API returns the state, the last error, the verified deployment, the publishers and the payee. The `aztec.relayer.state` metric is 1 for the current state in its `aztec.status` attribute, and 0 for the others. The health endpoint of the node does not include the relayer.

## Adding components

The work of the relayer goes in `RelayerComponent`s, which `createRelayer` passes to the `RelayerService`. The service starts them in order once the vault is verified, and stops them in reverse, before the prover node, the p2p client and the archiver.

- `start` receives the verified deployment and returns once the background work of the component is running. That work has to handle its own errors.
- If a component fails to start, the service stops it and those started before it, and later calls `start` again on the same instances.
- `stop` may be called after a failed `start`, or while `start` is still pending if the node is stopping. The relayer has 10 seconds to stop, divided between its components so that one that hangs leaves time for the rest.
