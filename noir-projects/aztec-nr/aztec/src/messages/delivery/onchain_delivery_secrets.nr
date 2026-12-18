use crate::context::PrivateContext;
use crate::messages::delivery::{
    constrained_delivery::{
        constrain_preexisting_handshake_secrets, constrain_recipient_tsk_secret, emit_handshake_sequence_nullifier,
        emit_recipient_tsk_sequence_nullifier,
    },
    handshake::{AppSiloedHandshakeSecrets, create_handshake, HandshakeDetails},
    messaging_secret_derivation::{compute_messaging_secret, MessagingSecretKind},
};
use crate::protocol::address::AztecAddress;
use crate::standard_addresses::STANDARD_HANDSHAKE_REGISTRY_ADDRESS;

/// How the sender obtained an [`OnchainDeliverySecrets`].
///
/// It decides what constrained delivery has to prove about the secrets, so several kinds share a
/// [`MessagingSecretKind`].
#[derive(Eq)]
struct OnchainDeliverySecretsKind {
    inner: u8,
}

impl OnchainDeliverySecretsKind {
    fn existing_handshake() -> Self {
        Self { inner: 1 }
    }

    fn new_handshake() -> Self {
        Self { inner: 2 }
    }

    fn address_derived() -> Self {
        Self { inner: 3 }
    }

    fn recipient_tsk() -> Self {
        Self { inner: 5 }
    }

    fn arbitrary_secret() -> Self {
        Self { inner: 6 }
    }

    fn is_handshake(self) -> bool {
        (self == Self::existing_handshake()) | (self == Self::new_handshake())
    }
}

/// The secrets an on-chain delivery uses, and how the sender obtained them.
#[derive(Eq)]
pub(crate) struct OnchainDeliverySecrets {
    kind: OnchainDeliverySecretsKind,
    /// The pre messaging secret the message's messaging secret derives from (see
    /// [`messaging_secret_derivation`](super::messaging_secret_derivation)). Every kind resolves to exactly one.
    pre_messaging_secret: Field,
    /// The handshake's [sender-only secret][`AppSiloedHandshakeSecrets::sender_only`], for the kinds that are
    /// handshakes.
    sender_only: Option<Field>,
    /// The details of the handshake, for the kind that establishes a new one.
    new_handshake_details: Option<HandshakeDetails>,
}

impl OnchainDeliverySecrets {
    /// Reuses the secrets of a handshake already registered for the pair.
    pub(crate) fn existing_handshake(secrets: AppSiloedHandshakeSecrets) -> Self {
        Self {
            kind: OnchainDeliverySecretsKind::existing_handshake(),
            pre_messaging_secret: secrets.pre_messaging_secret,
            sender_only: Option::some(secrets.sender_only),
            new_handshake_details: Option::none(),
        }
    }

    /// Establishes a fresh handshake with `details` (see the `via_*_handshake` methods of
    /// [`OnchainUnconstrainedDelivery`](super::OnchainUnconstrainedDelivery)).
    pub(crate) fn new_handshake(
        context: &mut PrivateContext,
        sender: AztecAddress,
        recipient: AztecAddress,
        details: HandshakeDetails,
    ) -> Self {
        let secrets = create_handshake(
            context,
            STANDARD_HANDSHAKE_REGISTRY_ADDRESS,
            sender,
            recipient,
            details,
        );
        Self {
            kind: OnchainDeliverySecretsKind::new_handshake(),
            pre_messaging_secret: secrets.pre_messaging_secret,
            sender_only: Option::some(secrets.sender_only),
            new_handshake_details: Option::some(details),
        }
    }

    /// The sender's and the recipient's address-derived pre messaging secret.
    ///
    /// It only supports unconstrained delivery (see
    /// [`via_address_derived_secret`](super::OnchainUnconstrainedDelivery::via_address_derived_secret)).
    pub(crate) fn address_derived(pre_messaging_secret: Field) -> Self {
        Self {
            kind: OnchainDeliverySecretsKind::address_derived(),
            pre_messaging_secret,
            sender_only: Option::none(),
            new_handshake_details: Option::none(),
        }
    }

