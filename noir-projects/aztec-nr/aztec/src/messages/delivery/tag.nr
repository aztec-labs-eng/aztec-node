//! Discovery tag derivation for on-chain message delivery.
//!
//! ## Tags
//!
//! A message delivered on-chain is emitted in a private log whose first field is a tag, which is how its recipient
//! finds it: they compute the tags of the messages they expect, and ask the node for the logs that carry them. A tag is
//! derived from the messaging secret the message is encrypted with, so only those who know the secret can compute it.
//!
//! ## Indexes
//!
//! The messages delivered with a messaging secret form a sequence, in which each takes the next index. A message's tag
//! is derived from its index too, so that every message has a different tag: were two logs to share a tag, anyone could
//! tell that they share a recipient. The sender's PXE hands out the next index of each sequence, and the recipient's
//! PXE scans each sequence in index order.
//!
//! Unconstrained delivery does not guarantee that the recipient knows about the messaging secret, nor that the correct
//! index is being used, and therefore that the recipient will find the message. Constrained delivery on the other hand
//! proves both, see [`super::constrained_delivery`].
//!
//! ## Raw tags and domain separation
//!
//! A message's raw tag is derived from its messaging secret and index, with [`raw_tag_from_secret_and_index`]. Its log
//! tag is the raw tag domain-separated by its delivery mode, so a messaging secret that supports both constrained and
//! unconstrained delivery has a distinct sequence for each, such that they do not interfere with one another. The
//! kernel then silos the log tag with the address of the contract that emits the log, and the result is the tag that
//! appears on-chain.

use crate::context::PrivateContext;
use crate::messages::delivery::{onchain_delivery_secrets::OnchainDeliverySecrets, OnchainDeliveryMode};
use crate::oracle::notes::get_next_tagging_index;
use crate::protocol::{
    address::AztecAddress,
    constants::{DOM_SEP__CONSTRAINED_MSG_LOG_TAG, DOM_SEP__UNCONSTRAINED_MSG_LOG_TAG},
    hash::{compute_log_tag, poseidon2_hash},
};

/// Derives the log tag of the next message delivered with `onchain_delivery_secrets` in `mode`, at the index
/// that the sender's PXE hands out.
///
/// Under constrained delivery, it also constrains the messaging secret and the index, which emits the sequence
/// nullifier: see [`super::constrained_delivery`].
pub(crate) fn derive_log_tag(
    onchain_delivery_secrets: OnchainDeliverySecrets,
    context: &mut PrivateContext,
    mode: OnchainDeliveryMode,
    sender: AztecAddress,
    recipient: AztecAddress,
) -> Field {
    let secret = onchain_delivery_secrets.messaging_secret();

    // Safety: the index is untrusted. Constrained delivery constrains it below before emitting the tag; unconstrained
    // discovery tolerates gaps, so a wrong index only yields an undiscoverable tag.
    let index = unsafe { get_next_tagging_index(secret, mode) };

    if mode == OnchainDeliveryMode::onchain_constrained() {
        onchain_delivery_secrets.constrain(context, sender, recipient, index);
    }

    // The discovery tag stays derived from the messaging secret only, so the recipient still finds every message.
    tag_from_secret_and_index(secret, index, mode)
}

/// Returns the domain separator of the log tags of the messages delivered in `mode`.
fn tag_domain_separator(mode: OnchainDeliveryMode) -> u32 {
    if mode == OnchainDeliveryMode::onchain_constrained() {
        DOM_SEP__CONSTRAINED_MSG_LOG_TAG
    } else if mode == OnchainDeliveryMode::onchain_unconstrained() {
        DOM_SEP__UNCONSTRAINED_MSG_LOG_TAG
    } else {
        panic(f"unknown on-chain delivery mode: {mode}")
    }
}

/// Derives the log tag of the message at `index` among those delivered with `secret` in `mode`.
fn tag_from_secret_and_index(secret: Field, index: u32, mode: OnchainDeliveryMode) -> Field {
    compute_log_tag(
        raw_tag_from_secret_and_index(secret, index),
        tag_domain_separator(mode),
    )
}

