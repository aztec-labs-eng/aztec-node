use crate::context::PrivateContext;
use crate::keys::getters::{KeyType, try_get_sk_app};
use crate::messages::delivery::{
    handshake::get_app_siloed_handshake, onchain_delivery_messaging_secret::OnchainDeliveryMessagingSecret,
};
use crate::oracle::{
    keys::get_public_keys_and_partial_address, notes::get_address_derived_messaging_secret, random::random,
};
use crate::protocol::{
    address::AztecAddress, constants::DOM_SEP__APP_SILOED_ECDH_SHARED_SECRET, hash::poseidon2_hash_with_separator,
    point::EmbeddedCurvePoint, traits::ToField,
};
use crate::standard_addresses::STANDARD_HANDSHAKE_REGISTRY_ADDRESS;

global NON_INTERACTIVE_HANDSHAKE: u8 = 1;
global ADDRESS_DERIVED: u8 = 2;
global INTERACTIVE_HANDSHAKE: u8 = 3;
global RECIPIENT_TSK: u8 = 4;
global HYBRID: u8 = 5;

/// Domain separator for the messaging secret derived from a recipient's app-siloed tagging key.
pub(crate) global DOM_SEP__RECIPIENT_TSK_SECRET: u32 = 1256167324;

/// Computes `recipient`'s recipient-tsk messaging secret from their app-siloed tagging secret key `tsk_app`.
///
/// Hashing in the address gives accounts that share a tagging key separate secrets.
pub(crate) fn compute_recipient_tsk_messaging_secret(tsk_app: Field, recipient: AztecAddress) -> Field {
    poseidon2_hash_with_separator(
        [tsk_app, recipient.to_field()],
        DOM_SEP__RECIPIENT_TSK_SECRET,
    )
}

/// Computes a shared secret point's messaging secret for a contract.
///
/// `h(DOM_SEP__APP_SILOED_ECDH_SHARED_SECRET, S.x, S.y, contract_address)`
pub fn compute_messaging_secret_from_point(shared_secret: EmbeddedCurvePoint, contract_address: AztecAddress) -> Field {
    // The separator name is ECDH-specific, but this silos any shared secret point, not only ECDH ones.
    poseidon2_hash_with_separator(
        [shared_secret.x, shared_secret.y, contract_address.to_field()],
        DOM_SEP__APP_SILOED_ECDH_SHARED_SECRET,
    )
}

/// Domain separator for the messaging secret a contract gets from a hybrid shared secret.
pub(crate) global DOM_SEP__HYBRID_MESSAGING_SECRET: u32 = 3760126800;

