mod test;

use aztec::macros::aztec;

/// The app of the guide for app developers, in `yarn-project/relayer/docs`, which has the same code.
#[aztec]
pub contract SweepApp {
    use aztec::{
        macros::{functions::{external, initializer}, storage::storage},
        protocol::address::{AztecAddress, EthAddress},
        state_vars::PublicImmutable,
    };
    use relay_ledger_contract::RelayLedger;
    use relay_request_lib::{ledger::request_relay, payload::RelayPayload, terms::RelayTerms};

    #[storage]
    struct Storage<Context> {
        owner: PublicImmutable<AztecAddress, Context>,
        ledger: PublicImmutable<AztecAddress, Context>,
        sweep: PublicImmutable<EthAddress, Context>,
        recovery: PublicImmutable<EthAddress, Context>,
    }

    #[external("public")]
    #[initializer]
    fn constructor(owner: AztecAddress, ledger: AztecAddress, sweep: EthAddress, recovery: EthAddress) {
        sweep.validate();
        recovery.validate();
        assert(!owner.is_zero() & !ledger.is_zero());
        assert(!sweep.is_zero() & !recovery.is_zero());
        self.storage.owner.initialize(owner);
        self.storage.ledger.initialize(ledger);
        self.storage.sweep.initialize(sweep);
        self.storage.recovery.initialize(recovery);
    }

    #[external("private")]
    fn request_sweep(terms: RelayTerms, salt: Field, run_id: Field, minimum: u128) -> Field {
        assert(self.msg_sender() == self.storage.owner.read());
        self.context.set_expiration_timestamp(terms.deadline);
        let ledger = self.storage.ledger.read();
        let args = run_id.to_be_bytes::<32>().concat((minimum as Field).to_be_bytes::<32>());
        // sweep(bytes32,uint256)
        let payload = RelayPayload::vanilla(self.storage.sweep.read(), 0xb7535bc8, args);
        request_relay(self.context, ledger, terms, salt, payload)
    }

    #[external("private")]
    fn withdraw(salt: Field, amount: u128) {
        assert(self.msg_sender() == self.storage.owner.read());
        let ledger = self.storage.ledger.read();
        let recipient = self.storage.recovery.read();
        self.enqueue(RelayLedger::at(ledger).withdraw(amount, recipient, salt));
    }
}
