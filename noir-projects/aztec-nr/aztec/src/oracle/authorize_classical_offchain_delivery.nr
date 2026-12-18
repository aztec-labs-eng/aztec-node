use crate::protocol::address::AztecAddress;

/// Asks the wallet to authorize a classical off-chain delivery.
///
/// Such a delivery sends `recipient` a message encrypted with no post-quantum messaging secret.
///
/// Fails if the wallet does not authorize it.
pub(crate) unconstrained fn authorize_classical_offchain_delivery(recipient: AztecAddress) {
    authorize_classical_offchain_delivery_oracle(recipient);
}

#[oracle(aztec_prv_authorizeClassicalOffchainDelivery)]
unconstrained fn authorize_classical_offchain_delivery_oracle(recipient: AztecAddress) {}
