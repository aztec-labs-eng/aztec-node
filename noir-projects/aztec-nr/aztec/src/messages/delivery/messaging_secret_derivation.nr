//! Messaging secret derivation.
//!
//! Messages are tagged and encrypted with messaging secrets (see [`super::tag`]). Every messaging secret is derived in
//! two steps:
//!
//! 1. A derivation computes a pre messaging secret, from secrets that the sender and the recipient share or that only
//!    the recipient holds. Each derivation is a different kind of messaging secret.
//! 2. [`compute_messaging_secret`] converts the pre messaging secret into a messaging secret by combining it with the
//!    derivation's [messaging secret kind][`MessagingSecretKind`].
//!
//! ## Requirements
//!
//! Every derivation must silo its pre messaging secrets to the contract, whichever delivery modes it supports, so that
//! no other contract can find the contract's messages or decrypt them. Each derivation's docs say how it does so.
//!
//! ## Requirements for Constrained Delivery
//!
//! A derivation can only support constrained delivery if the contract can prove that its pre messaging secrets are:
//!
//! - **known to the recipient**, such that the recipient can find and decrypt the messages.
//! - **globally unique for each contract**: no other sequence, in this contract or any other, has the same one, to
//!   prevent two sequences from sharing tags and contracts from decrypting each other's messages.
//!
//! Each derivation is solely responsible for these properties of its own pre messaging secrets. The messaging secret
//! computation via [`compute_messaging_secret`] prevents different derivations from interfering with one another (i.e.
//! computing the same messaging secret, which would result in repeated tags), including derivations that don't support
//! constrained delivery (and are therefore not subject to the requirements above, including uniqueness) and those that
//! do.
//!
//! ## Derivations
//!
//! - **Handshake**: the handshake registry siloes the handshake secret to the contract. Every kind of handshake
//!   shares this derivation. All support unconstrained delivery, and some also support constrained delivery (see
//!   [`HandshakeDetails`](super::handshake::HandshakeDetails)).
//! - **Recipient tsk**: the recipient's tagging secret key, siloed to the contract, hashed with their address. Supports
//!   both delivery modes.
//! - **Address-derived**: the Diffie-Hellman exchange between the sender's and the recipient's address keys, siloed to
//!   the contract and hashed with the recipient's address. Supports unconstrained delivery only.
//! - **Arbitrary secret**: a secret registered for the recipient, siloed to the contract and hashed with the
//!   recipient's address. Supports unconstrained delivery only.
//! - **Hybrid**: a hybrid shared secret siloed to the contract. Supports offchain delivery.
<<<<<<< HEAD
//!
//! ## Legacy Streams
//!
//! Contracts compiled using versions of aztec.nr prior to 6.3 do not use [`compute_messaging_secret`]: their messaging
//! secrets are the address-derived and arbitrary-secret pre messaging secrets themselves, and those of
//! the handshakes registered in a wallet by hand are the handshakes' points siloed to the contract. PXE does not search
//! for these legacy streams on contracts using 6.3 or later: to do so they need to opt into them with the deprecated
//! `with_legacy_*` methods of
//! [`SyncSecretsOptions`](crate::messages::discovery::sync_secrets_options::SyncSecretsOptions).
=======
//! - **ECDH**: the ECDH shared secret between an ephemeral key and the recipient's address key, siloed to the contract.
//!   Supports offchain delivery.
>>>>>>> 44a520dea2 (feat!: separate salts and ephemeral keys from message ciphertexts (#893))

use crate::context::PrivateContext;
use crate::keys::getters::{KeyType, try_get_sk_app};
use crate::messages::delivery::{
    handshake::{get_preferred_outgoing_handshake, HandshakeDetails},
    onchain_delivery_secrets::OnchainDeliverySecrets,
    OnchainDeliveryMode,
};
use crate::oracle::{
    keys::get_public_keys_and_partial_address, notes::get_address_derived_pre_messaging_secret, random::random,
};
use crate::protocol::{address::AztecAddress, hash::poseidon2_hash_with_separator, traits::{Serialize, ToField}};
use crate::standard_addresses::STANDARD_HANDSHAKE_REGISTRY_ADDRESS;

global NON_INTERACTIVE_HANDSHAKE: u8 = 1;
global ADDRESS_DERIVED: u8 = 2;
global INTERACTIVE_HANDSHAKE: u8 = 3;
global RECIPIENT_TSK: u8 = 4;
global HYBRID: u8 = 5;
global POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE: u8 = 6;

/// Domain separator for the messaging secrets that [`compute_messaging_secret`] derives.
pub(crate) global DOM_SEP__MESSAGING_SECRET: u32 = 569875836;

/// A kind of messaging secret.
///
/// There is one for each derivation of pre messaging secrets.
#[derive(Eq, Serialize)]
pub(crate) struct MessagingSecretKind {
    inner: u8,
}

impl MessagingSecretKind {
    /// Derived from the recipient's tagging secret key.
    pub(crate) fn recipient_tsk() -> Self {
        Self { inner: 1 }
    }

    /// Derived from the sender's and the recipient's address keys.
    pub(crate) fn address_derived() -> Self {
        Self { inner: 2 }
    }

    /// Derived from an arbitrary secret registered for the recipient.
    pub(crate) fn arbitrary_secret() -> Self {
        Self { inner: 3 }
    }

    // Kind 4 is the handshakes registered in a wallet by hand. Only contracts compiled against Aztec.nr 6.2 or earlier
    // search them, but PXE serves them under this number, so no other kind can use it.

    /// Derived from a handshake of the handshake registry, of any kind.
    pub(crate) fn handshake() -> Self {
        Self { inner: 5 }
    }

    /// Derived from a hybrid shared secret.
    pub(crate) fn hybrid() -> Self {
        Self { inner: 6 }
    }

    /// Derived from an ECDH shared secret.
    pub(crate) fn ecdh() -> Self {
        Self { inner: 7 }
    }
}

/// Computes the messaging secret of a pre messaging secret of `kind`.
///
/// `h(DOM_SEP__MESSAGING_SECRET, kind, pre_messaging_secret)`
pub(crate) fn compute_messaging_secret(kind: MessagingSecretKind, pre_messaging_secret: Field) -> Field {
    poseidon2_hash_with_separator(
        [kind.inner as Field, pre_messaging_secret],
        DOM_SEP__MESSAGING_SECRET,
    )
}

/// Domain separator for the recipient-tsk pre messaging secret.
pub(crate) global DOM_SEP__RECIPIENT_TSK_PRE_MESSAGING_SECRET: u32 = 808584139;

/// Computes `recipient`'s recipient-tsk pre messaging secret from their app-siloed tagging secret key `tsk_app`.
///
/// Deriving it from `tsk_app` siloes it to the contract, as the
/// [requirements](crate::messages::delivery::messaging_secret_derivation#requirements) ask. Hashing in the address
/// gives accounts that share a tagging key separate secrets, and because each account only has a single tagging secret
/// key, this results in a globally unique secret for each contract.
pub(crate) fn compute_recipient_tsk_pre_messaging_secret(tsk_app: Field, recipient: AztecAddress) -> Field {
    poseidon2_hash_with_separator(
        [tsk_app, recipient.to_field()],
        DOM_SEP__RECIPIENT_TSK_PRE_MESSAGING_SECRET,
    )
}

/// A contract's choice of messaging secret derivation, made with the delivery builders' `via_*` methods (see
/// [`OnchainUnconstrainedDelivery`](super::OnchainUnconstrainedDelivery) and
/// [`OffchainDelivery`](super::OffchainDelivery)).
#[derive(Eq)]
pub(crate) struct MessagingSecretDerivation {
    kind: u8,
}

impl MessagingSecretDerivation {
    /// See [`via_non_interactive_handshake`](super::OnchainUnconstrainedDelivery::via_non_interactive_handshake).
    pub(crate) fn non_interactive_handshake() -> Self {
        Self { kind: NON_INTERACTIVE_HANDSHAKE }
    }

    /// See [`via_interactive_handshake`](super::OnchainUnconstrainedDelivery::via_interactive_handshake).
    pub(crate) fn interactive_handshake() -> Self {
        Self { kind: INTERACTIVE_HANDSHAKE }
    }

    /// See [`via_post_quantum_non_interactive_handshake`](
    /// super::OnchainUnconstrainedDelivery::via_post_quantum_non_interactive_handshake).
    pub(crate) fn post_quantum_non_interactive_handshake() -> Self {
        Self { kind: POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE }
    }

    /// See [`via_address_derived_secret`](super::OnchainUnconstrainedDelivery::via_address_derived_secret).
    pub(crate) fn address_derived() -> Self {
        Self { kind: ADDRESS_DERIVED }
    }

    /// See [`via_recipient_tsk_secret`](super::OnchainUnconstrainedDelivery::via_recipient_tsk_secret).
    pub(crate) fn recipient_tsk() -> Self {
        Self { kind: RECIPIENT_TSK }
    }

    /// See [`via_hybrid_secret`](super::OffchainDelivery::via_hybrid_secret).
    pub(crate) fn hybrid() -> Self {
        Self { kind: HYBRID }
    }

    /// Asserts this choice's `kind` is a compile-time constant.
    pub(crate) fn assert_kind_is_constant(self) {
        assert_constant(self.kind as Field);
    }

    /// Resolves this choice into the [`OnchainDeliverySecrets`] that an on-chain message's tag and encryption
    /// derive from, for a message delivered in `mode`.
    pub(crate) fn into_onchain_delivery_secrets(
        self,
        context: &mut PrivateContext,
        sender: AztecAddress,
        recipient: AztecAddress,
        mode: OnchainDeliveryMode,
    ) -> OnchainDeliverySecrets {
        let new_handshake_details = self.new_handshake_details();
        if new_handshake_details.is_some() {
            let requires_post_quantum = self.kind == POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE;
            // Safety: this only selects which messaging secret the tag derives from. A reused handshake's secrets are
            // constrained against the registry before a constrained tag is emitted, and a new handshake's are
            // constrained (or rejected) similarly.
            let existing = unsafe {
                get_preferred_outgoing_handshake(
                    STANDARD_HANDSHAKE_REGISTRY_ADDRESS,
                    sender,
                    recipient,
                    mode,
                    requires_post_quantum,
                )
            };
            if existing.is_some() {
                OnchainDeliverySecrets::existing_handshake(existing.unwrap_unchecked().secrets)
            } else {
                OnchainDeliverySecrets::new_handshake(
                    context,
                    sender,
                    recipient,
                    new_handshake_details.unwrap_unchecked(),
                )
            }
        } else if self.kind == ADDRESS_DERIVED {
            // Safety: the secret is untrusted, but address-derived tagging is unconstrained-only, where a wrong
            // secret only yields an undiscoverable tag. An invalid recipient has no shared secret, so we fall back
            // to a random (undiscoverable) secret rather than failing the send.
            let pre_messaging_secret =
                unsafe { get_address_derived_pre_messaging_secret(sender, recipient).unwrap_or_else(|| random()) };
            OnchainDeliverySecrets::address_derived(pre_messaging_secret)
        } else if self.kind == RECIPIENT_TSK {
            // Safety: the secret is untrusted. Constrained delivery anchors it to the recipient's tagging key before
            // emitting the tag, and in unconstrained delivery a wrong secret only yields an undiscoverable tag.
            let pre_messaging_secret = unsafe { get_recipient_tsk_pre_messaging_secret(recipient) };
            OnchainDeliverySecrets::recipient_tsk(pre_messaging_secret)
        } else {
            let kind = self.kind;
            panic(
                f"no on-chain message has messaging secret derivation kind: {kind}",
            )
        }
    }

    /// The details of the handshake this choice establishes when there is none to reuse, if it is a handshake.
    fn new_handshake_details(self) -> Option<HandshakeDetails> {
        if self.kind == NON_INTERACTIVE_HANDSHAKE {
            Option::some(HandshakeDetails::non_interactive())
        } else if self.kind == INTERACTIVE_HANDSHAKE {
            Option::some(HandshakeDetails::interactive())
        } else if self.kind == POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE {
            Option::some(HandshakeDetails::post_quantum_non_interactive())
        } else {
            Option::none()
        }
    }
}

/// Derives `recipient`'s recipient-tsk messaging secret for the executing contract.
///
/// Fails if PXE does not hold `recipient`'s keys or `recipient` is not in the execution's scopes.
pub unconstrained fn get_recipient_tsk_messaging_secret(recipient: AztecAddress) -> Field {
    compute_messaging_secret(
        MessagingSecretKind::recipient_tsk(),
        get_recipient_tsk_pre_messaging_secret(recipient),
    )
}

/// Derives `recipient`'s recipient-tsk pre messaging secret for the executing contract.
///
/// Fails if PXE does not hold `recipient`'s keys or `recipient` is not in the execution's scopes.
pub(crate) unconstrained fn get_recipient_tsk_pre_messaging_secret(recipient: AztecAddress) -> Field {
    let (public_keys, _) = get_public_keys_and_partial_address(recipient);
    let tsk_app = try_get_sk_app(public_keys.tpk_m_hash, KeyType::tagging()).expect(
        f"Key validation request denied: no scoped account has the tagging secret key of {recipient}",
    );
    compute_recipient_tsk_pre_messaging_secret(tsk_app, recipient)
}

mod test {
    use crate::messages::delivery::{
        handshake::{
            AppSiloedHandshakeSecrets,
            HandshakeDetails,
            INTERACTIVE_HANDSHAKE_SELECTOR,
            NON_INTERACTIVE_HANDSHAKE_SELECTOR,
            OutgoingHandshake,
            POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_SELECTOR,
            test::{mock_handshake_creation, mock_outgoing_handshakes},
        },
        onchain_delivery_secrets::OnchainDeliverySecrets,
        OnchainDeliveryMode,
    };
    use crate::oracle::resolve_messaging_secret_strategy::{RecipientInfo, resolve_messaging_secret_strategy};
    use crate::protocol::{address::AztecAddress, traits::FromField};
    use crate::test::helpers::test_environment::TestEnvironment;
    use super::{compute_messaging_secret, MessagingSecretDerivation, MessagingSecretKind};
    use std::test::OracleMock;

    global SENDER: AztecAddress = AztecAddress::from_field(1);
    global RECIPIENT: AztecAddress = AztecAddress::from_field(8);

    #[test]
    unconstrained fn address_derived_uses_the_address_derived_secret() {
        let env = TestEnvironment::new();
        let secret: Field = 7;

        env.private_context(|context| {
            let _ = OracleMock::mock("aztec_prv_getAddressDerivedPreMessagingSecret").returns(Option::some(secret));

            let onchain_delivery_secrets = MessagingSecretDerivation::address_derived().into_onchain_delivery_secrets(
                context,
                SENDER,
                RECIPIENT,
                OnchainDeliveryMode::onchain_unconstrained(),
            );
            assert_eq(onchain_delivery_secrets, OnchainDeliverySecrets::address_derived(secret));
        });
    }

    #[test]
    unconstrained fn address_derived_falls_back_to_a_random_secret_for_an_invalid_recipient() {
        let env = TestEnvironment::new();
        let random_secret: Field = 999;

        env.private_context(|context| {
            let _ = OracleMock::mock("aztec_prv_getAddressDerivedPreMessagingSecret").returns(Option::<Field>::none());
            let _ = OracleMock::mock("aztec_misc_getRandomField").returns(random_secret);

            let onchain_delivery_secrets = MessagingSecretDerivation::address_derived().into_onchain_delivery_secrets(
                context,
                SENDER,
                RECIPIENT,
                OnchainDeliveryMode::onchain_unconstrained(),
            );
            assert_eq(onchain_delivery_secrets, OnchainDeliverySecrets::address_derived(random_secret));
        });
    }

    // PXE resolves the recipient-tsk secret it scans for, so aztec-nr's own derivation must match it.
    #[test]
    unconstrained fn recipient_tsk_derives_the_secret_pxe_resolves() {
        let mut env = TestEnvironment::new();
        let app = env.create_contract_account();
        let recipient = env.create_light_account();

        env.private_context_at(app, |context| {
            let resolved = resolve_messaging_secret_strategy(
                SENDER,
                recipient,
                OnchainDeliveryMode::onchain_unconstrained(),
                RecipientInfo { existing_handshake: Option::none(), has_post_quantum_public_key: false },
            );

            assert_eq(
                MessagingSecretDerivation::recipient_tsk().into_onchain_delivery_secrets(
                    context,
                    SENDER,
                    recipient,
                    OnchainDeliveryMode::onchain_unconstrained(),
                ),
                resolved.into_onchain_delivery_secrets(context, SENDER, recipient, Option::none()),
            );
        });
    }

    #[test(should_fail_with = "Public keys not registered")]
    unconstrained fn recipient_tsk_fails_for_a_recipient_whose_keys_are_not_held() {
        let env = TestEnvironment::new();

        env.private_context(|context| {
            let _ = MessagingSecretDerivation::recipient_tsk().into_onchain_delivery_secrets(
                context,
                SENDER,
                RECIPIENT,
                OnchainDeliveryMode::onchain_unconstrained(),
            );
        });
    }

    #[test]
    unconstrained fn non_interactive_handshake_reuses_an_existing_handshake() {
        let env = TestEnvironment::new();
        let secrets = AppSiloedHandshakeSecrets { pre_messaging_secret: 7, sender_only: 99 };

        env.private_context(|context| {
            mock_existing_handshake_secrets(Option::some(secrets));

            let onchain_delivery_secrets = MessagingSecretDerivation::non_interactive_handshake()
                .into_onchain_delivery_secrets(context, SENDER, RECIPIENT, OnchainDeliveryMode::onchain_unconstrained()
                    );
            assert_eq(onchain_delivery_secrets, OnchainDeliverySecrets::existing_handshake(secrets));
        });
    }

    #[test]
    unconstrained fn non_interactive_handshake_creates_a_fresh_one_when_none_exists() {
        let env = TestEnvironment::new();
        let secrets = AppSiloedHandshakeSecrets { pre_messaging_secret: 7, sender_only: 99 };

        env.private_context(|context| {
            mock_existing_handshake_secrets(Option::none());
            mock_handshake_creation(
                context,
                NON_INTERACTIVE_HANDSHAKE_SELECTOR,
                SENDER,
                RECIPIENT,
                secrets,
            );

            let onchain_delivery_secrets = MessagingSecretDerivation::non_interactive_handshake()
                .into_onchain_delivery_secrets(context, SENDER, RECIPIENT, OnchainDeliveryMode::onchain_unconstrained()
                    );
            assert_eq(onchain_delivery_secrets.messaging_secret(), secrets.messaging_secret());
        });
    }

    #[test]
    unconstrained fn interactive_handshake_reuses_an_existing_handshake() {
        let env = TestEnvironment::new();
        let secrets = AppSiloedHandshakeSecrets { pre_messaging_secret: 7, sender_only: 99 };

        env.private_context(|context| {
            mock_existing_handshake_secrets(Option::some(secrets));

            let onchain_delivery_secrets = MessagingSecretDerivation::interactive_handshake()
                .into_onchain_delivery_secrets(context, SENDER, RECIPIENT, OnchainDeliveryMode::onchain_unconstrained()
                    );
            assert_eq(onchain_delivery_secrets, OnchainDeliverySecrets::existing_handshake(secrets));
        });
    }

    #[test]
    unconstrained fn interactive_handshake_creates_a_fresh_one_when_none_exists() {
        let env = TestEnvironment::new();
        let secrets = AppSiloedHandshakeSecrets { pre_messaging_secret: 7, sender_only: 99 };

        env.private_context(|context| {
            mock_existing_handshake_secrets(Option::none());
            mock_handshake_creation(
                context,
                INTERACTIVE_HANDSHAKE_SELECTOR,
                SENDER,
                RECIPIENT,
                secrets,
            );

            let onchain_delivery_secrets = MessagingSecretDerivation::interactive_handshake()
                .into_onchain_delivery_secrets(context, SENDER, RECIPIENT, OnchainDeliveryMode::onchain_unconstrained()
                    );
            assert_eq(onchain_delivery_secrets.messaging_secret(), secrets.messaging_secret());
        });
    }

    #[test]
    unconstrained fn post_quantum_non_interactive_handshake_reuses_an_existing_post_quantum_handshake() {
        let env = TestEnvironment::new();
        let secrets = AppSiloedHandshakeSecrets { pre_messaging_secret: 7, sender_only: 99 };

        env.private_context(|context| {
            mock_outgoing_handshakes(
                SENDER,
                RECIPIENT,
                BoundedVec::from_array([
                    OutgoingHandshake { secrets, details: HandshakeDetails::post_quantum_non_interactive() },
                ]),
            );

            let onchain_delivery_secrets = MessagingSecretDerivation::post_quantum_non_interactive_handshake()
                .into_onchain_delivery_secrets(context, SENDER, RECIPIENT, OnchainDeliveryMode::onchain_unconstrained()
                    );
            assert_eq(onchain_delivery_secrets, OnchainDeliverySecrets::existing_handshake(secrets));
        });
    }

    #[test]
    unconstrained fn post_quantum_non_interactive_handshake_creates_a_fresh_one_when_none_is_post_quantum() {
        let env = TestEnvironment::new();
        let existing_secrets = AppSiloedHandshakeSecrets { pre_messaging_secret: 1, sender_only: 2 };
        let secrets = AppSiloedHandshakeSecrets { pre_messaging_secret: 7, sender_only: 99 };

        env.private_context(|context| {
            mock_existing_handshake_secrets(Option::some(existing_secrets));
            mock_handshake_creation(
                context,
                POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_SELECTOR,
                SENDER,
                RECIPIENT,
                secrets,
            );

            let onchain_delivery_secrets = MessagingSecretDerivation::post_quantum_non_interactive_handshake()
                .into_onchain_delivery_secrets(context, SENDER, RECIPIENT, OnchainDeliveryMode::onchain_unconstrained()
                    );
            assert_eq(onchain_delivery_secrets.messaging_secret(), secrets.messaging_secret());
        });
    }

    #[test]
    unconstrained fn post_quantum_non_interactive_handshake_creates_a_fresh_one_when_none_exists() {
        let env = TestEnvironment::new();
        let secrets = AppSiloedHandshakeSecrets { pre_messaging_secret: 7, sender_only: 99 };

        env.private_context(|context| {
            mock_existing_handshake_secrets(Option::none());
            mock_handshake_creation(
                context,
                POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_SELECTOR,
                SENDER,
                RECIPIENT,
                secrets,
            );

            let onchain_delivery_secrets = MessagingSecretDerivation::post_quantum_non_interactive_handshake()
                .into_onchain_delivery_secrets(context, SENDER, RECIPIENT, OnchainDeliveryMode::onchain_unconstrained()
                    );
            assert_eq(onchain_delivery_secrets.messaging_secret(), secrets.messaging_secret());
        });
    }

    #[test]
    unconstrained fn non_interactive_handshake_creates_a_fresh_one_for_constrained_delivery_if_none_supports_it() {
        let env = TestEnvironment::new();
        let secrets = AppSiloedHandshakeSecrets { pre_messaging_secret: 7, sender_only: 99 };

        env.private_context(|context| {
            mock_existing_handshake_without_constrained_delivery_support();
            mock_handshake_creation(
                context,
                NON_INTERACTIVE_HANDSHAKE_SELECTOR,
                SENDER,
                RECIPIENT,
                secrets,
            );

            let onchain_delivery_secrets = MessagingSecretDerivation::non_interactive_handshake()
                .into_onchain_delivery_secrets(context, SENDER, RECIPIENT, OnchainDeliveryMode::onchain_constrained());
            assert_eq(onchain_delivery_secrets.messaging_secret(), secrets.messaging_secret());
        });
    }

    #[test]
    unconstrained fn interactive_handshake_creates_a_fresh_one_for_constrained_delivery_if_none_supports_it() {
        let env = TestEnvironment::new();
        let secrets = AppSiloedHandshakeSecrets { pre_messaging_secret: 7, sender_only: 99 };

        env.private_context(|context| {
            mock_existing_handshake_without_constrained_delivery_support();
            mock_handshake_creation(
                context,
                INTERACTIVE_HANDSHAKE_SELECTOR,
                SENDER,
                RECIPIENT,
                secrets,
            );

            let onchain_delivery_secrets = MessagingSecretDerivation::interactive_handshake()
                .into_onchain_delivery_secrets(context, SENDER, RECIPIENT, OnchainDeliveryMode::onchain_constrained());
            assert_eq(onchain_delivery_secrets.messaging_secret(), secrets.messaging_secret());
        });
    }

    // PXE derives messaging secrets in TypeScript too, whose tests pin the same value for the same inputs.
    #[test]
    fn messaging_secret_matches_the_typescript_derivation() {
        assert_eq(
            compute_messaging_secret(MessagingSecretKind::recipient_tsk(), 7),
            0x193d120d8af0a7167e356307f160bb3345984268548ee8259c3bf803fe9892fb,
        );
    }

    #[test]
    fn messaging_secret_differs_per_kind() {
        let kinds = [
            MessagingSecretKind::recipient_tsk(),
            MessagingSecretKind::address_derived(),
            MessagingSecretKind::arbitrary_secret(),
            MessagingSecretKind::handshake(),
            MessagingSecretKind::hybrid(),
        ];
        for i in 0..kinds.len() {
            for j in i + 1..kinds.len() {
                assert(compute_messaging_secret(kinds[i], 7) != compute_messaging_secret(kinds[j], 7));
            }
        }
    }

    #[test]
    fn messaging_secret_differs_per_pre_messaging_secret() {
        assert(
            compute_messaging_secret(MessagingSecretKind::handshake(), 7)
                != compute_messaging_secret(MessagingSecretKind::handshake(), 8),
        );
    }

    #[test]
    fn messaging_secret_is_not_its_pre_messaging_secret() {
        assert(compute_messaging_secret(MessagingSecretKind::handshake(), 7) != 7);
    }

    unconstrained fn mock_existing_handshake_secrets(maybe_secrets: Option<AppSiloedHandshakeSecrets>) {
        mock_outgoing_handshakes(
            SENDER,
            RECIPIENT,
            maybe_secrets.map_or(BoundedVec::new(), |secrets| {
                BoundedVec::from_array(
                    [OutgoingHandshake { secrets, details: HandshakeDetails::non_interactive() }],
                )
            }),
        );
    }

    unconstrained fn mock_existing_handshake_without_constrained_delivery_support() {
        mock_outgoing_handshakes(
            SENDER,
            RECIPIENT,
            BoundedVec::from_array([
                OutgoingHandshake {
                    secrets: AppSiloedHandshakeSecrets { pre_messaging_secret: 1, sender_only: 2 },
                    details: HandshakeDetails::post_quantum_non_interactive(),
                },
            ]),
        );
    }
}
