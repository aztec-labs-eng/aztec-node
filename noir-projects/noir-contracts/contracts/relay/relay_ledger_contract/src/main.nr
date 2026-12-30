mod credit;
mod issue;
mod test;

use aztec::macros::aztec;

/// Holds the balances with which apps pay for relay requests, and issues the requests.
///
/// A request pays for an L1 call, for a fast proof, or for both. The ledger takes the most that it can cost from the
/// balance of the app that calls it, and authorizes the paired L1 vault to pay that amount with an L2-to-L1 message.
/// Apps make requests with the helpers in `relay_request_lib`.
///
/// An app takes out what it does not spend with [`withdraw`](RelayLedger::withdraw), and the vault pays it on L1.
///
/// The address of the vault is the `immutables_hash` of the ledger instance, so it is part of the address of the
/// ledger.
///
/// The ledger only checks the payment. Whether the payload is well-formed, matches its hash and can be executed is up
/// to the app that authorizes it and to the relayers that read it.
///
/// ## Credits
///
/// The vault credits an app with an L1-to-L2 message. Anyone can deliver it, in public or in private, and it can only
/// be delivered once: both ways consume the message with the same nullifier. Neither hides the app or the amount.
///
/// If a credit makes the balance overflow, nothing is credited and the message stays available, so the credit can be
/// delivered again, in either way, once the app has spent enough.
///
/// Since anyone can deliver a credit, a transaction that delivers one next to other actions fails if somebody else
/// delivers it first.
///
/// ## Withdrawals
///
/// Only the app itself can withdraw its balance, by calling this contract. So an app that has no function for it can
/// only spend its balance on requests, whoever deposited it.
///
/// A withdrawal leaves the balance at once, and cannot be cancelled. It never takes what is reserved for requests.
/// Once its epoch is proven, anyone can finalize it on the vault, at any later time. The vault then pays the whole
/// amount to the recipient.
///
/// An app can also request the L1 call that finalizes its withdrawal, in the same transaction or later. If somebody
/// else finalizes it first, that call fails. As with any other request that was not executed, what it reserved for the
/// call returns to the app as a credit after its deadline, but a tip for a fast proof is still paid if it was earned.
///
/// An app that has to leave with nothing behind should finalize its last withdrawal without paying for a request, since
/// what a request does not use comes back as another credit.
///
/// ## Limits
///
/// - A transaction can send 8 messages to L1. Each request and each withdrawal sends one.
/// - A request takes 7 fields of public calldata plus the size of its payload. The protocol limits the calldata of all
///   the public calls of a transaction to 16,000 fields, which is enough for 7 of the largest requests.
/// - Nodes reject transactions over 512 KiB, which is a lower limit: 6 of the largest requests, which leave less than
///   250 fields for all other public calls.
///
/// ## Deadlines
///
/// The ledger compares the deadlines with the anchor block of the transaction, which can be included up to 24 hours
/// later. An app then pays for a request whose deadline has already passed. To rule it out, it can call
/// `set_expiration_timestamp` with the deadline.
#[aztec]
pub contract RelayLedger {
    use crate::{
        credit::{credit_content, CREDIT_SECRET, get_vault_in_public},
        issue::{current_deployment, issue_proof, issue_relay},
    };
    use aztec::{
        macros::{events::event, functions::{external, internal, only_self, view}, storage::storage},
        protocol::address::{AztecAddress, EthAddress},
        state_vars::{Map, PublicMutable},
    };
    use relay_request_lib::{request::RelayDeployment, terms::RelayTerms, withdrawal::RelayWithdrawal};

    /// A request was paid for. It has all that is needed to settle the request on L1, but not its payload.
    #[event]
    pub struct RelayRequested {
        app: AztecAddress,
        salt: Field,
        payload_hash: Field,
        a: Field,
        b: Field,
    }

    /// An app withdrew part of its balance. It has all that is needed to finalize the withdrawal on L1.
    #[event]
    pub struct WithdrawalRequested {
        app: AztecAddress,
        salt: Field,
        amount: u128,
        recipient: EthAddress,
    }

    #[storage]
    struct Storage<Context> {
        balances: Map<AztecAddress, PublicMutable<u128, Context>, Context>,
    }

    // Each `request_relay` function requests an L1 call paid by the caller, and returns the request ID. A request
    // uses the one for the smallest size that holds its payload.
    //
    // Never add `#[allow_phase_change]` to a function that issues requests. The check that it removes keeps the
    // nullifier and the message of a request in the same phase of the transaction as the call that pays for it.
    // Otherwise, another contract of the transaction could place the start of the revertible phase between them, and
    // keep the request when the payment reverts.

    #[external("private")]
    fn request_relay_4_fields(terms: RelayTerms, salt: Field, payload_hash: Field, payload: [Field; 4]) -> Field {
        issue_relay(self.context, terms, salt, payload_hash, payload)
    }

    #[external("private")]
    fn request_relay_8_fields(terms: RelayTerms, salt: Field, payload_hash: Field, payload: [Field; 8]) -> Field {
        issue_relay(self.context, terms, salt, payload_hash, payload)
    }

    #[external("private")]
    fn request_relay_16_fields(terms: RelayTerms, salt: Field, payload_hash: Field, payload: [Field; 16]) -> Field {
        issue_relay(self.context, terms, salt, payload_hash, payload)
    }

    #[external("private")]
    fn request_relay_32_fields(terms: RelayTerms, salt: Field, payload_hash: Field, payload: [Field; 32]) -> Field {
        issue_relay(self.context, terms, salt, payload_hash, payload)
    }

    #[external("private")]
    fn request_relay_64_fields(terms: RelayTerms, salt: Field, payload_hash: Field, payload: [Field; 64]) -> Field {
        issue_relay(self.context, terms, salt, payload_hash, payload)
    }

    #[external("private")]
    fn request_relay_128_fields(terms: RelayTerms, salt: Field, payload_hash: Field, payload: [Field; 128]) -> Field {
        issue_relay(self.context, terms, salt, payload_hash, payload)
    }

    #[external("private")]
    fn request_relay_256_fields(terms: RelayTerms, salt: Field, payload_hash: Field, payload: [Field; 256]) -> Field {
        issue_relay(self.context, terms, salt, payload_hash, payload)
    }

    #[external("private")]
    fn request_relay_512_fields(terms: RelayTerms, salt: Field, payload_hash: Field, payload: [Field; 512]) -> Field {
        issue_relay(self.context, terms, salt, payload_hash, payload)
    }

    #[external("private")]
    fn request_relay_1024_fields(terms: RelayTerms, salt: Field, payload_hash: Field, payload: [Field; 1024]) -> Field {
        issue_relay(self.context, terms, salt, payload_hash, payload)
    }

    #[external("private")]
    fn request_relay_2048_fields(terms: RelayTerms, salt: Field, payload_hash: Field, payload: [Field; 2048]) -> Field {
        issue_relay(self.context, terms, salt, payload_hash, payload)
    }

    /// Requests a fast proof of the transaction paid by the caller, and returns the request ID.
    #[external("private")]
    fn request_proof(salt: Field, latency_tip: u128, latency_deadline: u64) -> Field {
        issue_proof(self.context, salt, latency_tip, latency_deadline)
    }

    /// Takes the cost of a request from the balance of the app that makes it.
    ///
    /// The calldata of this call continues after these arguments with the payload of the request, if it has one. This
    /// function does not read it: it is there for relayers to find it in the transaction. They recognize the call by
    /// its selector, so any change to these arguments or to the format of the request needs a new version of this
    /// function. They also have to check that its sender is the ledger, since any contract can enqueue a call to this
    /// function, and a call that reverts is still part of the transaction.
    #[external("public")]
    #[only_self]
    fn _debit_v1(app: AztecAddress, reservation: u128, salt: Field, payload_hash: Field, a: Field, b: Field) {
        assert_eq(reservation, RelayTerms::unpack(a, b).reservation(), "Reservation does not match the terms");
        let balance = self.storage.balances.at(app);
        let available = balance.read();
        assert(available >= reservation, "Insufficient balance for the request");
        balance.write(available - reservation);
        self.emit(RelayRequested { app, salt, payload_hash, a, b });
    }

    /// Delivers a credit from the vault to an app.
    ///
    /// `leaf_index` is the index of the message in the L1-to-L2 message tree. If the balance overflows, this call
    /// reverts, which also discards the nullifier of the message. In the setup phase, that rejects the whole
    /// transaction.
    #[external("public")]
    fn credit_public(app: AztecAddress, amount: u128, leaf_index: Field) {
        let vault = get_vault_in_public(self.address);
        self.context.consume_l1_to_l2_message(credit_content(app, amount), [CREDIT_SECRET], vault, leaf_index);
        self.internal.increase_balance(app, amount);
    }

    /// Delivers a credit from the vault to an app, for callers that cannot make public calls.
    ///
    /// `leaf_index` is the index of the message in the L1-to-L2 message tree. If the balance overflows, the public
    /// call that this function enqueues reverts. The protocol then discards the nullifier of the message, or the
    /// whole transaction if this function runs in its setup phase.
    // Never add `#[allow_phase_change]` to this function. The check that it removes keeps the nullifier in the same
    // phase of the transaction as the public call. Otherwise, the nullifier could remain when the public call
    // reverts, and the credit would be lost.
    #[external("private")]
    fn credit_private(app: AztecAddress, amount: u128, leaf_index: Field) {
        let vault = current_deployment(*self.context).vault;
        self.context.consume_l1_to_l2_message(credit_content(app, amount), [CREDIT_SECRET], vault, leaf_index);
        self.enqueue_self._credit(app, amount);
    }

    #[external("public")]
    #[only_self]
    fn _credit(app: AztecAddress, amount: u128) {
        self.internal.increase_balance(app, amount);
    }

    /// Takes `amount` from the balance of the caller, and authorizes the vault to pay it to `recipient` on L1.
    ///
    /// The caller has to be visible. Nobody can change the recipient later, not even the app. What is sent to an
    /// account that cannot use it is lost.
    ///
    /// `salt` tells apart the withdrawals of the caller. This function rejects a withdrawal that repeats the salt, the
    /// amount and the recipient of an earlier one. So the message of each withdrawal is unique, and an app can request
    /// the L1 call of the same withdrawal more than once, each time with a fresh salt for the request but without
    /// withdrawing again. The README of `@aztec-labs/relay-lib` explains how, in "Requesting an exit again".
    #[external("public")]
    fn withdraw(amount: u128, recipient: EthAddress, salt: Field) {
        let app = self.context.maybe_msg_sender().expect(f"Withdrawals need a visible caller");
        let vault = get_vault_in_public(self.address);
        assert(amount != 0, "Cannot withdraw a zero amount");
        // Public functions do not check the range of addresses in their arguments.
        recipient.validate();
        assert(!recipient.is_zero(), "Cannot withdraw to the zero address");
        assert(recipient != vault, "Cannot withdraw to the vault");

        let balance = self.storage.balances.at(app);
        let available = balance.read();
        assert(available >= amount, "Insufficient balance for the withdrawal");
        balance.write(available - amount);

        let deployment = RelayDeployment {
            l1_chain_id: self.context.chain_id(),
            rollup_version: self.context.version(),
            ledger: self.address,
            vault,
        };
        let withdrawal_id = RelayWithdrawal { app, salt, amount, recipient }.id(deployment);
        self.context.push_nullifier_unsafe(withdrawal_id);
        self.context.message_portal(vault, withdrawal_id);
        self.emit(WithdrawalRequested { app, salt, amount, recipient });
    }

    #[internal("public")]
    fn increase_balance(app: AztecAddress, amount: u128) {
        let balance = self.storage.balances.at(app);
        // The addition fails if it overflows.
        balance.write(balance.read() + amount);
    }

    /// Returns what an app can spend on requests or withdraw, in AZTEC base units.
    #[external("public")]
    #[view]
    fn balance_of(app: AztecAddress) -> u128 {
        self.storage.balances.at(app).read()
    }
}