/// Derives the tag of the log of the message at `index` among those delivered with `secret`, before its domain
/// separation.
///
/// A raw tag is not safe to emit as is, since it is not domain-separated. It is meant for messages that one party
/// creates and another emits: the creator computes the raw tag, and the emitter domain-separates it, for example into
/// the tag of an unconstrained message with [`unconstrained_log_tag_from_raw_tag`]. As the emitter applies the domain
/// separation, the creator cannot make them emit the tag of another delivery mode, such as that of a constrained
/// message, which could interfere with a constrained sequence.
pub fn raw_tag_from_secret_and_index(secret: Field, index: u32) -> Field {
    poseidon2_hash([secret, index as Field])
}

/// Domain-separates the raw tag of an unconstrained message into its log tag.
pub fn unconstrained_log_tag_from_raw_tag(raw_tag: Field) -> Field {
    compute_log_tag(
        raw_tag,
        tag_domain_separator(OnchainDeliveryMode::onchain_unconstrained()),
    )
}

mod test {
    use crate::context::PrivateContext;
    use crate::keys::post_quantum::{PostQuantumPublicKey, registry::GET_POST_QUANTUM_PUBLIC_KEY_SELECTOR};
    use crate::messages::delivery::constrained_delivery::{
        compute_invalid_recipient_nullifier, compute_recipient_tsk_sequence_nullifier,
    };
    use crate::messages::delivery::handshake::{
        AppSiloedHandshakeSecrets, ExistingHandshake, HandshakeDetails, OutgoingHandshake,
        test::mock_outgoing_handshakes,
    };
    use crate::messages::delivery::{
        messaging_secret_derivation::{compute_messaging_secret, MessagingSecretDerivation, MessagingSecretKind},
        onchain_delivery_secrets::OnchainDeliverySecrets,
        ResolvedMessagingSecretStrategy,
    };
    use crate::oracle::resolve_messaging_secret_strategy::RecipientInfo;
    use crate::protocol::{
        address::AztecAddress,
        constants::{DOM_SEP__CONSTRAINED_MSG_LOG_TAG, DOM_SEP__UNCONSTRAINED_MSG_LOG_TAG},
        hash::{compute_log_tag, poseidon2_hash},
        traits::{Deserialize, FromField, Serialize, ToField},
    };
    use crate::standard_addresses::STANDARD_POST_QUANTUM_PUBLIC_KEY_REGISTRY_ADDRESS;
    use crate::test::helpers::test_environment::TestEnvironment;
    use super::{
        derive_log_tag, OnchainDeliveryMode, raw_tag_from_secret_and_index, tag_from_secret_and_index,
        unconstrained_log_tag_from_raw_tag,
    };
    use std::test::OracleMock;

    global SENDER: AztecAddress = AztecAddress::from_field(1);
    global RECIPIENT: AztecAddress = AztecAddress::from_field(8);
    // x = 3 is a non-residue for this curve, resulting in an invalid address
    global INVALID_RECIPIENT: AztecAddress = AztecAddress::from_field(3);
    // Every derivation, starting with the wallet's default, as an invalid recipient gets a random secret with all of
    // them.
    global INVALID_RECIPIENT_DERIVATIONS: [Option<MessagingSecretDerivation>; 5] = [
        Option::none(),
        Option::some(MessagingSecretDerivation::non_interactive_handshake()),
        Option::some(MessagingSecretDerivation::interactive_handshake()),
        Option::some(MessagingSecretDerivation::address_derived()),
        Option::some(MessagingSecretDerivation::recipient_tsk()),
    ];

    #[test]
    fn tag_from_secret_and_index_uses_mode_domain_separator() {
        let secret: Field = 1234;
        let index: u32 = 7;
        let raw_tag = poseidon2_hash([secret, index as Field]);

        assert_eq(
            tag_from_secret_and_index(secret, index, OnchainDeliveryMode::onchain_unconstrained()),
            compute_log_tag(raw_tag, DOM_SEP__UNCONSTRAINED_MSG_LOG_TAG),
        );
        assert_eq(
            tag_from_secret_and_index(secret, index, OnchainDeliveryMode::onchain_constrained()),
            compute_log_tag(raw_tag, DOM_SEP__CONSTRAINED_MSG_LOG_TAG),
        );
    }

    #[test]
    fn unconstrained_log_tag_from_raw_tag_is_the_unconstrained_delivery_tag() {
        let secret: Field = 1234;
        let index: u32 = 7;

        assert_eq(
            unconstrained_log_tag_from_raw_tag(raw_tag_from_secret_and_index(secret, index)),
            tag_from_secret_and_index(secret, index, OnchainDeliveryMode::onchain_unconstrained()),
        );
    }