/// Computes a hybrid shared secret's messaging secret for a contract.
///
/// The hybrid shared secret is one made with
/// [`create_hybrid_shared_secret`](crate::keys::hybrid_shared_secret::create_hybrid_shared_secret).
///
/// `h(DOM_SEP__HYBRID_MESSAGING_SECRET, hybrid_shared_secret, contract_address)`
pub(crate) fn compute_hybrid_messaging_secret(hybrid_shared_secret: Field, contract_address: AztecAddress) -> Field {
    poseidon2_hash_with_separator(
        [hybrid_shared_secret, contract_address.to_field()],
        DOM_SEP__HYBRID_MESSAGING_SECRET,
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

    /// Resolves this choice into the [`OnchainDeliveryMessagingSecret`] that an on-chain message's tag and encryption
    /// derive from.
    pub(crate) fn into_onchain_delivery_messaging_secret(
        self,
        context: &mut PrivateContext,
        sender: AztecAddress,
        recipient: AztecAddress,
    ) -> OnchainDeliveryMessagingSecret {
        if self.kind == NON_INTERACTIVE_HANDSHAKE {
            existing_handshake_secrets_or_else(
                sender,
                recipient,
                || OnchainDeliveryMessagingSecret::new_non_interactive_handshake(context, sender, recipient),
            )
        } else if self.kind == INTERACTIVE_HANDSHAKE {
            existing_handshake_secrets_or_else(
                sender,
                recipient,
                || OnchainDeliveryMessagingSecret::new_interactive_handshake(context, sender, recipient),
            )
        } else if self.kind == ADDRESS_DERIVED {
            // Safety: the secret is untrusted, but address-derived tagging is unconstrained-only, where a wrong
            // secret only yields an undiscoverable tag. An invalid recipient has no shared secret, so we fall back
            // to a random (undiscoverable) secret rather than failing the send.
            let secret = unsafe { get_address_derived_messaging_secret(sender, recipient).unwrap_or_else(|| random()) };
            OnchainDeliveryMessagingSecret::unconstrained_secret(secret)
        } else if self.kind == RECIPIENT_TSK {
            // Safety: the secret is untrusted. Constrained delivery anchors it to the recipient's tagging key before
            // emitting the tag, and in unconstrained delivery a wrong secret only yields an undiscoverable tag.
            let secret = unsafe { get_recipient_tsk_messaging_secret(recipient) };
            OnchainDeliveryMessagingSecret::recipient_tsk(secret)
        } else {
            let kind = self.kind;
            panic(
                f"no on-chain message has messaging secret derivation kind: {kind}",
            )
        }
    }
}

/// Resolves to the secrets of a handshake already registered for `(sender, recipient)` (handshakes of either type
/// back both delivery modes), or to `fallback()` when none exists yet.
pub(crate) fn existing_handshake_secrets_or_else<Env>(
    sender: AztecAddress,
    recipient: AztecAddress,
    fallback: fn[Env]() -> OnchainDeliveryMessagingSecret,
) -> OnchainDeliveryMessagingSecret {
    // Safety: this only selects which messaging secret the tag derives from. A reused handshake's secrets are
    // constrained against the registry before a constrained tag is emitted; the fallback constrains (or rejects) its
    // own secret the same way.
    let existing = unsafe { get_app_siloed_handshake(STANDARD_HANDSHAKE_REGISTRY_ADDRESS, sender, recipient) };
    existing.map_or_else(fallback, |handshake| OnchainDeliveryMessagingSecret::existing_handshake(handshake.secrets))
}

/// Derives `recipient`'s recipient-tsk messaging secret for the executing contract.
///
/// Fails if PXE does not hold `recipient`'s keys or `recipient` is not in the execution's scopes.
pub unconstrained fn get_recipient_tsk_messaging_secret(recipient: AztecAddress) -> Field {
    let (public_keys, _) = get_public_keys_and_partial_address(recipient);
    let tsk_app = try_get_sk_app(public_keys.tpk_m_hash, KeyType::tagging()).expect(
        f"Key validation request denied: no scoped account has the tagging secret key of {recipient}",
    );
    compute_recipient_tsk_messaging_secret(tsk_app, recipient)
}

mod test {
    use crate::context::PrivateContext;
    use crate::hash::hash_args;
    use crate::keys::ecdh_shared_secret::derive_ecdh_shared_secret;
    use crate::messages::delivery::{
        handshake::{AppSiloedHandshake, AppSiloedHandshakeSecrets, HandshakeDetails},
        onchain_delivery_messaging_secret::OnchainDeliveryMessagingSecret,
        OnchainDeliveryMode,
    };
    use crate::oracle::execution_cache;
    use crate::oracle::resolve_messaging_secret_strategy::{RecipientInfo, resolve_messaging_secret_strategy};
    use crate::protocol::{address::AztecAddress, scalar::Scalar, traits::{FromField, Serialize}};
    use crate::test::helpers::test_environment::TestEnvironment;
    use super::{compute_hybrid_messaging_secret, compute_messaging_secret_from_point, MessagingSecretDerivation};
    use std::test::OracleMock;

    global SENDER: AztecAddress = AztecAddress::from_field(1);
    global RECIPIENT: AztecAddress = AztecAddress::from_field(8);

    #[test]
    unconstrained fn address_derived_uses_the_address_derived_secret() {
        let env = TestEnvironment::new();
        let secret: Field = 7;

        env.private_context(|context| {
            let _ = OracleMock::mock("aztec_prv_getAddressDerivedMessagingSecret").returns(Option::some(secret));

            let onchain_delivery_messaging_secret = MessagingSecretDerivation::address_derived()
                .into_onchain_delivery_messaging_secret(context, SENDER, RECIPIENT);
            assert_eq(onchain_delivery_messaging_secret, OnchainDeliveryMessagingSecret::unconstrained_secret(secret));
        });
    }

    #[test]
    unconstrained fn address_derived_falls_back_to_a_random_secret_for_an_invalid_recipient() {
        let env = TestEnvironment::new();
        let random_secret: Field = 999;

        env.private_context(|context| {
            let _ = OracleMock::mock("aztec_prv_getAddressDerivedMessagingSecret").returns(Option::<Field>::none());
            let _ = OracleMock::mock("aztec_misc_getRandomField").returns(random_secret);

            let onchain_delivery_messaging_secret = MessagingSecretDerivation::address_derived()
                .into_onchain_delivery_messaging_secret(context, SENDER, RECIPIENT);
            assert_eq(
                onchain_delivery_messaging_secret,
                OnchainDeliveryMessagingSecret::unconstrained_secret(random_secret),
            );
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
                MessagingSecretDerivation::recipient_tsk().into_onchain_delivery_messaging_secret(
                    context,
                    SENDER,
                    recipient,
                ),
                resolved.into_onchain_delivery_messaging_secret(context, SENDER, recipient, Option::none()),
            );
        });
    }

    #[test(should_fail_with = "Public keys not registered")]
    unconstrained fn recipient_tsk_fails_for_a_recipient_whose_keys_are_not_held() {
        let env = TestEnvironment::new();

        env.private_context(|context| {
            let _ = MessagingSecretDerivation::recipient_tsk().into_onchain_delivery_messaging_secret(
                context,
                SENDER,
                RECIPIENT,
            );
        });
    }

    #[test]
    unconstrained fn non_interactive_handshake_reuses_an_existing_handshake() {
        let env = TestEnvironment::new();
        let secrets = AppSiloedHandshakeSecrets { messaging_secret: 7, sender_only: 99 };

        env.private_context(|context| {
            mock_existing_handshake_secrets(Option::some(secrets));

            let onchain_delivery_messaging_secret = MessagingSecretDerivation::non_interactive_handshake()
                .into_onchain_delivery_messaging_secret(context, SENDER, RECIPIENT);
            assert_eq(onchain_delivery_messaging_secret, OnchainDeliveryMessagingSecret::existing_handshake(secrets));
        });
    }

    #[test]
    unconstrained fn non_interactive_handshake_creates_a_fresh_one_when_none_exists() {
        let env = TestEnvironment::new();
        let secrets = AppSiloedHandshakeSecrets { messaging_secret: 7, sender_only: 99 };

        env.private_context(|context| {
            mock_existing_handshake_secrets(Option::none());
            mock_handshake_creation(context, secrets);

            let onchain_delivery_messaging_secret = MessagingSecretDerivation::non_interactive_handshake()
                .into_onchain_delivery_messaging_secret(context, SENDER, RECIPIENT);
            assert_eq(onchain_delivery_messaging_secret.secret(), secrets.messaging_secret);
        });
    }

    #[test]
    unconstrained fn interactive_handshake_reuses_an_existing_handshake() {
        let env = TestEnvironment::new();
        let secrets = AppSiloedHandshakeSecrets { messaging_secret: 7, sender_only: 99 };

        env.private_context(|context| {
            mock_existing_handshake_secrets(Option::some(secrets));

            let onchain_delivery_messaging_secret = MessagingSecretDerivation::interactive_handshake()
                .into_onchain_delivery_messaging_secret(context, SENDER, RECIPIENT);
            assert_eq(onchain_delivery_messaging_secret, OnchainDeliveryMessagingSecret::existing_handshake(secrets));
        });
    }

    #[test]
    unconstrained fn interactive_handshake_creates_a_fresh_one_when_none_exists() {
        let env = TestEnvironment::new();
        let secrets = AppSiloedHandshakeSecrets { messaging_secret: 7, sender_only: 99 };

        env.private_context(|context| {
            mock_existing_handshake_secrets(Option::none());
            mock_handshake_creation(context, secrets);

            let onchain_delivery_messaging_secret = MessagingSecretDerivation::interactive_handshake()
                .into_onchain_delivery_messaging_secret(context, SENDER, RECIPIENT);
            assert_eq(onchain_delivery_messaging_secret.secret(), secrets.messaging_secret);
        });
    }

    #[test]
    unconstrained fn messaging_secret_differs_per_contract() {
        let secret_a = Scalar { lo: 0x1234, hi: 0x2345 };
        let pk_b = std::embedded_curve_ops::fixed_base_scalar_mul(Scalar { lo: 0x3456, hi: 0x4567 });

        let shared_secret = derive_ecdh_shared_secret(secret_a, pk_b);

        let contract_a = AztecAddress::from_field(0xAAAA);
        let contract_b = AztecAddress::from_field(0xBBBB);

        let messaging_secret_a = compute_messaging_secret_from_point(shared_secret, contract_a);
        let messaging_secret_b = compute_messaging_secret_from_point(shared_secret, contract_b);

        assert(messaging_secret_a != messaging_secret_b);
    }

    // PXE derives the recipient's side in TypeScript, whose tests pin the same value for the same inputs.
    #[test]
    fn hybrid_messaging_secret_matches_the_typescript_derivation() {
        assert_eq(
            compute_hybrid_messaging_secret(7, AztecAddress::from_field(42)),
            0x2163cd6fceadd9f938bdb1fa6237cecf0fb8cf5ee2a2aaea150354f705754d29,
        );
    }

    #[test]
    fn hybrid_messaging_secret_differs_per_contract() {
        assert(
            compute_hybrid_messaging_secret(7, AztecAddress::from_field(42))
                != compute_hybrid_messaging_secret(7, AztecAddress::from_field(43)),
        );
    }

    #[test]
    fn hybrid_messaging_secret_differs_per_hybrid_shared_secret() {
        assert(
            compute_hybrid_messaging_secret(7, AztecAddress::from_field(42))
                != compute_hybrid_messaging_secret(8, AztecAddress::from_field(42)),
        );
    }

    unconstrained fn mock_existing_handshake_secrets(maybe_secrets: Option<AppSiloedHandshakeSecrets>) {
        let _ = OracleMock::mock("aztec_utl_callUtilityFunction").returns(maybe_secrets
            .map(|secrets| AppSiloedHandshake { secrets, details: HandshakeDetails::non_interactive() })
            .serialize());
    }

    // The registry's handshake creation call returns the app-siloed secrets via the returns cache.
    unconstrained fn mock_handshake_creation(context: &mut PrivateContext, secrets: AppSiloedHandshakeSecrets) {
        let returns = secrets.serialize();
        let returns_hash = hash_args(returns);
        execution_cache::store(returns, returns_hash);
        let child_call_end_counter = context.get_side_effect_counter() + 1;
        let _ =
            OracleMock::mock("aztec_prv_callPrivateFunction").returns((child_call_end_counter, returns_hash)).times(1);
    }
}
