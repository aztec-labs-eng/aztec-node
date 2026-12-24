use crate::{payload::{MAX_RELAY_MESSAGES, MessageReference, RelayPayload, VANILLA_PAYLOAD_TYPE}, terms::RelayTerms};
use aztec::protocol::address::EthAddress;

global TWO_POW_248: Field = 0x100000000000000000000000000000000000000000000000000000000000000;

fn terms() -> RelayTerms {
    RelayTerms::proof_only(1, 1)
}

fn payload<let ArgsLen: u32, let MessageCount: u32>(
    messages: [MessageReference; MessageCount],
) -> RelayPayload<ArgsLen, MessageCount, 0> {
    RelayPayload {
        payload_type: VANILLA_PAYLOAD_TYPE,
        target: EthAddress::from_field(8),
        selector: 0x11223344,
        flags: 0,
        fixed_args: [0; ArgsLen],
        messages,
        handler_data: [],
    }
}

fn encode_message(message: MessageReference) {
    let _ = payload::<0, 1>([message]).encode::<4>();
}

#[test(should_fail_with = "call to assert_max_bit_size")]
fn pack_rejects_a_relay_tip_over_80_bits() {
    let mut terms = terms();
    terms.relay_tip = 1 << 80;
    let _ = terms.pack();
}

#[test(should_fail_with = "call to assert_max_bit_size")]
fn pack_rejects_a_latency_tip_over_80_bits() {
    let mut terms = terms();
    terms.latency_tip = 1 << 80;
    let _ = terms.pack();
}

#[test(should_fail_with = "call to assert_max_bit_size")]
fn pack_rejects_a_deadline_over_40_bits() {
    let mut terms = terms();
    terms.deadline = 1 << 40;
    let _ = terms.pack();
}

#[test(should_fail_with = "call to assert_max_bit_size")]
fn pack_rejects_a_latency_deadline_over_40_bits() {
    let mut terms = terms();
    terms.latency_deadline = 1 << 40;
    let _ = terms.pack();
}

#[test(should_fail_with = "Unused bits are set in the relay terms")]
fn unpack_rejects_unused_bits_of_a() {
    // Word A uses 208 bits.
    let _ = RelayTerms::unpack(0x10000000000000000000000000000000000000000000000000000, 0);
}

#[test(should_fail_with = "Unused bits are set in the relay terms")]
fn unpack_rejects_unused_bits_of_b() {
    // Word B uses 240 bits.
    let _ = RelayTerms::unpack(
        0,
        0x1000000000000000000000000000000000000000000000000000000000000,
    );
}

#[test(should_fail_with = "Payload type cannot be zero")]
fn encode_rejects_a_zero_payload_type() {
    let mut payload = payload::<0, 0>([]);
    payload.payload_type = 0;
    let _ = payload.encode::<4>();
}

#[test(should_fail_with = "Payload does not fit in the bucket")]
fn encode_rejects_a_bucket_that_is_too_small() {
    let _ = payload::<200, 0>([]).encode::<4>();
}

#[test(should_fail_with = "Payload fits in a smaller bucket")]
fn encode_rejects_a_bucket_that_is_too_large() {
    let _ = payload::<0, 0>([]).encode::<8>();
}

#[test(should_fail_with = "Too many messages")]
fn encode_rejects_nine_messages() {
    let _ = payload::<0, MAX_RELAY_MESSAGES + 1>([MessageReference::new(1); MAX_RELAY_MESSAGES + 1]).encode::<16>();
}

#[test(should_fail_with = "A message reference cannot have a zero hash")]
fn encode_rejects_a_zero_message_hash() {
    encode_message(MessageReference::new(0));
}

#[test(should_fail_with = "call to assert_max_bit_size")]
fn encode_rejects_a_message_hash_over_248_bits() {
    encode_message(MessageReference::new(TWO_POW_248));
}

#[test(should_fail_with = "Invalid message index")]
fn encode_rejects_a_message_index_over_seven() {
    let mut message = MessageReference::new(1);
    message.index = Option::some(MAX_RELAY_MESSAGES);
    encode_message(message);
}

#[test(should_fail_with = "call to assert_max_bit_size")]
fn hash_rejects_a_target_that_is_not_an_ethereum_address() {
    let mut payload = payload::<0, 0>([]);
    payload.target = EthAddress::from_field(0x10000000000000000000000000000000000000000);
    let _ = payload.hash();
}