    #[test]
    unconstrained fn reuses_an_existing_handshake_when_the_wallet_chooses_it() {
        let env = TestEnvironment::new();
        let pre_messaging_secret: Field = 7;
        let index: u32 = 3;
        let mode = OnchainDeliveryMode::onchain_unconstrained();

        env.private_context(|context| {
            mock_existing_handshake(Option::some(
                OutgoingHandshake {
                    secrets: AppSiloedHandshakeSecrets { pre_messaging_secret, sender_only: 99 },
                    details: HandshakeDetails::non_interactive(),
                },
            ));
            let _ = OracleMock::mock("aztec_prv_getNextTaggingIndex").returns(index);
            let resolve_oracle = OracleMock::mock("aztec_prv_resolveMessagingSecretStrategyV3")
                .with_params((
                    SENDER, RECIPIENT, mode,
                    RecipientInfo {
                        existing_handshake: Option::some(ExistingHandshake { post_quantum: false }),
                        has_post_quantum_public_key: false,
                    },
                ))
                .returns(ResolvedMessagingSecretStrategy::existing_handshake());

            assert_eq(
                resolve_and_derive_log_tag(context, mode, RECIPIENT, Option::none()),
                tag_from_secret_and_index(
                    compute_messaging_secret(MessagingSecretKind::handshake(), pre_messaging_secret),
                    index,
                    mode,
                ),
            );

            assert_eq(resolve_oracle.times_called(), 1);
        });
    }

    #[test]
    unconstrained fn tells_the_wallet_that_an_existing_handshake_is_post_quantum() {
        let env = TestEnvironment::new();
        let mode = OnchainDeliveryMode::onchain_unconstrained();

        env.private_context(|context| {
            mock_existing_handshake(Option::some(
                OutgoingHandshake {
                    secrets: AppSiloedHandshakeSecrets { pre_messaging_secret: 7, sender_only: 99 },
                    details: HandshakeDetails::interactive(),
                },
            ));
            let _ = OracleMock::mock("aztec_prv_getNextTaggingIndex").returns(0);
            let resolve_oracle = OracleMock::mock("aztec_prv_resolveMessagingSecretStrategyV3")
                .with_params((
                    SENDER, RECIPIENT, mode,
                    RecipientInfo {
                        existing_handshake: Option::some(ExistingHandshake { post_quantum: true }),
                        has_post_quantum_public_key: false,
                    },
                ))
                .returns(ResolvedMessagingSecretStrategy::existing_handshake());

            let _ = resolve_and_derive_log_tag(context, mode, RECIPIENT, Option::none());

            assert_eq(resolve_oracle.times_called(), 1);
        });
    }

    #[test]
    unconstrained fn tells_the_wallet_there_is_no_handshake_for_constrained_delivery_if_none_supports_it() {
        let env = TestEnvironment::new();
        let mode = OnchainDeliveryMode::onchain_constrained();

        env.private_context(|context| {
            mock_existing_handshake(Option::some(
                OutgoingHandshake {
                    secrets: AppSiloedHandshakeSecrets { pre_messaging_secret: 7, sender_only: 99 },
                    details: HandshakeDetails::post_quantum_non_interactive(),
                },
            ));
            let _ = OracleMock::mock("aztec_prv_getNextTaggingIndex").returns(3);
            let _ = OracleMock::mock("aztec_prv_isNullifierPending").returns(false);
            let resolve_oracle = OracleMock::mock("aztec_prv_resolveMessagingSecretStrategyV3")
                .with_params((
                    SENDER, RECIPIENT, mode,
                    RecipientInfo { existing_handshake: Option::none(), has_post_quantum_public_key: false },
                ))
                .returns(ResolvedMessagingSecretStrategy::recipient_tsk(8));

            let _ = resolve_and_derive_log_tag(context, mode, RECIPIENT, Option::none());

            assert_eq(resolve_oracle.times_called(), 1);
        });
    }

