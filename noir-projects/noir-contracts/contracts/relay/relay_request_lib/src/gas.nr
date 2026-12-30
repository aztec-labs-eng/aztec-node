pub(crate) mod coefficients;

use crate::{
    payload::{EXPOSE_CONTEXT_FLAG, MAX_RELAY_MESSAGES, REQUIRE_PROVEN_FLAG, RESOLVED_ARGS_FLAG, WITNESSES_FLAG},
    terms::MAX_TARGET_ARGS_LEN,
};
use coefficients::{
    BASE_MEMORY_WORDS, EXPOSE_CONTEXT_GAS, METERED_BASE_GAS, PER_CALLDATA_WORD_GAS, PER_MESSAGE_GAS,
    PER_TARGET_ARGS_WORD_GAS, REQUEST_PROOF_GAS, UNMEASURED_GAS,
};
use std::cmp::{max, min};

/// Cost of an L1 transaction before its calldata and execution.
global BASE_TX_GAS: u32 = 21_000;
/// Cost of a byte of calldata, whether it is zero or not.
global CALLDATA_BYTE_GAS: u32 = 16;
/// Cost of a byte of calldata in a transaction whose execution is so cheap that it pays the calldata floor.
global CALLDATA_BYTE_FLOOR_GAS: u32 = 64;

/// Calldata of a call to the executor whose four byte strings are empty.
global EXECUTE_BASE_LEN: u32 = 580;

/// Length in bytes of a packed witness without its path.
global WITNESS_HEADER_LEN: u32 = 14;
/// Bounds of the paths that the executor accepts.
global MIN_WITNESS_PATH_LEN: u32 = 5;
global MAX_WITNESS_PATH_LEN: u32 = 28;

/// Returns the most gas that the initial L1 executor can spend around the target call.
///
/// To give the target some amount of gas, set the `max_total_gas_limit` of the
/// [`RelayTerms`](crate::terms::RelayTerms) to that amount plus this one. Nothing that the relayer adds to the request
/// changes what the target gets.
///
/// `max_args_len` also comes from the terms. The other parameters are the length of the fixed arguments, the flags and
/// the number of messages of the [`RelayPayload`](crate::payload::RelayPayload). It fails if no arguments that the
/// relayer can add fit in `max_args_len`.
///
/// It does not check that a transaction can carry the gas. Relayers send none with a gas limit above 2^24, so if the
/// target needs close to that, nobody executes the request and its funds are locked until the deadline. The function
/// `computeMaxTotalGasLimit` of the TypeScript library rejects such requests.
///
/// ## Cost
///
/// None if all the parameters are known at compile time. Set `max_args_len` to a constant for it.
pub fn max_overhead_gas(max_args_len: u32, fixed_args_len: u32, flags: u8, message_count: u32) -> u32 {
    let (max_target_args_len, max_calldata_len) = size_bounds(max_args_len, fixed_args_len, flags, message_count);
    let calldata_words = words(max_calldata_len);
    let target_args_words = words(max_target_args_len);
    let memory_words = BASE_MEMORY_WORDS + calldata_words + target_args_words;

    let mut execution_gas = UNMEASURED_GAS
        + METERED_BASE_GAS
        + PER_MESSAGE_GAS * message_count
        + PER_CALLDATA_WORD_GAS * calldata_words
        + PER_TARGET_ARGS_WORD_GAS * target_args_words
        + 3 * memory_words
        + memory_words * memory_words / 512;
    if has_flag(flags, EXPOSE_CONTEXT_FLAG) {
        execution_gas += EXPOSE_CONTEXT_GAS;
    }
    if has_flag(flags, REQUIRE_PROVEN_FLAG) {
        execution_gas += REQUEST_PROOF_GAS;
    }

    BASE_TX_GAS
        + max(
            CALLDATA_BYTE_GAS * max_calldata_len + execution_gas,
            CALLDATA_BYTE_FLOOR_GAS * max_calldata_len,
        )
}

/// Returns the lengths in bytes of the longest target arguments, without the selector, and of the longest executor
/// calldata.
pub(crate) fn size_bounds(max_args_len: u32, fixed_args_len: u32, flags: u8, message_count: u32) -> (u32, u32) {
    assert(message_count <= MAX_RELAY_MESSAGES, "Too many messages");
    assert(
        flags <= (WITNESSES_FLAG | RESOLVED_ARGS_FLAG | EXPOSE_CONTEXT_FLAG | REQUIRE_PROVEN_FLAG),
        "Unsupported flags",
    );
    let takes_witnesses = has_flag(flags, WITNESSES_FLAG);
    let takes_resolved_args = has_flag(flags, RESOLVED_ARGS_FLAG);
    assert(takes_witnesses == (message_count > 0), "The witnesses flag does not match the number of messages");
    assert(max_args_len <= MAX_TARGET_ARGS_LEN, "The arguments limit is too high");

    // With the shortest paths and no resolved bytes, the target gets these siblings and the words that encode them.
    let min_siblings = MIN_WITNESS_PATH_LEN * message_count;
    let mut appended_words = min_siblings;
    if takes_witnesses {
        appended_words += 1 + 6 * message_count;
    }
    if takes_resolved_args {
        appended_words += if takes_witnesses { 3 } else { 1 };
    }
    // Checked first since the sum could overflow.
    assert(fixed_args_len <= max_args_len, "The arguments do not fit in their limit");
    let min_target_args_len = fixed_args_len + 32 * appended_words;
    assert(min_target_args_len <= max_args_len, "The arguments do not fit in their limit");

    // The siblings above the shortest paths and the resolved arguments share the words that are left.
    let free_words = (max_args_len - min_target_args_len) / 32;
    let extra_words = if takes_resolved_args {
        free_words
    } else {
        min(
            free_words,
            (MAX_WITNESS_PATH_LEN - MIN_WITNESS_PATH_LEN) * message_count,
        )
    };

    let request_witness_words = if has_flag(flags, REQUIRE_PROVEN_FLAG) {
        words(WITNESS_HEADER_LEN + 32 * MAX_WITNESS_PATH_LEN)
    } else {
        0
    };
    let calldata_words = words(fixed_args_len)
        + words(WITNESS_HEADER_LEN * message_count)
        + min_siblings
        + extra_words
        + request_witness_words;
    (min_target_args_len + 32 * extra_words, EXECUTE_BASE_LEN + 32 * calldata_words)
}

/// Returns how many 32-byte words hold a number of bytes.
fn words(len: u32) -> u32 {
    (len + 31) / 32
}

fn has_flag(flags: u8, flag: u8) -> bool {
    (flags & flag) != 0
}
