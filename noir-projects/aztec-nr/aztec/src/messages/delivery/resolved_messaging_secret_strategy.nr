use crate::context::PrivateContext;
use crate::protocol::{address::AztecAddress, traits::{Deserialize, Serialize}, utils::reader::Reader};
use super::{handshake::{AppSiloedHandshakeSecrets, HandshakeDetails}, onchain_delivery_secrets::OnchainDeliverySecrets};

global NEW_NON_INTERACTIVE_HANDSHAKE: u8 = 1;
global ADDRESS_DERIVED: u8 = 2;
global NEW_INTERACTIVE_HANDSHAKE: u8 = 3;
global RECIPIENT_TSK: u8 = 4;
global EXISTING_HANDSHAKE: u8 = 5;
global ARBITRARY_SECRET: u8 = 6;
global NEW_POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE: u8 = 7;

/// The outcome of the wallet's messaging secret strategy.
///
/// It is either a handshake for the contract to reuse or establish, or a pre messaging secret of the strategy's kind
/// (see [`messaging_secret_derivation`](super::messaging_secret_derivation)). Pre messaging secrets are already
/// app-siloed, so the contract never sees unsiloed key material.
///
/// PXE's `MessagingSecretStrategy` documents the strategies themselves: what each one reveals and requires, and which
/// delivery modes it supports.
#[derive(Eq, Serialize)]
pub struct ResolvedMessagingSecretStrategy {
    kind: u8,
    pre_messaging_secret: Field,
}

impl ResolvedMessagingSecretStrategy {
    /// A handshake for the contract to reuse.
    pub fn existing_handshake() -> Self {
        Self { kind: EXISTING_HANDSHAKE, pre_messaging_secret: 0 }
    }

    /// A handshake for the contract to establish.
    pub fn new_non_interactive_handshake() -> Self {
        Self { kind: NEW_NON_INTERACTIVE_HANDSHAKE, pre_messaging_secret: 0 }
    }

    /// The address-derived pre messaging secret of the sender and the recipient. It only supports unconstrained
    /// delivery.
    pub fn address_derived(pre_messaging_secret: Field) -> Self {
        Self { kind: ADDRESS_DERIVED, pre_messaging_secret }
    }

    /// The pre messaging secret of a secret the wallet chose. It only supports unconstrained delivery.
    pub fn arbitrary_secret(pre_messaging_secret: Field) -> Self {
        Self { kind: ARBITRARY_SECRET, pre_messaging_secret }
    }

    /// A handshake for the contract to establish.
    pub fn new_interactive_handshake() -> Self {
        Self { kind: NEW_INTERACTIVE_HANDSHAKE, pre_messaging_secret: 0 }
    }

    /// A post-quantum handshake for the contract to establish. It only supports unconstrained delivery.
    pub fn new_post_quantum_non_interactive_handshake() -> Self {
        Self { kind: NEW_POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE, pre_messaging_secret: 0 }
    }

    /// The recipient's pre messaging secret derived from their tagging key (see
    /// [`via_recipient_tsk_secret`](super::OnchainUnconstrainedDelivery::via_recipient_tsk_secret)).
    pub fn recipient_tsk(pre_messaging_secret: Field) -> Self {
        Self { kind: RECIPIENT_TSK, pre_messaging_secret }
    }

    /// Whether this is a pre messaging secret that only supports unconstrained delivery.
    pub fn is_unconstrained_secret(self) -> bool {
        (self.kind == ADDRESS_DERIVED) | (self.kind == ARBITRARY_SECRET)
    }

    /// Resolves this strategy into the [`OnchainDeliverySecrets`] that the message's tag and encryption derive
    /// from.
    ///
    /// `existing_handshake` holds the secrets of a handshake `sender` has already established with `recipient`, if any.
    pub(crate) fn into_onchain_delivery_secrets(
        self,
        context: &mut PrivateContext,
        sender: AztecAddress,
        recipient: AztecAddress,
        existing_handshake: Option<AppSiloedHandshakeSecrets>,
    ) -> OnchainDeliverySecrets {
        let new_handshake_details = self.new_handshake_details();
        if self.kind == EXISTING_HANDSHAKE {
            OnchainDeliverySecrets::existing_handshake(existing_handshake.expect(
                f"the wallet chose to reuse a handshake from {sender} to {recipient}, but none is registered",
            ))
        } else if new_handshake_details.is_some() {
            OnchainDeliverySecrets::new_handshake(
                context,
                sender,
                recipient,
                new_handshake_details.unwrap_unchecked(),
            )
        } else if self.kind == RECIPIENT_TSK {
            OnchainDeliverySecrets::recipient_tsk(self.pre_messaging_secret)
        } else if self.kind == ADDRESS_DERIVED {
            OnchainDeliverySecrets::address_derived(self.pre_messaging_secret)
        } else if self.kind == ARBITRARY_SECRET {
            OnchainDeliverySecrets::arbitrary_secret(self.pre_messaging_secret)
        } else {
            let kind = self.kind;
            panic(
                f"unrecognized resolved messaging secret strategy kind: {kind}",
            )
        }
    }