    #[test]
    unconstrained fn applies_the_wallet_strategy_even_when_a_handshake_exists() {
        let env = TestEnvironment::new();
        let handshake_secret: Field = 7;
        let wallet_secret: Field = 8;
        let index: u32 = 3;

        env.private_context(|context| {
            mock_existing_handshake(Option::some(
                OutgoingHandshake {
                    secrets: AppSiloedHandshakeSecrets { pre_messaging_secret: handshake_secret, sender_only: 99 },
                    details: HandshakeDetails::non_interactive(),
                },
            ));
            let _ = OracleMock::mock("aztec_prv_getNextTaggingIndex").returns(index);
            let _ = OracleMock::mock("aztec_prv_resolveMessagingSecretStrategyV3").returns(
                ResolvedMessagingSecretStrategy::address_derived(wallet_secret),
            );

            assert_eq(
                resolve_and_derive_log_tag(
                    context,
                    OnchainDeliveryMode::onchain_unconstrained(),
                    RECIPIENT,
                    Option::none(),
                ),
                tag_from_secret_and_index(
                    compute_messaging_secret(MessagingSecretKind::address_derived(), wallet_secret),
                    index,
                    OnchainDeliveryMode::onchain_unconstrained(),
                ),
            );
        });
    }

    #[test(should_fail_with = "but none is registered")]
    unconstrained fn fails_when_the_wallet_reuses_a_handshake_that_does_not_exist() {
        let env = TestEnvironment::new();

        env.private_context(|context| {
            mock_existing_handshake(Option::none());
            let _ = OracleMock::mock("aztec_prv_resolveMessagingSecretStrategyV3").returns(
                ResolvedMessagingSecretStrategy::existing_handshake(),
            );

            let _ = resolve_and_derive_log_tag(
                context,
                OnchainDeliveryMode::onchain_unconstrained(),
                RECIPIENT,
                Option::none(),
            );
        });
    }

    #[test]
    unconstrained fn uses_the_resolved_arbitrary_secret_when_no_handshake_exists() {
        let env = TestEnvironment::new();
        let secret: Field = 7;
        let index: u32 = 3;
        let mode = OnchainDeliveryMode::onchain_unconstrained();

        env.private_context(|context| {
            mock_existing_handshake(Option::none());
            let resolve_oracle = OracleMock::mock("aztec_prv_resolveMessagingSecretStrategyV3")
                .with_params((
                    SENDER, RECIPIENT, mode,
                    RecipientInfo { existing_handshake: Option::none(), has_post_quantum_public_key: false },
                ))
                .returns(ResolvedMessagingSecretStrategy::arbitrary_secret(secret));
            let _ = OracleMock::mock("aztec_prv_getNextTaggingIndex").returns(index);

            assert_eq(
                resolve_and_derive_log_tag(context, mode, RECIPIENT, Option::none()),
                tag_from_secret_and_index(
                    compute_messaging_secret(MessagingSecretKind::arbitrary_secret(), secret),
                    index,
                    mode,
                ),
            );

            // The wallet was told that there is no handshake.
            assert_eq(resolve_oracle.times_called(), 1);
        });
    }

    #[test]
    unconstrained fn tells_the_wallet_that_the_recipient_has_a_post_quantum_public_key() {
        let env = TestEnvironment::new();
        let mode = OnchainDeliveryMode::onchain_unconstrained();

        env.private_context(|context| {
            mock_existing_handshake(Option::none());
            let public_key = PostQuantumPublicKey::deserialize(std::mem::zeroed());
            let _ = OracleMock::mock("aztec_utl_callUtilityFunction")
                .with_params((
                    STANDARD_POST_QUANTUM_PUBLIC_KEY_REGISTRY_ADDRESS, GET_POST_QUANTUM_PUBLIC_KEY_SELECTOR,
                    [RECIPIENT.to_field()],
                ))
                .returns(Option::some(public_key).serialize());
            let _ = OracleMock::mock("aztec_prv_getNextTaggingIndex").returns(0);
            let resolve_oracle = OracleMock::mock("aztec_prv_resolveMessagingSecretStrategyV3")
                .with_params((
                    SENDER, RECIPIENT, mode,
                    RecipientInfo { existing_handshake: Option::none(), has_post_quantum_public_key: true },
                ))
                .returns(ResolvedMessagingSecretStrategy::address_derived(7));

            let _ = resolve_and_derive_log_tag(context, mode, RECIPIENT, Option::none());

            assert_eq(resolve_oracle.times_called(), 1);
        });
    }

