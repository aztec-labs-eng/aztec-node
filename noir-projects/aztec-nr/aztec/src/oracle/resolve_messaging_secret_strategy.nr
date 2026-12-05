use crate::messages::delivery::{handshake::ExistingHandshake, OnchainDeliveryMode, ResolvedMessagingSecretStrategy};
use crate::oracle::random::random;
use crate::protocol::address::AztecAddress;

/// What the wallet is told about a message's recipient in order to choose a messaging secret strategy.
pub(crate) struct RecipientInfo {
    /// A handshake the sender has already established with the recipient, if any.
    pub(crate) existing_handshake: Option<ExistingHandshake>,
    /// Whether the recipient has registered a post-quantum public key.
    pub(crate) has_post_quantum_public_key: bool,
}

/// Resolves the messaging secret strategy for a message to `recipient`.
///
/// PXE applies the wallet's messaging secret strategy (performing app-siloing as needed) and returns the ready-to-use
/// [`ResolvedMessagingSecretStrategy`].
///
/// An invalid recipient has no shared secret to derive. Unconstrained delivery returns a random secret (an
/// undiscoverable tag) rather than letting a malformed recipient abort the send; constrained delivery instead fails,
/// since it cannot be served and must not silently emit an undiscoverable tag.
pub(crate) unconstrained fn resolve_messaging_secret_strategy(
    sender: AztecAddress,
    recipient: AztecAddress,
    mode: OnchainDeliveryMode,
    recipient_info: RecipientInfo,
) -> ResolvedMessagingSecretStrategy {
    if recipient.is_valid() {
        resolve_messaging_secret_strategy_oracle(sender, recipient, mode, recipient_info)
    } else if mode == OnchainDeliveryMode::onchain_constrained() {
        // Constrained delivery to an invalid recipient cannot be served, so fail.
        panic(
            "Cannot resolve a constrained messaging secret for an invalid recipient",
        )
    } else {
        // Unconstrained is best-effort: a random secret yields an undiscoverable tag instead of failing the send.
        ResolvedMessagingSecretStrategy::unconstrained_secret(random())
    }
}

#[oracle(aztec_prv_resolveMessagingSecretStrategyV2)]
unconstrained fn resolve_messaging_secret_strategy_oracle(
    _sender: AztecAddress,
    _recipient: AztecAddress,
    _mode: OnchainDeliveryMode,
    _recipient_info: RecipientInfo,
) -> ResolvedMessagingSecretStrategy {}

mod test {
    use crate::messages::delivery::{OnchainDeliveryMode, ResolvedMessagingSecretStrategy};
    use crate::protocol::{address::AztecAddress, traits::FromField};
    use super::{RecipientInfo, resolve_messaging_secret_strategy};
    use std::test::OracleMock;

    global VALID_RECIPIENT: AztecAddress = AztecAddress::from_field(8);
    global INVALID_RECIPIENT: AztecAddress = AztecAddress::from_field(3);
    global NO_RECIPIENT_INFO: RecipientInfo =
        RecipientInfo { existing_handshake: Option::none(), has_post_quantum_public_key: false };

    #[test]
    unconstrained fn asks_the_wallet_for_a_valid_recipient() {
        let resolved_secret = ResolvedMessagingSecretStrategy::unconstrained_secret(123);
        let _ = OracleMock::mock("aztec_prv_resolveMessagingSecretStrategyV2").returns(resolved_secret);

        let resolved = resolve_messaging_secret_strategy(
            AztecAddress::from_field(1),
            VALID_RECIPIENT,
            OnchainDeliveryMode::onchain_unconstrained(),
            NO_RECIPIENT_INFO,
        );
        assert_eq(resolved, resolved_secret);
    }

    #[test]
    unconstrained fn uses_a_random_secret_for_an_invalid_recipient_when_unconstrained() {
        let random_secret = 999;
        let _ = OracleMock::mock("aztec_misc_getRandomField").returns(random_secret);
        let resolve_oracle = OracleMock::mock("aztec_prv_resolveMessagingSecretStrategyV2").returns(
            ResolvedMessagingSecretStrategy::new_non_interactive_handshake(),
        );

        let resolved = resolve_messaging_secret_strategy(
            AztecAddress::from_field(1),
            INVALID_RECIPIENT,
            OnchainDeliveryMode::onchain_unconstrained(),
            NO_RECIPIENT_INFO,
        );
        assert_eq(resolved, ResolvedMessagingSecretStrategy::unconstrained_secret(random_secret));

        // An invalid recipient must short-circuit to the random secret without consulting the wallet.
        assert_eq(resolve_oracle.times_called(), 0);
    }

    #[test(should_fail_with = "Cannot resolve a constrained messaging secret for an invalid recipient")]
    unconstrained fn fails_for_an_invalid_recipient_when_constrained() {
        let _ = resolve_messaging_secret_strategy(
            AztecAddress::from_field(1),
            INVALID_RECIPIENT,
            OnchainDeliveryMode::onchain_constrained(),
            NO_RECIPIENT_INFO,
        );
    }
}
