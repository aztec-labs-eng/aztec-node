use aztec::{
    oracle::get_contract_instance::get_contract_instance_immutables_hash_avm,
    protocol::{address::{AztecAddress, EthAddress}, hash::sha256_to_field, traits::ToField},
};

/// Secret of the messages that credit an app. It is public, so that anyone can deliver a credit.
pub(crate) global CREDIT_SECRET: Field = 0;

/// Computes the content of the message by which the vault credits an app.
pub(crate) fn credit_content(app: AztecAddress, amount: u128) -> Field {
    assert(!app.is_zero(), "Cannot credit the zero address");
    assert(amount != 0, "Cannot credit a zero amount");
    let app_word: [u8; 32] = app.to_field().to_be_bytes();
    let amount_word: [u8; 32] = (amount as Field).to_be_bytes();
    sha256_to_field(app_word.concat(amount_word))
}

/// Returns the vault of the ledger, in a public function.
pub(crate) fn get_vault_in_public(ledger: AztecAddress) -> EthAddress {
    let vault = EthAddress::from_field(get_contract_instance_immutables_hash_avm(ledger).unwrap());
    assert(!vault.is_zero(), "The ledger has no vault");
    vault
}
