mod test;

use aztec::{
    macros::aztec,
    protocol::{
        address::{AztecAddress, EthAddress},
        hash::compute_l2_to_l1_message_hash,
        messaging::l2_to_l1_message::L2ToL1Message,
        traits::ToField,
    },
};
use relay_request_lib::{
    payload::{MessageReference, RelayPayload, VANILLA_PAYLOAD_TYPE, WITNESSES_FLAG},
    request::RelayDeployment,
    withdrawal::RelayWithdrawal,
};

/// Describes the L1 call that finalizes a withdrawal on the vault.
fn finalization_payload(withdrawal: RelayWithdrawal, deployment: RelayDeployment) -> RelayPayload<160, 1, 0> {
    let message = L2ToL1Message { recipient: deployment.vault, content: withdrawal.id(deployment) };
    RelayPayload {
        payload_type: VANILLA_PAYLOAD_TYPE,
        target: deployment.vault,
        // finalizeWithdrawal(bytes32,bytes32,uint128,address,(uint256,uint256,uint256,bytes32[])[])
        selector: 0x809151b0,
        flags: WITNESSES_FLAG,
        fixed_args: withdrawal
            .app
            .to_field()
            .to_be_bytes::<32>()
            .concat(withdrawal.salt.to_be_bytes::<32>())
            .concat((withdrawal.amount as Field).to_be_bytes::<32>())
            .concat(withdrawal.recipient.to_field().to_be_bytes::<32>())
            // The offset of the list of witnesses, which the executor appends.
            .concat(160.to_be_bytes::<32>()),
        messages: [MessageReference::new(compute_l2_to_l1_message_hash(
            message.scope(deployment.ledger),
            deployment.rollup_version,
            deployment.l1_chain_id,
        ))],
        handler_data: [],
    }
}

/// Describes the L1 call that consumes the two messages of an exit.
///
/// ## Arguments
/// * `exit_tx` - The transaction that sent the messages, if it is not the one that makes the request.
fn exit_payload(
    app: AztecAddress,
    portal: EthAddress,
    contents: [Field; 2],
    exit_tx: Option<Field>,
    rollup_version: Field,
    l1_chain_id: Field,
) -> RelayPayload<96, 2, 0> {
    let messages = contents.map(|content| {
        let message = L2ToL1Message { recipient: portal, content }.scope(app);
        MessageReference {
            hash: compute_l2_to_l1_message_hash(message, rollup_version, l1_chain_id),
            index: Option::none(),
            tx_hash: exit_tx,
        }
    });
    RelayPayload {
        payload_type: VANILLA_PAYLOAD_TYPE,
        target: portal,
        // finalizeExit(bytes32[2],(uint256,uint256,uint256,bytes32[])[])
        selector: 0x893d0eab,
        flags: WITNESSES_FLAG,
        fixed_args: contents[0]
            .to_be_bytes::<32>()
            .concat(contents[1].to_be_bytes::<32>())
            // The offset of the list of witnesses, which the executor appends.
            .concat(96.to_be_bytes::<32>()),
        messages,
        handler_data: [],
    }
}

/// An app that pays for relay requests from its own balance in the ledger.
#[aztec]
pub contract RelayAppTest {
    use super::{exit_payload, finalization_payload};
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
        payload::{
            L1_RESOLVER_PAYLOAD_TYPE, MAX_PAYLOAD_BUCKET, MessageReference, RelayPayload, RESOLVED_ARGS_FLAG,
            VANILLA_PAYLOAD_TYPE, WITNESSES_FLAG,
        },
        request::RelayDeployment,
        terms::RelayTerms,
        withdrawal::RelayWithdrawal,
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

    /// Requests a call whose only argument comes from an L1 contract.
    #[external("private")]
    fn call_l1_with_resolver(
        ledger: AztecAddress,
        terms: RelayTerms,
        salt: Field,
        target: EthAddress,
        resolver: EthAddress,
    ) -> Field {
        let payload = RelayPayload {
            payload_type: L1_RESOLVER_PAYLOAD_TYPE,
            target,
            selector: 0x11223344,
            flags: RESOLVED_ARGS_FLAG,
            // Offset of the argument.
            fixed_args: 32.to_be_bytes::<32>(),
            messages: [],
            handler_data: resolver.to_be_bytes(),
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

    /// Sends the two messages of an exit, and requests the L1 call that consumes both.
    #[external("private")]
    fn exit_and_request_relay(
        ledger: AztecAddress,
        terms: RelayTerms,
        salt: Field,
        portal: EthAddress,
        contents: [Field; 2],
    ) -> Field {
        for content in contents {
            self.context.message_portal(portal, content);
        }
        let payload = exit_payload(
            self.address,
            portal,
            contents,
            Option::none(),
            self.context.version(),
            self.context.chain_id(),
        );
        request_relay(self.context, ledger, terms, salt, payload)
    }

    /// Requests again the L1 call of an exit, without sending its messages again.
    ///
    /// Anyone can call it, as any request that this app pays for. The payload is for messages of this contract, so the
    /// worst that a wrong `contents` or `exit_tx` can do is to make a request that nobody can execute.
    #[external("private")]
    fn request_relay_of_exit(
        ledger: AztecAddress,
        terms: RelayTerms,
        salt: Field,
        portal: EthAddress,
        contents: [Field; 2],
        exit_tx: Field,
    ) -> Field {
        let payload = exit_payload(
            self.address,
            portal,
            contents,
            Option::some(exit_tx),
            self.context.version(),
            self.context.chain_id(),
        );
        request_relay(self.context, ledger, terms, salt, payload)
    }

    /// Requests only a fast proof of the transaction.
    #[external("private")]
    fn request_fast_proof(ledger: AztecAddress, salt: Field, latency_tip: u128, latency_deadline: u64) -> Field {
        request_proof(self.context, ledger, salt, latency_tip, latency_deadline)
    }

    /// Withdraws part of the balance, and requests the L1 call that finalizes the withdrawal.
    #[external("private")]
    fn withdraw_and_request_relay(
        ledger: AztecAddress,
        vault: EthAddress,
        terms: RelayTerms,
        salt: Field,
        amount: u128,
        recipient: EthAddress,
    ) -> Field {
        let deployment = RelayDeployment {
            l1_chain_id: self.context.chain_id(),
            rollup_version: self.context.version(),
            ledger,
            vault,
        };
        self.enqueue(RelayLedger::at(ledger).withdraw(amount, recipient, salt));
        let payload = finalization_payload(
            RelayWithdrawal { app: self.address, salt, amount, recipient },
            deployment,
        );
        request_relay(self.context, ledger, terms, salt, payload)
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