    #[test(should_fail_with = "an unconstrained messaging secret does not support constrained delivery")]
    unconstrained fn constrained_delivery_rejects_a_resolved_address_derived_secret() {
        let env = TestEnvironment::new();
        let secret: Field = 7;
        let index: u32 = 0;

        env.private_context(|context| {
            mock_existing_handshake(Option::none());
            let _ = OracleMock::mock("aztec_prv_resolveMessagingSecretStrategyV3").returns(
                ResolvedMessagingSecretStrategy::address_derived(secret),
            );
            let _ = OracleMock::mock("aztec_prv_getNextTaggingIndex").returns(index);

            let _ = resolve_and_derive_log_tag(
                context,
                OnchainDeliveryMode::onchain_constrained(),
                RECIPIENT,
                Option::none(),
            );
        });
    }

    #[test]
    unconstrained fn constrained_delivery_emits_the_sequence_nullifier_and_constrained_tag() {
        let env = TestEnvironment::new();
        let pre_messaging_secret: Field = 7;
        // Index > 0 so the reused secret is anchored via the previous sequence nullifier, not a registry call.
        let index: u32 = 3;

        env.private_context(|context| {
            mock_existing_handshake(Option::some(
                OutgoingHandshake {
                    secrets: AppSiloedHandshakeSecrets { pre_messaging_secret, sender_only: 99 },
                    details: HandshakeDetails::non_interactive(),
                },
            ));
            let _ = OracleMock::mock("aztec_prv_resolveMessagingSecretStrategyV3").returns(
                ResolvedMessagingSecretStrategy::existing_handshake(),
            );
            let _ = OracleMock::mock("aztec_prv_getNextTaggingIndex").returns(index);
            let _ = OracleMock::mock("aztec_prv_isNullifierPending").returns(false);

            assert_eq(
                resolve_and_derive_log_tag(
                    context,
                    OnchainDeliveryMode::onchain_constrained(),
                    RECIPIENT,
                    Option::none(),
                ),
                tag_from_secret_and_index(
                    compute_messaging_secret(MessagingSecretKind::handshake(), pre_messaging_secret),
                    index,
                    OnchainDeliveryMode::onchain_constrained(),
                ),
            );

            // Constrained delivery emits the sequence nullifier for the (sender, recipient, secret) sequence.
            assert_eq(context.nullifiers.len(), 1);
        });
    }

    #[test]
    unconstrained fn constrained_delivery_emits_the_recipient_tsk_sequence_nullifier_for_a_resolved_recipient_tsk() {
        let env = TestEnvironment::new();
        let pre_messaging_secret: Field = 7;
        // Index > 0 so the secret is anchored via the previous sequence nullifier, not a key validation request.
        let index: u32 = 3;

        env.private_context(|context| {
            mock_existing_handshake(Option::none());
            let _ = OracleMock::mock("aztec_prv_resolveMessagingSecretStrategyV3").returns(
                ResolvedMessagingSecretStrategy::recipient_tsk(pre_messaging_secret),
            );
            let _ = OracleMock::mock("aztec_prv_getNextTaggingIndex").returns(index);
            let _ = OracleMock::mock("aztec_prv_isNullifierPending").returns(false);

            assert_eq(
                resolve_and_derive_log_tag(
                    context,
                    OnchainDeliveryMode::onchain_constrained(),
                    RECIPIENT,
                    Option::none(),
                ),
                tag_from_secret_and_index(
                    compute_messaging_secret(MessagingSecretKind::recipient_tsk(), pre_messaging_secret),
                    index,
                    OnchainDeliveryMode::onchain_constrained(),
                ),
            );

            assert_eq(context.nullifiers.len(), 1);
            assert_eq(
                context.nullifiers.get(0).inner.value,
                compute_recipient_tsk_sequence_nullifier(RECIPIENT, pre_messaging_secret, index),
            );
        });
    }

