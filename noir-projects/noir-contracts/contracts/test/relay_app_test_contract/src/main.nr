mod test;

use aztec::macros::aztec;

/// An app that pays for relay requests from its own balance in the ledger.
#[aztec]
pub contract RelayAppTest {
    use aztec::{
        macros::functions::external,
        protocol::{
            address::{AztecAddress, EthAddress},
            hash::compute_l2_to_l1_message_hash,
            messaging::l2_to_l1_message::L2ToL1Message,
        },
    };
    use relay_ledger_contract::RelayLedger;
    use relay_request_lib::{
        ledger::{request_encoded_relay, request_proof, request_relay},
        payload::{MAX_PAYLOAD_BUCKET, MessageReference, RelayPayload, VANILLA_PAYLOAD_TYPE, WITNESSES_FLAG},
        terms::RelayTerms,
    };

    /// Requests a call with one argument.
    #[external("private")]
    fn call_l1(ledger: AztecAddress, terms: RelayTerms, salt: Field, target: EthAddress, arg: Field) -> Field {
        let payload = RelayPayload {
            payload_type: VANILLA_PAYLOAD_TYPE,
            target,
            selector: 0x11223344,
            flags: 0,
            fixed_args: arg.to_be_bytes::<32>(),
            messages: [],
            handler_data: [],
        };
        request_relay(self.context, ledger, terms, salt, payload)
    }

    /// Requests a call that consumes a message sent by this function, and separately a proof of the transaction.
    #[external("private")]
    fn send_message_and_request_proof(
        ledger: AztecAddress,
        terms: RelayTerms,
        salt: Field,
        portal: EthAddress,
        content: Field,
    ) -> [Field; 2] {
        self.context.message_portal(portal, content);
        let message = MessageReference::new(compute_l2_to_l1_message_hash(
            L2ToL1Message { recipient: portal, content }.scope(self.address),
            self.context.version(),
            self.context.chain_id(),
        ));
        let payload = RelayPayload {
            payload_type: VANILLA_PAYLOAD_TYPE,
            target: portal,
            selector: 0x11223344,
            flags: WITNESSES_FLAG,
            fixed_args: content.to_be_bytes::<32>().concat([0; 96]),
            messages: [message],
            handler_data: [],
        };
        [
            request_relay(self.context, ledger, terms, salt, payload),
            request_proof(self.context, ledger, salt, 300, terms.deadline),
        ]
    }

    /// Makes the same request twice.
    #[external("private")]
    fn request_proof_twice(ledger: AztecAddress, salt: Field, latency_deadline: u64) {
        let _ = request_proof(self.context, ledger, salt, 300, latency_deadline);
        let _ = request_proof(self.context, ledger, salt, 300, latency_deadline);
    }

    /// Delivers the same credit in private and in public.
    #[external("private")]
    fn deliver_credit_twice(ledger: AztecAddress, app: AztecAddress, amount: u128, leaf_index: Field) {
        self.call(RelayLedger::at(ledger).credit_private(app, amount, leaf_index));
        self.enqueue(RelayLedger::at(ledger).credit_public(app, amount, leaf_index));
    }

    /// Makes `count` requests with payloads of the largest size, each in its own private call.
    #[external("private")]
    fn request_largest(ledger: AztecAddress, terms: RelayTerms, count: u32) {
        let _ = request_encoded_relay(
            self.context,
            ledger,
            terms,
            count as Field,
            1,
            [0; MAX_PAYLOAD_BUCKET],
        );
        if count > 1 {
            self.call_self.request_largest(ledger, terms, count - 1);
        }
    }
}
