//! Test vectors of the request format, shared with the other implementations of it, and the tests that use them.
mod limits;
pub mod vectors;

use crate::{
    gas::{max_overhead_gas, size_bounds},
    payload::{MessageReference, RelayPayload, VANILLA_PAYLOAD_TYPE, WITNESSES_FLAG},
    request::{RelayDeployment, RelayRequest},
    terms::RelayTerms,
    withdrawal::RelayWithdrawal,
};
use aztec::protocol::{
    address::{AztecAddress, EthAddress},
    hash::compute_l2_to_l1_message_hash,
    messaging::l2_to_l1_message::L2ToL1Message,
    traits::ToField,
};

/// A request with its commitments.
pub struct RequestVector<let ArgsLen: u32, let MessageCount: u32, let HandlerDataLen: u32> {
    pub deployment: RelayDeployment,
    pub app: AztecAddress,
    pub salt: Field,
    pub terms: RelayTerms,
    /// None for a request that only rewards a fast proof.
    pub payload: Option<RelayPayload<ArgsLen, MessageCount, HandlerDataLen>>,
    pub domain: Field,
    pub a: Field,
    pub b: Field,
    pub reservation: u128,
    pub payload_hash: Field,
    pub request_id: Field,
    /// Hash of the message from the ledger to the vault.
    pub leaf: Field,
}

/// A request with the arguments of the public call that debits the app.
pub struct DebitVector<let ArgsLen: u32, let MessageCount: u32, let HandlerDataLen: u32, let Bucket: u32> {
    pub app: AztecAddress,
    pub salt: Field,
    pub terms: RelayTerms,
    /// None for a request that only rewards a fast proof.
    pub payload: Option<RelayPayload<ArgsLen, MessageCount, HandlerDataLen>>,
    /// App, reservation, salt, payload hash, and words A and B.
    pub prefix: [Field; 6],
    pub payload_fields: [Field; Bucket],
}

/// A message from the vault that credits an app. All of them have the same secret, in [`vectors::credits`].
pub struct CreditVector {
    pub app: AztecAddress,
    pub amount: u128,
    pub content: Field,
}

/// A withdrawal with its commitments.
pub struct WithdrawalVector {
    pub deployment: RelayDeployment,
    pub withdrawal: RelayWithdrawal,
    pub domain: Field,
    pub withdrawal_id: Field,
    /// Hash of the message from the ledger to the vault.
    pub leaf: Field,
}

unconstrained fn check_request<let ArgsLen: u32, let MessageCount: u32, let HandlerDataLen: u32>(
    vector: RequestVector<ArgsLen, MessageCount, HandlerDataLen>,
) {
    let payload_hash = vector.payload.map_or(0, |payload| payload.hash());
    let (a, b) = vector.terms.pack();
    let request = RelayRequest { app: vector.app, salt: vector.salt, payload_hash, a, b };
    let request_id = request.id(vector.deployment);

    assert_eq(payload_hash, vector.payload_hash);
    assert_eq((a, b), (vector.a, vector.b));
    assert_eq(RelayTerms::unpack(a, b), vector.terms);
    assert_eq(vector.terms.reservation(), vector.reservation);
    assert_eq(vector.deployment.domain(), vector.domain);
    assert_eq(request_id, vector.request_id);
    assert_eq(message_leaf(vector.deployment, request_id), vector.leaf);
}

/// Checks that a payload is the one of a request that another implementation built.
unconstrained fn check_built_request<let ArgsLen: u32, let MessageCount: u32, let HandlerDataLen: u32>(
    payload: RelayPayload<ArgsLen, MessageCount, HandlerDataLen>,
    vector: RequestVector<ArgsLen, MessageCount, HandlerDataLen>,
) {
    assert(payload == vector.payload.unwrap());
    check_request(vector);
}

unconstrained fn check_withdrawal(vector: WithdrawalVector) {
    let withdrawal_id = vector.withdrawal.id(vector.deployment);
    assert_eq(vector.deployment.withdrawal_domain(), vector.domain);
    assert_eq(withdrawal_id, vector.withdrawal_id);
    assert_eq(message_leaf(vector.deployment, withdrawal_id), vector.leaf);
}

/// Computes the hash of the message by which the ledger sends an ID to the vault.
unconstrained fn message_leaf(deployment: RelayDeployment, id: Field) -> Field {
    let message = L2ToL1Message { recipient: deployment.vault, content: id };
    compute_l2_to_l1_message_hash(
        message.scope(deployment.ledger),
        deployment.rollup_version,
        deployment.l1_chain_id,
    )
}

unconstrained fn check_debit<let ArgsLen: u32, let MessageCount: u32, let HandlerDataLen: u32, let Bucket: u32>(
    vector: DebitVector<ArgsLen, MessageCount, HandlerDataLen, Bucket>,
) {
    let (a, b) = vector.terms.pack();
    let payload_hash = vector.payload.map_or(0, |payload| payload.hash());
    let reservation = vector.terms.reservation() as Field;
    assert_eq([vector.app.to_field(), reservation, vector.salt, payload_hash, a, b], vector.prefix);
    if vector.payload.is_some() {
        assert_eq(vector.payload.unwrap().encode::<Bucket>(), vector.payload_fields);
    }
}

/// Checks the encoding of the synthetic payload of a case in `bucketBoundaries`, given the hash of its fields.
unconstrained fn check_boundary<let ArgsLen: u32, let MessageCount: u32, let Bucket: u32>(
    tx_hash_count: u32,
    used_fields: u32,
    encoding_hash: Field,
) {
    let mut fixed_args = [0; ArgsLen];
    for i in 0..ArgsLen {
        fixed_args[i] = ((i % 255) + 1) as u8;
    }
    let mut messages = [MessageReference::new(0); MessageCount];
    for i in 0..MessageCount {
        messages[i].hash = i as Field + 1;
        if i < tx_hash_count {
            messages[i].tx_hash = Option::some(100 + i as Field);
        }
    }
    let payload = RelayPayload {
        payload_type: VANILLA_PAYLOAD_TYPE,
        target: EthAddress::from_field(8),
        selector: 0x11223344,
        flags: if MessageCount == 0 { 0 } else { WITNESSES_FLAG },
        fixed_args,
        messages,
        handler_data: [],
    };
    assert_eq(payload.used_fields(), used_fields);
    assert_eq(crate::request::sha256_words(payload.encode::<Bucket>()), encoding_hash);
}

/// Checks the longest target arguments and executor calldata, and the overhead that results from them.
unconstrained fn check_quote(params: (u32, u32, u8, u32), expected_sizes: (u32, u32), expected_gas: u32) {
    let (max_args_len, fixed_args_len, flags, message_count) = params;
    assert_eq(size_bounds(max_args_len, fixed_args_len, flags, message_count), expected_sizes);
    assert_eq(max_overhead_gas(max_args_len, fixed_args_len, flags, message_count), expected_gas);
}