    /// The pre messaging secret of an arbitrary secret.
    ///
    /// The arbitrary secret is one registered for the recipient, and only supports unconstrained delivery.
    pub(crate) fn arbitrary_secret(pre_messaging_secret: Field) -> Self {
        Self {
            kind: OnchainDeliverySecretsKind::arbitrary_secret(),
            pre_messaging_secret,
            sender_only: Option::none(),
            new_handshake_details: Option::none(),
        }
    }

    /// The recipient's pre messaging secret derived from their tagging key (see
    /// [`via_recipient_tsk_secret`](super::OnchainUnconstrainedDelivery::via_recipient_tsk_secret)).
    pub(crate) fn recipient_tsk(pre_messaging_secret: Field) -> Self {
        Self {
            kind: OnchainDeliverySecretsKind::recipient_tsk(),
            pre_messaging_secret,
            sender_only: Option::none(),
            new_handshake_details: Option::none(),
        }
    }

    /// The messaging secret the message's tag and encryption derive from.
    pub(crate) fn messaging_secret(self) -> Field {
        compute_messaging_secret(self.messaging_secret_kind(), self.pre_messaging_secret)
    }

    fn messaging_secret_kind(self) -> MessagingSecretKind {
        if self.kind == OnchainDeliverySecretsKind::recipient_tsk() {
            MessagingSecretKind::recipient_tsk()
        } else if self.kind == OnchainDeliverySecretsKind::address_derived() {
            MessagingSecretKind::address_derived()
        } else if self.kind == OnchainDeliverySecretsKind::arbitrary_secret() {
            MessagingSecretKind::arbitrary_secret()
        } else if self.kind.is_handshake() {
            MessagingSecretKind::handshake()
        } else {
            let kind = self.kind.inner;
            panic(f"unknown onchain delivery secrets kind: {kind}")
        }
    }

    /// Constrains `(pre messaging secret, index)` for constrained delivery and emits the sequence nullifier, each kind
    /// proving its secrets its own way. A kind that does not support constrained delivery rejects it here. Only called
    /// for constrained delivery.
    pub(crate) fn constrain(
        self,
        context: &mut PrivateContext,
        sender: AztecAddress,
        recipient: AztecAddress,
        index: u32,
    ) {
        if self.kind == OnchainDeliverySecretsKind::recipient_tsk() {
            constrain_recipient_tsk_secret(context, recipient, self.pre_messaging_secret, index);
            emit_recipient_tsk_sequence_nullifier(context, recipient, self.pre_messaging_secret, index);
        } else if (self.kind == OnchainDeliverySecretsKind::address_derived())
            | (self.kind == OnchainDeliverySecretsKind::arbitrary_secret()) {
            panic(
                "an unconstrained messaging secret does not support constrained delivery",
            );
        } else if self.kind.is_handshake() {
            let secrets = self.handshake_secrets();
            if self.kind == OnchainDeliverySecretsKind::existing_handshake() {
                constrain_preexisting_handshake_secrets(
                    context,
                    STANDARD_HANDSHAKE_REGISTRY_ADDRESS,
                    sender,
                    recipient,
                    secrets,
                    index,
                );
            } else if self.kind == OnchainDeliverySecretsKind::new_handshake() {
                // The secrets were already obtained in a constrained manner (at handshake creation in the registry), so
                // we only need to verify that the kind of handshake we created supports constrained delivery, and that
                // the index is 0.
                assert(
                    self.new_handshake_details.unwrap().supports_constrained_delivery(),
                    "the newly established handshake does not support constrained delivery",
                );
                assert(index == 0, "newly established handshake secret must start at index 0");
            } else {
                let kind = self.kind.inner;
                panic(f"unknown onchain delivery secrets kind: {kind}");
            }
            emit_handshake_sequence_nullifier(context, sender, recipient, secrets, index);
        } else {
            let kind = self.kind.inner;
            panic(f"unknown onchain delivery secrets kind: {kind}");
        }
    }

    /// The secrets of a kind that is a handshake.
    fn handshake_secrets(self) -> AppSiloedHandshakeSecrets {
        let kind = self.kind.inner;
        AppSiloedHandshakeSecrets {
            pre_messaging_secret: self.pre_messaging_secret,
            sender_only: self.sender_only.expect(f"onchain delivery secrets kind {kind} is not a handshake"),
        }
    }
}

