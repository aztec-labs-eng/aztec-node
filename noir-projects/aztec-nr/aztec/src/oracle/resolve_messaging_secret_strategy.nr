use crate::messages::delivery::{handshake::ExistingHandshake, OnchainDeliveryMode, ResolvedMessagingSecretStrategy};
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
pub(crate) unconstrained fn resolve_messaging_secret_strategy(
    sender: AztecAddress,
    recipient: AztecAddress,
    mode: OnchainDeliveryMode,
    recipient_info: RecipientInfo,
) -> ResolvedMessagingSecretStrategy {
    resolve_messaging_secret_strategy_oracle(sender, recipient, mode, recipient_info)
}

#[oracle(aztec_prv_resolveMessagingSecretStrategyV3)]
unconstrained fn resolve_messaging_secret_strategy_oracle(
    _sender: AztecAddress,
    _recipient: AztecAddress,
    _mode: OnchainDeliveryMode,
    _recipient_info: RecipientInfo,
) -> ResolvedMessagingSecretStrategy {}
