mod issue;
mod test;

use aztec::macros::aztec;

/// Holds the balances with which apps pay for relay requests, and issues the requests.
///
/// A request pays for an L1 call, for a fast proof, or for both. The ledger takes the most that it can cost from the
/// balance of the app that calls it, and authorizes the paired L1 vault to pay that amount with an L2-to-L1 message.
/// Apps make requests with the helpers in `relay_request_lib`.
///
/// The address of the vault is the `immutables_hash` of the ledger instance, so it is part of the address of the
/// ledger.
///
/// The ledger only checks the payment. Whether the payload is well-formed, matches its hash and can be executed is up
/// to the app that authorizes it and to the relayers that read it.
///
/// ## Limits
///
/// - A transaction can send 8 messages to L1, so it can make up to 8 requests, less the other messages that it sends.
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
    use crate::issue::{issue_proof, issue_relay};
    use aztec::{
        macros::{events::event, functions::{external, only_self, view}, storage::storage},
        protocol::address::AztecAddress,
        state_vars::{Map, PublicMutable},
    };
    use relay_request_lib::terms::RelayTerms;

    /// A request was paid for. It has all that is needed to settle the request on L1, but not its payload.
    #[event]
    pub struct RelayRequested {
        app: AztecAddress,
        salt: Field,
        payload_hash: Field,
        a: Field,
        b: Field,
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

    /// Returns what an app can spend on requests, in AZTEC base units.
    #[external("public")]
    #[view]
    fn balance_of(app: AztecAddress) -> u128 {
        self.storage.balances.at(app).read()
    }
}
