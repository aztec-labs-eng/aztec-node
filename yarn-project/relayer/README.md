# Relayer

Optional role of an Aztec node that will execute relay requests: L1 calls that L2 contracts pay for. It is off by default. For now it only checks its configuration, accounts and vault, and keeps track of its L1 accounts. **It does not relay anything yet.**

The relayer runs inside the node, next to its other roles, and works on a node that is neither a validator nor a prover. The other roles do not depend on it.

## Settings

| Comes from | What |
|---|---|
| Operator | Whether it is enabled, the vault address, the payee and the publisher accounts |
| Vault contract | The L2 ledger |
| Node | L1 chain and RPC, L1 fee and monitoring settings (`L1_*`), data directory, rollup address and version, Inbox, Outbox, fee asset, governance, telemetry |

| Environment variable | CLI flag | Keystore field | Notes |
|---|---|---|---|
| `RELAYER_ENABLED` | `--relayer-enabled` | | `false` by default |
| `RELAYER_VAULT_ADDRESS` | `--relayer.relayerVaultAddress` | | Required |
| `RELAYER_PAYEE_ADDRESS` | `--relayer.relayerPayeeAddress` | `relayer.payee` | Required. L1 address that receives what the relayer earns |
| `RELAYER_PUBLISHER_PRIVATE_KEYS` | `--relayer.relayerPublisherPrivateKeys` | `relayer.publisher` | Comma-separated |
| `RELAYER_PUBLISHER_ADDRESSES` | `--relayer.relayerPublisherAddresses` | `relayer.publisher` | Comma-separated. Sign with `WEB3_SIGNER_URL` |

If `KEY_STORE_DIRECTORY` is set, the accounts and the payee come from the keystore. The publisher variables are then rejected, and `RELAYER_PAYEE_ADDRESS` can only repeat the payee of the keystore. See an [example keystore](../node-keystore/examples/v1/simple-relayer.json).

The relayer needs `DATA_DIRECTORY`, since it records its L1 transactions there. See [L1 accounts](#l1-accounts).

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

## L1 accounts

The relayer sends ordinary L1 transactions, and others through private endpoints that do not show them until they are mined. A signed transaction cannot be revoked, so no answer, error or timeout proves that it will not land. The `RelayPublisherPool` therefore records each transaction in a journal before it is sent, and decides from the L1 chain alone when an account can be used again. The journal is the `L1AttemptJournal` of `@aztec-labs/ethereum`. It has the hashes of the transactions, and never the signed bytes.

- When the relayer starts, it first finds out what became of the recorded transactions. Until then it does not lease accounts or replace earlier transactions.
- An account is not used while a transaction that it signed can land in its target block. After that, its nonce can be used again, even for other work, because at most one of the transactions can be mined.
- Work that was attempted stays tied to its account and nonce until another transaction uses the nonce in a finalized block. Otherwise it could be done twice.
- If L1 cannot be read, the relayer keeps what it knows and tries again on the next head. If the journal cannot be read, the relayer does not run, and its status says why. The rest of the node is not affected.

**Do not delete the `l1-attempt-journal` and `relayer-l1-tx-utils` directories**, and do not use the accounts for anything else, not even from another node. If a transaction that the relayer does not know uses a nonce that it had signed for, it logs an error with the account and stops using it for good, since it cannot tell what that transaction did. The work that it had attempted at that nonce stays blocked too. Set another account in its place.

A component gets an account by leasing it, which never waits:

```ts
using lease = await pool.tryAcquireLease({ requirement, expiresInMs });
if (lease) {
  // For a private endpoint. Send the bytes there, and nowhere else.
  const { attempt, serializedTransaction } = await lease.signPrivate({ role, work, target, provider, ...tx });
  // Or through the RPC of the node, with speed-ups.
  const { receipt } = await lease.sendOrdinary({ role, work }, utils => utils.sendAndMonitorTransaction(request));
}
```

A lease is for one transaction. The pool releases it, and only if it was not used does it end with its scope or at its expiry. Automatic cancellation is off for these accounts, because a cancellation costs a fee and the nonce can be used again without one.

Whoever decides what to send has two duties:

- **Remember what work is done.** The pool only prevents repeating work until its outcome is final. After that, it accepts the same work again.
- **Call `pool.attempts.forget`** for attempts with an irreversible outcome that are no longer needed. The pool keeps them until then, since it cannot tell when that is.

## Adding components

The work of the relayer goes in `RelayerComponent`s, which `createRelayer` passes to the `RelayerService`. The service starts them in order once the vault is verified, and stops them in reverse, before the prover node, the p2p client and the archiver.

- `start` receives the verified deployment and returns once the background work of the component is running. That work has to handle its own errors.
- If a component fails to start, the service stops it and those started before it, and later calls `start` again on the same instances.
- `stop` may be called after a failed `start`, or while `start` is still pending if the node is stopping. The relayer has 10 seconds to stop, divided between its components so that one that hangs leaves time for the rest.