mod test {
    use crate::context::PrivateContext;
    use crate::messages::delivery::constrained_delivery::{
        compute_handshake_sequence_nullifier, compute_recipient_tsk_sequence_nullifier,
    };
    use crate::messages::delivery::handshake::{
        AppSiloedHandshakeSecrets, HandshakeDetails, INTERACTIVE_HANDSHAKE_SELECTOR, NON_INTERACTIVE_HANDSHAKE_SELECTOR,
        POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_SELECTOR, test::mock_handshake_creation,
    };
    use crate::messages::delivery::messaging_secret_derivation::{compute_messaging_secret, MessagingSecretKind};
    use crate::protocol::{address::AztecAddress, traits::FromField};
    use crate::test::helpers::test_environment::TestEnvironment;
    use super::OnchainDeliverySecrets;
    use std::test::OracleMock;

    global SENDER: AztecAddress = AztecAddress::from_field(1);
    global RECIPIENT: AztecAddress = AztecAddress::from_field(8);

    #[test]
    unconstrained fn existing_handshake_holds_and_constrains_its_secrets() {
        let env = TestEnvironment::new();
        let secrets = AppSiloedHandshakeSecrets { pre_messaging_secret: 42, sender_only: 7 };
        let index: u32 = 3;

        env.private_context(|context| {
            let _ = OracleMock::mock("aztec_prv_isNullifierPending").returns(false).times(1);

            let onchain_delivery_secrets = OnchainDeliverySecrets::existing_handshake(secrets);
            assert_eq(onchain_delivery_secrets.messaging_secret(), secrets.messaging_secret());

            onchain_delivery_secrets.constrain(context, SENDER, RECIPIENT, index);
            assert_emitted_sequence_nullifier(context, secrets, index);
        });
    }

    #[test]
    unconstrained fn address_derived_derives_the_messaging_secret_of_its_kind() {
        assert_eq(
            OnchainDeliverySecrets::address_derived(42).messaging_secret(),
            compute_messaging_secret(MessagingSecretKind::address_derived(), 42),
        );
    }

    #[test]
    unconstrained fn arbitrary_secret_derives_the_messaging_secret_of_its_kind() {
        assert_eq(
            OnchainDeliverySecrets::arbitrary_secret(42).messaging_secret(),
            compute_messaging_secret(MessagingSecretKind::arbitrary_secret(), 42),
        );
    }

    #[test]
    unconstrained fn recipient_tsk_holds_and_constrains_its_secret() {
        let env = TestEnvironment::new();
        let pre_messaging_secret = 42;
        let index: u32 = 3;

        env.private_context(|context| {
            let _ = OracleMock::mock("aztec_prv_isNullifierPending").returns(false).times(1);

            let onchain_delivery_secrets = OnchainDeliverySecrets::recipient_tsk(pre_messaging_secret);
            assert_eq(
                onchain_delivery_secrets.messaging_secret(),
                compute_messaging_secret(MessagingSecretKind::recipient_tsk(), pre_messaging_secret),
            );

            onchain_delivery_secrets.constrain(context, SENDER, RECIPIENT, index);

            // The sequence nullifier binds no sender, so every sender to the recipient extends the same sequence.
            assert_eq(context.nullifiers.len(), 1);
            assert_eq(
                context.nullifiers.get(0).inner.value,
                compute_recipient_tsk_sequence_nullifier(RECIPIENT, pre_messaging_secret, index),
            );
        });
    }

    #[test]
    unconstrained fn new_non_interactive_handshake_creates_and_constrains_the_newly_established_secrets() {
        let env = TestEnvironment::new();
        let secrets = AppSiloedHandshakeSecrets { pre_messaging_secret: 7, sender_only: 9 };

        env.private_context(|context| {
            mock_handshake_creation(
                context,
                NON_INTERACTIVE_HANDSHAKE_SELECTOR,
                SENDER,
                RECIPIENT,
                secrets,
            );

            let onchain_delivery_secrets = OnchainDeliverySecrets::new_handshake(
                context,
                SENDER,
                RECIPIENT,
                HandshakeDetails::non_interactive(),
            );
            assert_eq(onchain_delivery_secrets.messaging_secret(), secrets.messaging_secret());

            onchain_delivery_secrets.constrain(context, SENDER, RECIPIENT, 0);
            assert_emitted_sequence_nullifier(context, secrets, 0);
        });
    }

