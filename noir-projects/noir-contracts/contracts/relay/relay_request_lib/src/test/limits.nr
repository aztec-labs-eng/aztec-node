use crate::{
    gas::max_overhead_gas,
    payload::{
        EXPOSE_CONTEXT_FLAG, MAX_RELAY_MESSAGES, MessageReference, RelayPayload, REQUIRE_PROVEN_FLAG,
        RESOLVED_ARGS_FLAG, VANILLA_PAYLOAD_TYPE, WITNESSES_FLAG,
    },
    terms::RelayTerms,
};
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

#[test(should_fail_with = "Invalid bucket size")]
fn encode_rejects_a_bucket_below_the_smallest() {
    let _ = payload::<0, 0>([]).encode::<2>();
}

#[test(should_fail_with = "Invalid bucket size")]
fn encode_rejects_a_bucket_that_is_not_a_power_of_two() {
    let _ = payload::<62, 0>([]).encode::<5>();
}

#[test(should_fail_with = "Invalid bucket size")]
fn encode_rejects_a_bucket_above_the_largest() {
    let _ = payload::<63500, 0>([]).encode::<4096>();
}

#[test(should_fail_with = "call to assert_max_bit_size")]
fn hash_rejects_a_message_count_over_8_bits() {
    let _ = payload::<0, 256>([MessageReference::new(1); 256]).hash();
}

/// Takes inputs that are unknown at compile time, so that it runs the constrained code. The stream takes 5 fields, so
/// the messages fill the bucket if one of them has a transaction hash.
#[test]
fn encode_places_messages_by_whether_the_others_have_a_transaction_hash(
    hashes: [u64; 2],
    tx_hash: Field,
    first_has_tx_hash: bool,
    second_has_tx_hash: bool,
) {
    let first_has_tx_hash = first_has_tx_hash & !second_has_tx_hash;
    let first = hashes[0] as Field + 1;
    let second = hashes[1] as Field + 1;
    let mut messages = [MessageReference::new(first), MessageReference::new(second)];
    if first_has_tx_hash {
        messages[0].tx_hash = Option::some(tx_hash);
    }
    if second_has_tx_hash {
        messages[1].tx_hash = Option::some(tx_hash);
    }

    let fields = payload::<121, 2>(messages).encode::<8>();

    let with_tx_hash = 16 * TWO_POW_248;
    if first_has_tx_hash {
        assert_eq([fields[5], fields[6], fields[7]], [first + with_tx_hash, tx_hash, second]);
    } else if second_has_tx_hash {
        assert_eq([fields[5], fields[6], fields[7]], [first, second + with_tx_hash, tx_hash]);
    } else {
        assert_eq([fields[5], fields[6], fields[7]], [first, second, 0]);
    }
}

#[test]
fn unpack_reverts_pack(
    words: [u32; 2],
    prices: [u64; 2],
    execution_authority_id: u16,
    tips: [u64; 2],
    deadlines: [u32; 2],
) {
    let terms = RelayTerms {
        max_total_gas_limit: words[0],
        max_args_len: words[1],
        max_aztec_per_gas: prices[0],
        max_priority_aztec_per_gas: prices[1],
        execution_authority_id,
        // Reach the highest bits, which the types of the inputs do not.
        relay_tip: tips[0] as u128 << 16,
        deadline: deadlines[0] as u64 << 8,
        latency_tip: tips[1] as u128 << 16,
        latency_deadline: deadlines[1] as u64 << 8,
    };
    let (a, b) = terms.pack();
    assert_eq(RelayTerms::unpack(a, b), terms);
}

unconstrained fn max_overhead_gas_unconstrained(
    max_args_len: u32,
    fixed_args_len: u32,
    flags: u8,
    message_count: u32,
) -> u32 {
    max_overhead_gas(max_args_len, fixed_args_len, flags, message_count)
}

/// Takes inputs that are unknown at compile time, so that it runs the constrained code. The fixtures run the other one.
#[test]
fn max_overhead_gas_is_the_same_in_a_circuit(
    fixed_args_len: u16,
    spare_len: u16,
    is_tight: bool,
    message_count: u8,
    takes_resolved_args: bool,
    exposes_context: bool,
    requires_proof: bool,
) {
    let message_count = message_count as u32 % (MAX_RELAY_MESSAGES + 1);
    let fixed_args_len = fixed_args_len as u32 % 5_000;
    // The longest paths of eight messages take 5,888 bytes more than the shortest ones.
    let spare_len = spare_len as u32 % (if is_tight { 6_000 } else { 50_000 });
    let max_args_len = fixed_args_len + 128 + message_count * (192 + 5 * 32) + spare_len;
    let mut flags = if message_count > 0 { WITNESSES_FLAG } else { 0 };
    if takes_resolved_args {
        flags += RESOLVED_ARGS_FLAG;
    }
    if exposes_context {
        flags += EXPOSE_CONTEXT_FLAG;
    }
    if requires_proof {
        flags += REQUIRE_PROVEN_FLAG;
    }

    let gas = max_overhead_gas(max_args_len, fixed_args_len, flags, message_count);

    // Safety: this is a test
    let expected = unsafe { max_overhead_gas_unconstrained(max_args_len, fixed_args_len, flags, message_count) };
    assert_eq(gas, expected);
}