    /// The details of the handshake this strategy establishes, if it establishes one.
    fn new_handshake_details(self) -> Option<HandshakeDetails> {
        if self.kind == NEW_NON_INTERACTIVE_HANDSHAKE {
            Option::some(HandshakeDetails::non_interactive())
        } else if self.kind == NEW_INTERACTIVE_HANDSHAKE {
            Option::some(HandshakeDetails::interactive())
        } else if self.kind == NEW_POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE {
            Option::some(HandshakeDetails::post_quantum_non_interactive())
        } else {
            Option::none()
        }
    }

    /// Validates a raw discriminant, as deserialization must always reject unknown values.
    fn from_parts(kind: u8, pre_messaging_secret: Field) -> Self {
        let resolved = Self { kind, pre_messaging_secret };
        assert(
            (((kind == EXISTING_HANDSHAKE) | resolved.new_handshake_details().is_some()) & (pre_messaging_secret == 0))
                | (kind == ADDRESS_DERIVED)
                | (kind == ARBITRARY_SECRET)
                | (kind == RECIPIENT_TSK),
            f"unrecognized resolved messaging secret strategy kind: {kind}",
        );
        resolved
    }
}

impl Deserialize for ResolvedMessagingSecretStrategy {
    let N: u32 = 2;

    fn deserialize(fields: [Field; Self::N]) -> Self {
        Self::from_parts(fields[0] as u8, fields[1])
    }

    fn stream_deserialize<let K: u32>(reader: &mut Reader<K>) -> Self {
        let kind = reader.read() as u8;
        let pre_messaging_secret = reader.read();
        Self::from_parts(kind, pre_messaging_secret)
    }
}

mod test {
    use crate::protocol::traits::{Deserialize, Serialize};
    use super::ResolvedMessagingSecretStrategy;

    #[test]
    fn resolved_roundtrips_through_serialization() {
        let existing = ResolvedMessagingSecretStrategy::existing_handshake();
        let non_interactive = ResolvedMessagingSecretStrategy::new_non_interactive_handshake();
        let address_derived = ResolvedMessagingSecretStrategy::address_derived(42);
        let arbitrary_secret = ResolvedMessagingSecretStrategy::arbitrary_secret(42);
        let interactive = ResolvedMessagingSecretStrategy::new_interactive_handshake();
        let recipient_tsk = ResolvedMessagingSecretStrategy::recipient_tsk(42);
        let post_quantum_non_interactive =
            ResolvedMessagingSecretStrategy::new_post_quantum_non_interactive_handshake();

        assert(ResolvedMessagingSecretStrategy::deserialize(existing.serialize()) == existing);
        assert(ResolvedMessagingSecretStrategy::deserialize(non_interactive.serialize()) == non_interactive);
        assert(ResolvedMessagingSecretStrategy::deserialize(address_derived.serialize()) == address_derived);
        assert(ResolvedMessagingSecretStrategy::deserialize(arbitrary_secret.serialize()) == arbitrary_secret);
        assert(ResolvedMessagingSecretStrategy::deserialize(interactive.serialize()) == interactive);
        assert(ResolvedMessagingSecretStrategy::deserialize(recipient_tsk.serialize()) == recipient_tsk);
        assert(
            ResolvedMessagingSecretStrategy::deserialize(post_quantum_non_interactive.serialize())
                == post_quantum_non_interactive,
        );
    }

    #[test(should_fail_with = "unrecognized resolved messaging secret strategy kind")]
    fn deserializing_invalid_kind_fails() {
        let _ = ResolvedMessagingSecretStrategy::deserialize([99, 0]);
    }

    #[test(should_fail_with = "unrecognized resolved messaging secret strategy kind")]
    fn deserializing_existing_handshake_with_nonzero_secret_fails() {
        let _ = ResolvedMessagingSecretStrategy::deserialize([5, 123]);
    }

    #[test(should_fail_with = "unrecognized resolved messaging secret strategy kind")]
    fn deserializing_handshake_with_nonzero_secret_fails() {
        let _ = ResolvedMessagingSecretStrategy::deserialize([1, 123]);
    }

    #[test(should_fail_with = "unrecognized resolved messaging secret strategy kind")]
    fn deserializing_interactive_handshake_with_nonzero_secret_fails() {
        let _ = ResolvedMessagingSecretStrategy::deserialize([3, 123]);
    }

    #[test(should_fail_with = "unrecognized resolved messaging secret strategy kind")]
    fn deserializing_post_quantum_non_interactive_handshake_with_nonzero_secret_fails() {
        let _ = ResolvedMessagingSecretStrategy::deserialize([7, 123]);
    }
}