    #[test]
    unconstrained fn new_interactive_handshake_creates_and_constrains_the_newly_established_secrets() {
        let env = TestEnvironment::new();
        let secrets = AppSiloedHandshakeSecrets { pre_messaging_secret: 12, sender_only: 34 };

        env.private_context(|context| {
            mock_handshake_creation(
                context,
                INTERACTIVE_HANDSHAKE_SELECTOR,
                SENDER,
                RECIPIENT,
                secrets,
            );

            let onchain_delivery_secrets =
                OnchainDeliverySecrets::new_handshake(context, SENDER, RECIPIENT, HandshakeDetails::interactive());
            assert_eq(onchain_delivery_secrets.messaging_secret(), secrets.messaging_secret());

            onchain_delivery_secrets.constrain(context, SENDER, RECIPIENT, 0);
            assert_emitted_sequence_nullifier(context, secrets, 0);
        });
    }

    #[test]
    unconstrained fn new_post_quantum_non_interactive_handshake_creates_the_newly_established_secrets() {
        let env = TestEnvironment::new();
        let secrets = AppSiloedHandshakeSecrets { pre_messaging_secret: 56, sender_only: 78 };

        env.private_context(|context| {
            mock_handshake_creation(
                context,
                POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_SELECTOR,
                SENDER,
                RECIPIENT,
                secrets,
            );

            let onchain_delivery_secrets = OnchainDeliverySecrets::new_handshake(
                context,
                SENDER,
                RECIPIENT,
                HandshakeDetails::post_quantum_non_interactive(),
            );
            assert_eq(onchain_delivery_secrets.messaging_secret(), secrets.messaging_secret());
        });
    }

    #[test(should_fail_with = "the newly established handshake does not support constrained delivery")]
    unconstrained fn new_post_quantum_non_interactive_handshake_does_not_support_constrained_delivery() {
        let env = TestEnvironment::new();
        env.private_context(|context| {
            mock_handshake_creation(
                context,
                POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_SELECTOR,
                SENDER,
                RECIPIENT,
                AppSiloedHandshakeSecrets { pre_messaging_secret: 0, sender_only: 0 },
            );

            OnchainDeliverySecrets::new_handshake(
                context,
                SENDER,
                RECIPIENT,
                HandshakeDetails::post_quantum_non_interactive(),
            )
                .constrain(context, SENDER, RECIPIENT, 0);
        });
    }

    // A newly established handshake secret is the source of truth, so its sequence must start at index 0.
    #[test(should_fail_with = "newly established handshake secret must start at index 0")]
    unconstrained fn fresh_handshake_secret_must_start_at_index_zero() {
        let env = TestEnvironment::new();
        env.private_context(|context| {
            mock_handshake_creation(
                context,
                NON_INTERACTIVE_HANDSHAKE_SELECTOR,
                SENDER,
                RECIPIENT,
                AppSiloedHandshakeSecrets { pre_messaging_secret: 0, sender_only: 0 },
            );

            OnchainDeliverySecrets::new_handshake(
                context,
                SENDER,
                RECIPIENT,
                HandshakeDetails::non_interactive(),
            )
                .constrain(context, SENDER, RECIPIENT, 1);
        });
    }

    #[test(should_fail_with = "an unconstrained messaging secret does not support constrained delivery")]
    unconstrained fn address_derived_does_not_support_constrained_delivery() {
        let env = TestEnvironment::new();
        env.private_context(|context| {
            OnchainDeliverySecrets::address_derived(7).constrain(
                context,
                AztecAddress::zero(),
                AztecAddress::zero(),
                0,
            );
        });
    }

    #[test(should_fail_with = "an unconstrained messaging secret does not support constrained delivery")]
    unconstrained fn arbitrary_secret_does_not_support_constrained_delivery() {
        let env = TestEnvironment::new();
        env.private_context(|context| {
            OnchainDeliverySecrets::arbitrary_secret(7).constrain(
                context,
                AztecAddress::zero(),
                AztecAddress::zero(),
                0,
            );
        });
    }

    unconstrained fn assert_emitted_sequence_nullifier(
        context: &mut PrivateContext,
        secrets: AppSiloedHandshakeSecrets,
        index: u32,
    ) {
        assert_eq(context.nullifiers.len(), 1);
        assert_eq(
            context.nullifiers.get(0).inner.value,
            compute_handshake_sequence_nullifier(SENDER, RECIPIENT, secrets, index),
        );
    }
}
