use crate::request::{RelayDeployment, sha256_words};
use aztec::protocol::{address::{AztecAddress, EthAddress}, traits::ToField};

/// A withdrawal of an app's balance from the ledger to an L1 account.
#[derive(Eq)]
pub struct RelayWithdrawal {
    /// The contract that withdraws.
    pub app: AztecAddress,
    /// Chosen by the app to tell its withdrawals apart.
    pub salt: Field,
    /// In AZTEC base units.
    pub amount: u128,
    /// The only account that the vault can pay.
    pub recipient: EthAddress,
}

impl RelayWithdrawal {
    /// Computes the ID of the withdrawal, which is also the content of the message that the ledger sends to the vault.
    ///
    /// It does not check that the values are valid. The ledger does so before it authorizes a withdrawal.
    pub fn id(self, deployment: RelayDeployment) -> Field {
        sha256_words([
            deployment.withdrawal_domain(),
            self.app.to_field(),
            self.salt,
            self.amount as Field,
            self.recipient.to_field(),
        ])
    }
}
