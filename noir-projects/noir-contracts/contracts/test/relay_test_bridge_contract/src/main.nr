mod test;

use aztec::{macros::aztec, protocol::hash::sha256_to_field};

/// Secret of the messages of deposits. It is public, since only the operator can claim them, and only for itself.
pub global DEPOSIT_SECRET: Field = 0;

/// Computes the content of the message with which the bridge tells the portal about an exit.
pub fn exit_content(exit_id: Field, amount: u128) -> Field {
    // exit(bytes32,uint256)
    let selector: [u8; 4] = 0x5c7da70e.to_be_bytes();
    let id_word: [u8; 32] = exit_id.to_be_bytes();
    let amount_word: [u8; 32] = (amount as Field).to_be_bytes();
    sha256_to_field(selector.concat(id_word).concat(amount_word))
}

/// Moves test tokens between L1 and one account on L2.
///
/// All that it does is for its operator: deposits are minted to it, whoever made them on L1, and only its tokens can
/// exit. The portal pays the exits to a recipient of its own.
#[aztec]
pub contract RelayTestBridge {
    use super::{DEPOSIT_SECRET, exit_content};
    use aztec::{
        macros::{functions::{external, initializer, view}, storage::storage},
        protocol::{address::{AztecAddress, EthAddress}, traits::{Deserialize, Packable, Serialize}},
        state_vars::PublicImmutable,
    };
    use token::Token;
    use token_portal_content_hash_lib::get_mint_to_private_content_hash;

    #[derive(Deserialize, Eq, Packable, Serialize)]
    pub struct Config {
        /// The account that gets the deposits and makes the exits.
        pub operator: AztecAddress,
        /// The token, which has this contract as its only minter.
        pub token: AztecAddress,
        /// The L1 contract that keeps the tokens.
        pub portal: EthAddress,
    }

    #[storage]
    struct Storage<Context> {
        config: PublicImmutable<Config, Context>,
    }

    #[external("public")]
    #[initializer]
    fn constructor(config: Config) {
        assert(!config.operator.is_zero(), "The operator cannot be zero");
        assert(!config.token.is_zero(), "The token cannot be zero");
        config.portal.validate();
        assert(!config.portal.is_zero(), "The portal cannot be zero");
        self.storage.config.initialize(config);
    }

    /// Mints the tokens of a deposit to the operator, who has to call it.
    #[external("private")]
    fn claim(amount: u128, leaf_index: Field) {
        let config = self.storage.config.read();
        assert(self.msg_sender() == config.operator, "Only the operator can claim");
        self.context.consume_l1_to_l2_message(
            get_mint_to_private_content_hash(amount),
            [DEPOSIT_SECRET],
            config.portal,
            leaf_index,
        );
        self.call(Token::at(config.token).mint_to_private(config.operator, amount));
    }

    /// Burns tokens of the operator, and returns the content of the message that releases them on L1.
    ///
    /// Any contract can call it, but only with an authorization of the operator for this contract to burn that amount,
    /// with the ID of the exit as the nonce. An authorization works once, so no two exits have the same message.
    #[external("private")]
    fn exit(exit_id: Field, amount: u128) -> Field {
        let config = self.storage.config.read();
        assert(amount != 0, "Cannot exit with a zero amount");
        self.call(Token::at(config.token).burn_private(config.operator, amount, exit_id));
        let content = exit_content(exit_id, amount);
        self.context.message_portal(config.portal, content);
        content
    }

    #[external("private")]
    #[view]
    fn get_config() -> Config {
        self.storage.config.read()
    }

    #[external("public")]
    #[view]
    fn get_config_public() -> Config {
        self.storage.config.read()
    }
}
