//! Address-derived messaging secrets, tagging indices and the sender for tags.

use crate::messages::delivery::{
    messaging_secret_derivation::{compute_messaging_secret, MessagingSecretKind},
    OnchainDeliveryMode,
};
use crate::protocol::address::AztecAddress;

/// Returns the sender-side address-derived messaging secret for `(sender, recipient)`.
///
/// Returns `None` for an invalid recipient address, and fails if PXE does not hold `sender`'s keys or `sender` is not
/// in the execution's scopes.
pub unconstrained fn get_address_derived_messaging_secret(
    sender: AztecAddress,
    recipient: AztecAddress,
) -> Option<Field> {
    get_address_derived_pre_messaging_secret(sender, recipient).map(|pre_messaging_secret| {
        compute_messaging_secret(MessagingSecretKind::address_derived(), pre_messaging_secret)
    })
}

/// Returns the sender-side address-derived pre messaging secret for `(sender, recipient)` (see
/// [`messaging_secret_derivation`](crate::messages::delivery::messaging_secret_derivation)).
///
/// PXE siloes it to the executing contract, as the
/// [requirements](crate::messages::delivery::messaging_secret_derivation#requirements) ask.
///
/// Returns `None` for an invalid recipient address, and fails if `sender`'s keys are not in the execution's scopes.
pub(crate) unconstrained fn get_address_derived_pre_messaging_secret(
    sender: AztecAddress,
    recipient: AztecAddress,
) -> Option<Field> {
    get_address_derived_pre_messaging_secret_oracle(sender, recipient)
}

#[oracle(aztec_prv_getAddressDerivedPreMessagingSecret)]
unconstrained fn get_address_derived_pre_messaging_secret_oracle(
    _sender: AztecAddress,
    _recipient: AztecAddress,
) -> Option<Field> {}

/// Returns the next sender-side tagging index for a given secret and delivery mode.
///
/// The caller already holds the messaging `secret`, whether obtained from [`get_address_derived_messaging_secret`]
/// or computed by the contract, and only needs the simulator to hand out a fresh per-secret, per-mode index; the caller
/// computes the tag itself. `mode` is converted into the [`OnchainDeliveryMode`] selecting the per-mode index counter,
/// so callers can pass either a concrete on-chain delivery builder or an explicit mode. Offchain messages are not
/// tagged, so only the onchain delivery variants can be used by this oracle.
///
/// The simulator persists the index increment only if the tagged log is found in an actual block; a reverting
/// transaction can otherwise cause the sender to skip indices and later produce messages that are not found by the
/// recipient.
pub unconstrained fn get_next_tagging_index<M>(secret: Field, mode: M) -> u32
where
    M: Into<OnchainDeliveryMode>,
{
    get_next_tagging_index_oracle(secret, mode.into())
}

#[oracle(aztec_prv_getNextTaggingIndex)]
unconstrained fn get_next_tagging_index_oracle(_secret: Field, _mode: OnchainDeliveryMode) -> u32 {}

/// Gets the sender for tags.
///
/// Returns the wallet-supplied default sender that on-chain messages are delivered from when the delivery sets no
/// sender override (see
/// [`with_sender`](crate::messages::delivery::OnchainUnconstrainedDelivery::with_sender)), in either delivery mode, or
/// `None` if no default was provided.
pub(crate) unconstrained fn get_sender_for_tags() -> Option<AztecAddress> {
    get_sender_for_tags_oracle()
}

#[oracle(aztec_prv_getSenderForTags)]
unconstrained fn get_sender_for_tags_oracle() -> Option<AztecAddress> {}