    #[test]
    unconstrained fn resolution_honors_the_messaging_secret_derivation_override() {
        let env = TestEnvironment::new();
        let secret: Field = 7;
        let index: u32 = 3;

        env.private_context(|context| {
            let _ = OracleMock::mock("aztec_prv_getAddressDerivedPreMessagingSecret").returns(Option::some(secret));
            let _ = OracleMock::mock("aztec_prv_getNextTaggingIndex").returns(index);
            // The wallet's default resolution would yield a different secret, which the override must bypass.
            let resolve_oracle = OracleMock::mock("aztec_prv_resolveMessagingSecretStrategyV3").returns(
                ResolvedMessagingSecretStrategy::address_derived(secret + 1),
            );

            // With a contract-fixed derivation, the tag comes from the override's secret, not the wallet's.
            assert_eq(
                resolve_and_derive_log_tag(
                    context,
                    OnchainDeliveryMode::onchain_unconstrained(),
                    RECIPIENT,
                    Option::some(MessagingSecretDerivation::address_derived()),
                ),
                tag_from_secret_and_index(
                    compute_messaging_secret(MessagingSecretKind::address_derived(), secret),
                    index,
                    OnchainDeliveryMode::onchain_unconstrained(),
                ),
            );

            // The override is honored: the wallet's default strategy resolution is never consulted.
            assert_eq(resolve_oracle.times_called(), 0);
        });
    }

    #[test]
    unconstrained fn unconstrained_delivery_to_an_invalid_recipient_uses_a_random_secret() {
        let env = TestEnvironment::new();
        let random_secret: Field = 999;
        let mode = OnchainDeliveryMode::onchain_unconstrained();

        env.private_context(|context| {
            let _ = OracleMock::mock("aztec_misc_getRandomField").returns(random_secret);
            let _ = OracleMock::mock("aztec_prv_getNextTaggingIndex").returns(0);
            let resolve_oracle = OracleMock::mock("aztec_prv_resolveMessagingSecretStrategyV3").returns(
                ResolvedMessagingSecretStrategy::new_non_interactive_handshake(),
            );

            for derivation in INVALID_RECIPIENT_DERIVATIONS {
                assert_eq(
                    resolve_and_derive_log_tag(context, mode, INVALID_RECIPIENT, derivation),
                    tag_from_secret_and_index(
                        compute_messaging_secret(MessagingSecretKind::invalid_recipient(), random_secret),
                        0,
                        mode,
                    ),
                );
            }

            assert_eq(resolve_oracle.times_called(), 0);
        });
    }

    #[test]
    unconstrained fn constrained_delivery_to_an_invalid_recipient_emits_a_random_tag_and_nullifier() {
        let env = TestEnvironment::new();
        let mode = OnchainDeliveryMode::onchain_constrained();

        env.private_context(|context| {
            let _ = OracleMock::mock("aztec_prv_getNextTaggingIndex").returns(0);
            let resolve_oracle = OracleMock::mock("aztec_prv_resolveMessagingSecretStrategyV3").returns(
                ResolvedMessagingSecretStrategy::new_non_interactive_handshake(),
            );

            for i in 0..INVALID_RECIPIENT_DERIVATIONS.len() {
                // Each delivery needs its own secret, as they would otherwise emit the same nullifier.
                let random_secret = 999 + i as Field;
                let _ = OracleMock::mock("aztec_misc_getRandomField").returns(random_secret).times(1);

                assert_eq(
                    resolve_and_derive_log_tag(
                        context,
                        mode,
                        INVALID_RECIPIENT,
                        INVALID_RECIPIENT_DERIVATIONS[i],
                    ),
                    tag_from_secret_and_index(
                        compute_messaging_secret(MessagingSecretKind::invalid_recipient(), random_secret),
                        0,
                        mode,
                    ),
                );
                assert_eq(context.nullifiers.get(i).inner.value, compute_invalid_recipient_nullifier(random_secret));
            }

            assert_eq(resolve_oracle.times_called(), 0);
            assert_eq(context.nullifiers.len(), INVALID_RECIPIENT_DERIVATIONS.len());
        });
    }

    unconstrained fn mock_existing_handshake(maybe_handshake: Option<OutgoingHandshake>) {
        mock_outgoing_handshakes(
            SENDER,
            RECIPIENT,
            maybe_handshake.map_or(BoundedVec::new(), |handshake| BoundedVec::from_array([handshake])),
        );
    }

    /// Resolves the delivery's messaging secret and derives its tag, as on-chain delivery does.
    unconstrained fn resolve_and_derive_log_tag(
        context: &mut PrivateContext,
        mode: OnchainDeliveryMode,
        recipient: AztecAddress,
        messaging_secret_derivation: Option<MessagingSecretDerivation>,
    ) -> Field {
        let onchain_delivery_secrets = OnchainDeliverySecrets::resolve(
            context,
            mode,
            SENDER,
            recipient,
            messaging_secret_derivation,
        );
        derive_log_tag(onchain_delivery_secrets, context, mode, SENDER, recipient)
    }
}
