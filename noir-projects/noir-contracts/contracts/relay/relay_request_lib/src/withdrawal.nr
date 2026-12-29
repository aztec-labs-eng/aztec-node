use crate::{payload::{MessageReference, RelayPayload}, request::{RelayDeployment, sha256_words}};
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

    /// Describes the L1 call that pays the withdrawal, for a request in the transaction that withdraws.
    pub fn finalization_payload(self, deployment: RelayDeployment) -> RelayPayload<160, 1, 0> {
        let message = MessageReference::from_message(
            deployment.ledger,
            deployment.vault,
            self.id(deployment),
            deployment.rollup_version,
            deployment.l1_chain_id,
        );
        let args = self
            .app
            .to_field()
            .to_be_bytes::<32>()
            .concat(self.salt.to_be_bytes::<32>())
            .concat((self.amount as Field).to_be_bytes::<32>())
            .concat(self.recipient.to_field().to_be_bytes::<32>());
        // finalizeWithdrawal(bytes32,bytes32,uint128,address,(uint256,uint256,uint256,bytes32[])[])
        RelayPayload::exit(deployment.vault, 0x809151b0, args, [message])
    }
}
