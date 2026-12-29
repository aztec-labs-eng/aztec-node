use crate::messages::delivery::DeliveryMode;
use crate::protocol::address::AztecAddress;

/// Asks the wallet to authorize a classical delivery.
///
/// Such a delivery sends `recipient` a message, in `mode`, encrypted with a messaging secret that is not post-quantum.
///
/// Fails if the wallet does not authorize it.
pub(crate) unconstrained fn authorize_classical_delivery(recipient: AztecAddress, mode: DeliveryMode) {
    authorize_classical_delivery_oracle(recipient, mode);
}

#[oracle(aztec_prv_authorizeClassicalDelivery)]
unconstrained fn authorize_classical_delivery_oracle(recipient: AztecAddress, mode: DeliveryMode) {}
