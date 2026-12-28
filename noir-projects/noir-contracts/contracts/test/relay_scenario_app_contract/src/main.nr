mod test;

use aztec::macros::aztec;

/// Length of the part of the URL that is fixed. It ends in a slash, so nothing after it can change the host.
pub global URL_PREFIX_LEN: u32 = 93;
/// Length of what a request adds to that URL.
pub global SCENARIO_LEN: u32 = 32;

/// An app that pays for the relay requests of tests on live networks, from its own balance in the ledger.
///
/// Only its operator can spend that balance, and only on calls to the contracts that the app was deployed with. So a
/// relayer that executes the requests of this app makes no other calls, and nobody else can make it pay. Who gets the
/// tokens is fixed too: by the L1 contracts that it calls, and by `recovery` for what it withdraws from the ledger.
///
/// Each instance is for one scenario, so that a relayer can choose by the address of the app what it executes. What an
/// instance does not use is zero, and it does not make the requests that need it. All the functions that make requests
/// return the ID of the request.
#[aztec]
pub contract RelayScenarioApp {
    use super::{SCENARIO_LEN, URL_PREFIX_LEN};
    use aztec::{
        macros::{functions::{external, initializer, internal, view}, storage::storage},
        protocol::{
            address::{AztecAddress, EthAddress},
            hash::compute_l2_to_l1_message_hash,
            messaging::l2_to_l1_message::L2ToL1Message,
            traits::{Deserialize, Packable, Serialize},
        },
        state_vars::PublicImmutable,
    };
    use compressed_string::CompressedString;
    use relay_ledger_contract::RelayLedger;
    use relay_request_lib::{
        ledger::{request_proof, request_relay},
        payload::{
            L1_RESOLVER_PAYLOAD_TYPE, MessageReference, PLAIN_HTTP_PAYLOAD_TYPE, RelayPayload, RESOLVED_ARGS_FLAG,
            VANILLA_PAYLOAD_TYPE, WITNESSES_FLAG,
        },
        request::RelayDeployment,
        terms::RelayTerms,
        withdrawal::RelayWithdrawal,
    };
    use relay_test_bridge_contract::RelayTestBridge;

    #[derive(Deserialize, Eq, Packable, Serialize)]
    pub struct Config {
        /// The only account that can use the app.
        pub operator: AztecAddress,
        pub ledger: AztecAddress,
        /// The vault of the ledger.
        pub vault: EthAddress,
        /// The L1 contract that the requests for a sweep call.
        pub sweep: EthAddress,
        /// The L1 contract that the other requests call.
        pub target: EthAddress,
        /// The L1 contract that resolves arguments.
        pub resolver: EthAddress,
        /// The bridge on L2 whose exits the requests finalize.
        pub bridge: AztecAddress,
        /// The L1 account that gets what the app withdraws from the ledger.
        pub recovery: EthAddress,
    }

    #[storage]
    struct Storage<Context> {
        config: PublicImmutable<Config, Context>,
        /// Start of the URL of the server that resolves arguments.
        url_prefix: PublicImmutable<CompressedString<3, URL_PREFIX_LEN>, Context>,
    }

    #[external("public")]
    #[initializer]
    fn constructor(config: Config, url_prefix: str<URL_PREFIX_LEN>) {
        assert(!config.operator.is_zero(), "The operator cannot be zero");
        assert(!config.ledger.is_zero(), "The ledger cannot be zero");
        // Public functions do not check the range of addresses in their arguments.
        for address in [config.vault, config.sweep, config.target, config.resolver, config.recovery] {
            address.validate();
        }
        assert(!config.vault.is_zero(), "The vault cannot be zero");
        assert(!config.recovery.is_zero(), "The recovery account cannot be zero");
        assert(config.recovery != config.vault, "The recovery account cannot be the vault");
        self.storage.config.initialize(config);
        self.storage.url_prefix.initialize(CompressedString::from_string(url_prefix));
    }

    /// Requests a call that sends the tokens of a run to their recipient, once it has at least `minimum`.
    #[external("private")]
    fn request_sweep(terms: RelayTerms, salt: Field, run_id: Field, minimum: u128) -> Field {
        let config = self.internal.authorize_request(terms.deadline);
        assert(!config.sweep.is_zero(), "This instance has no sweep");
        let payload = RelayPayload {
            payload_type: VANILLA_PAYLOAD_TYPE,
            target: config.sweep,
            // sweep(bytes32,uint256)
            selector: 0xb7535bc8,
            flags: 0,
            fixed_args: run_id.to_be_bytes::<32>().concat((minimum as Field).to_be_bytes::<32>()),
            messages: [],
            handler_data: [],
        };
        request_relay(self.context, config.ledger, terms, salt, payload)
    }

    /// Requests a call whose last argument is the answer of a server to a question.
    ///
    /// `scenario` is the end of the URL, and tells the server how to behave.
    #[external("private")]
    fn request_answer_from_server(
        terms: RelayTerms,
        salt: Field,
        question: Field,
        scenario: str<SCENARIO_LEN>,
    ) -> Field {
        let config = self.internal.authorize_request(terms.deadline);
        let url_prefix = self.storage.url_prefix.read().to_bytes();
        assert(url_prefix[0] != 0, "This instance has no server");
        let payload = RelayPayload {
            payload_type: PLAIN_HTTP_PAYLOAD_TYPE,
            target: config.target,
            // answer(bytes32,bytes32,bytes)
            selector: 0x17e582da,
            flags: RESOLVED_ARGS_FLAG,
            fixed_args: answer_args(question, scenario),
            messages: [],
            handler_data: url_prefix.concat(scenario.as_bytes()),
        };
        request_relay(self.context, config.ledger, terms, salt, payload)
    }

    /// Requests a call whose last argument is the answer that an L1 contract gives to a question.
    ///
    /// That contract asks its gateway, and passes `scenario` on to it.
    #[external("private")]
    fn request_answer_from_resolver(
        terms: RelayTerms,
        salt: Field,
        question: Field,
        scenario: str<SCENARIO_LEN>,
    ) -> Field {
        let config = self.internal.authorize_request(terms.deadline);
        assert(!config.resolver.is_zero(), "This instance has no resolver");
        let payload = RelayPayload {
            payload_type: L1_RESOLVER_PAYLOAD_TYPE,
            target: config.target,
            // answer(bytes32,bytes32,bytes)
            selector: 0x17e582da,
            flags: RESOLVED_ARGS_FLAG,
            fixed_args: answer_args(question, scenario),
            messages: [],
            handler_data: config.resolver.to_be_bytes(),
        };
        request_relay(self.context, config.ledger, terms, salt, payload)
    }

    /// Burns tokens of the operator, and requests the call that releases them on L1.
    ///
    /// The operator has to authorize the bridge to burn them, with `salt` as the nonce, which is also the ID of the
    /// exit. The terms can have a tip for a fast proof.
    #[external("private")]
    fn exit(terms: RelayTerms, salt: Field, amount: u128) -> Field {
        let config = self.internal.authorize_request(terms.deadline);
        assert(!config.bridge.is_zero(), "This instance has no bridge");
        let content = self.call(RelayTestBridge::at(config.bridge).exit(salt, amount));
        let message = L2ToL1Message { recipient: config.target, content }.scope(config.bridge);
        let payload = RelayPayload {
            payload_type: VANILLA_PAYLOAD_TYPE,
            target: config.target,
            // exit(bytes32,uint256,(uint256,uint256,uint256,bytes32[])[])
            selector: 0x22befe41,
            flags: WITNESSES_FLAG,
            fixed_args: salt
                .to_be_bytes::<32>()
                .concat((amount as Field).to_be_bytes::<32>())
                // The offset of the list of witnesses, which the executor appends.
                .concat(96.to_be_bytes::<32>()),
            messages: [MessageReference::new(compute_l2_to_l1_message_hash(
                message,
                self.context.version(),
                self.context.chain_id(),
            ))],
            handler_data: [],
        };
        request_relay(self.context, config.ledger, terms, salt, payload)
    }

    /// Requests only a fast proof of the transaction.
    #[external("private")]
    fn request_fast_proof(salt: Field, latency_tip: u128, latency_deadline: u64) -> Field {
        let config = self.internal.authorize_request(latency_deadline);
        request_proof(
            self.context,
            config.ledger,
            salt,
            latency_tip,
            latency_deadline,
        )
    }

    /// Withdraws from the ledger to the recovery account. Anyone can finalize it on the vault once it is proven.
    #[external("private")]
    fn withdraw(salt: Field, amount: u128) {
        let config = self.internal.authorize();
        self.enqueue(RelayLedger::at(config.ledger).withdraw(amount, config.recovery, salt));
    }

    /// Withdraws from the ledger to the recovery account, and requests the L1 call that finalizes it.
    #[external("private")]
    fn withdraw_and_request_relay(terms: RelayTerms, salt: Field, amount: u128) -> Field {
        let config = self.internal.authorize_request(terms.deadline);
        self.enqueue(RelayLedger::at(config.ledger).withdraw(amount, config.recovery, salt));
        let deployment = RelayDeployment {
            l1_chain_id: self.context.chain_id(),
            rollup_version: self.context.version(),
            ledger: config.ledger,
            vault: config.vault,
        };
        let withdrawal = RelayWithdrawal { app: self.address, salt, amount, recipient: config.recovery };
        request_relay(
            self.context,
            config.ledger,
            terms,
            salt,
            withdrawal.finalization_payload(deployment),
        )
    }

    #[external("public")]
    #[view]
    fn get_config() -> Config {
        self.storage.config.read()
    }

    /// Checks that the operator makes the call.
    #[internal("private")]
    fn authorize() -> Config {
        let config = self.storage.config.read();
        assert(self.msg_sender() == config.operator, "Only the operator can use this app");
        config
    }

    /// Checks that the operator makes the call, and that the transaction is not included after a deadline, when nobody
    /// could get paid for the request.
    #[internal("private")]
    fn authorize_request(deadline: u64) -> Config {
        self.context.set_expiration_timestamp(deadline);
        self.internal.authorize()
    }

    /// Encodes the arguments of `answer(bytes32,bytes32,bytes)`, with the offset of the one that the executor appends.
    #[contract_library_method]
    fn answer_args(question: Field, scenario: str<SCENARIO_LEN>) -> [u8; 96] {
        question.to_be_bytes::<32>().concat(scenario.as_bytes()).concat(96.to_be_bytes::<32>())
    }
}
