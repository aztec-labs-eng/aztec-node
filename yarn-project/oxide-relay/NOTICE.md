# Notice

This package has code of [Oxide](https://github.com/aztec-labs-eng/oxide), Copyright 2025 Aztec Labs, under the Apache License, Version 2.0. The license is in [LICENSE](./LICENSE).

It comes from commit `9d9af32af12ec82c256a04a08b7edb003a1b2a27` of its `main` branch. All the files were changed, and each one says so at its top:

| File in `src` | Files in `yarn-project` of Oxide |
|---|---|
| `chain_data_source.ts` | `oxide-client/src/chain_data_source.ts` |
| `constants.ts` | `oxide-lib-tee/src/oxide_constants.gen.ts` |
| `da_extractors.ts` | `oxide-lib-tee/src/da_extractors.ts` |
| `enclave.ts` | `oxide-lib-tee/src/codec.ts`, `oxide-lib/src/codec.ts`, `oxide-client/src/enclave_transport.ts`, `oxide-client/src/pinned_enclave.ts`, `oxide-client/src/fleet_signer.ts` |
| `encryption.ts` | `oxide-lib-tee/src/encryption.ts` |
| `errors.ts` | `oxide-client/src/errors.ts` |
| `framing.ts` | `oxide-lib-tee/src/framing.ts`, `oxide-client/src/enclave_transport.ts` |
| `hash.ts` | `oxide-lib-tee/src/content_hash.ts`, `oxide-lib-tee/src/hash.ts`, `oxide-lib/src/hash.ts` |
| `l1_to_l2_history.ts` | `oxide-client/src/l1_to_l2_history.ts`, `oxide-lib-tee/src/membership.ts` |
| `portal.ts` | `oxide-client/src/fleet_signer.ts`, `l1-contracts/src/oxide_portal.ts` |
| `tx_effect_hint.ts` | `oxide-lib-tee/src/tx_effect_hint.ts`, `oxide-lib/src/tx_effect_hint.ts` |
| `types.ts` | `oxide-lib-tee/src/types.ts`, `oxide-lib-tee/src/attestation/user_data.ts`, `oxide-lib/src/withdrawal_finalization_data.ts` |
| `withdrawal.ts` | `oxide-client/src/withdrawal_in_tx.ts`, `oxide-client/src/utils/withdrawal.ts`, `oxide-client/src/produce_tx_effects_hints.ts`, `oxide-client/src/signer_registration.ts` |

## Changes

- Only what finalizes a withdrawal is here. There are no wallets, deposits, notes, refunds or proofs, and nothing sends transactions.
- Nothing connects to a server or to L1, waits, or tries again. The caller gets the requests to send, and decides that.
- It reads less from the node, and takes the witness of the effects of a transaction from it instead of its whole block.
- It verifies what an enclave signed, and all the errors say whether to try again.
- A response that is not valid never fails with an error of a library.
