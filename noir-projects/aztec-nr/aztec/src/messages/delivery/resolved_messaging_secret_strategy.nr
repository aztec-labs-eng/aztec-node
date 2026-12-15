use crate::context::PrivateContext;
use crate::protocol::{address::AztecAddress, traits::{Deserialize, Serialize}, utils::reader::Reader};
use super::{handshake::AppSiloedHandshakeSecrets, onchain_delivery_messaging_secret::OnchainDeliveryMessagingSecret};

global NEW_NON_INTERACTIVE_HANDSHAKE: u8 = 1;
global UNCONSTRAINED_SECRET: u8 = 2;
global NEW_INTERACTIVE_HANDSHAKE: u8 = 3;
global RECIPIENT_TSK: u8 = 4;
global EXISTING_HANDSHAKE: u8 = 5;

/// The outcome of the wallet's messaging secret strategy.
///
/// It is either a handshake for the contract to reuse or establish, or a messaging secret ready to use. Messaging
/// secrets are already app-siloed, so the contract derives the message tag from it directly and never sees unsiloed key
/// material.
///
/// PXE's `MessagingSecretStrategy` documents the strategies themselves: what each one reveals and requires, and which
/// delivery modes it supports.
#[derive(Eq, Serialize)]
pub struct ResolvedMessagingSecretStrategy {
    kind: u8,
    secret: Field,
}

impl ResolvedMessagingSecretStrategy {
    /// A handshake for the contract to reuse: PXE's `existing-handshake` strategy.
    pub fn existing_handshake() -> Self {
        Self { kind: EXISTING_HANDSHAKE, secret: 0 }
    }

    /// A handshake for the contract to establish: PXE's `new-non-interactive-handshake` strategy.
    pub fn new_non_interactive_handshake() -> Self {
        Self { kind: NEW_NON_INTERACTIVE_HANDSHAKE, secret: 0 }
    }

    /// A messaging secret ready to use, whose derivation the contract cannot verify. Only sound for unconstrained
    /// delivery.
    pub fn unconstrained_secret(secret: Field) -> Self {
        Self { kind: UNCONSTRAINED_SECRET, secret }
    }

    /// A handshake for the contract to establish: PXE's `new-interactive-handshake` strategy.
    pub fn new_interactive_handshake() -> Self {
        Self { kind: NEW_INTERACTIVE_HANDSHAKE, secret: 0 }
    }

    /// The recipient's messaging secret derived from their tagging key, ready to use (see
    /// [`via_recipient_tsk_secret`](super::OnchainUnconstrainedDelivery::via_recipient_tsk_secret)).
    pub fn recipient_tsk(secret: Field) -> Self {
        Self { kind: RECIPIENT_TSK, secret }
    }

    pub fn is_unconstrained_secret(self) -> bool {
        self.kind == UNCONSTRAINED_SECRET
    }

    /// Resolves this strategy into the [`OnchainDeliveryMessagingSecret`] that the message's tag and encryption derive
    /// from.
    ///
    /// `existing_handshake` holds the secrets of a handshake `sender` has already established with `recipient`, if any.
    pub(crate) fn into_onchain_delivery_messaging_secret(
        self,
        context: &mut PrivateContext,
        sender: AztecAddress,
        recipient: AztecAddress,
        existing_handshake: Option<AppSiloedHandshakeSecrets>,
    ) -> OnchainDeliveryMessagingSecret {
        if self.kind == EXISTING_HANDSHAKE {
            OnchainDeliveryMessagingSecret::existing_handshake(existing_handshake.expect(
                f"the wallet chose to reuse a handshake from {sender} to {recipient}, but none is registered",
            ))
        } else if self.kind == NEW_NON_INTERACTIVE_HANDSHAKE {
            OnchainDeliveryMessagingSecret::new_non_interactive_handshake(context, sender, recipient)
        } else if self.kind == NEW_INTERACTIVE_HANDSHAKE {
            OnchainDeliveryMessagingSecret::new_interactive_handshake(context, sender, recipient)
        } else if self.kind == RECIPIENT_TSK {
            OnchainDeliveryMessagingSecret::recipient_tsk(self.secret)
        } else {
            OnchainDeliveryMessagingSecret::unconstrained_secret(self.secret)
        }
    }

    /// Validates a raw discriminant, as deserialization must always reject unknown values.
    fn from_parts(kind: u8, secret: Field) -> Self {
        let resolved = Self { kind, secret };
        assert(
            (
                (
                    (kind == EXISTING_HANDSHAKE)
                        | (kind == NEW_NON_INTERACTIVE_HANDSHAKE)
                        | (kind == NEW_INTERACTIVE_HANDSHAKE)
                )
                    & (secret == 0)
            )
                | (kind == UNCONSTRAINED_SECRET)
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
        let secret = reader.read();
        Self::from_parts(kind, secret)
    }
}

mod test {
    use crate::protocol::traits::{Deserialize, Serialize};
    use super::ResolvedMessagingSecretStrategy;

    #[test]
    fn resolved_roundtrips_through_serialization() {
        let existing = ResolvedMessagingSecretStrategy::existing_handshake();
        let non_interactive = ResolvedMessagingSecretStrategy::new_non_interactive_handshake();
        let unconstrained_secret = ResolvedMessagingSecretStrategy::unconstrained_secret(42);
        let interactive = ResolvedMessagingSecretStrategy::new_interactive_handshake();
        let recipient_tsk = ResolvedMessagingSecretStrategy::recipient_tsk(42);

        assert(ResolvedMessagingSecretStrategy::deserialize(existing.serialize()) == existing);
        assert(ResolvedMessagingSecretStrategy::deserialize(non_interactive.serialize()) == non_interactive);
        assert(ResolvedMessagingSecretStrategy::deserialize(unconstrained_secret.serialize()) == unconstrained_secret);
        assert(ResolvedMessagingSecretStrategy::deserialize(interactive.serialize()) == interactive);
        assert(ResolvedMessagingSecretStrategy::deserialize(recipient_tsk.serialize()) == recipient_tsk);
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
}
