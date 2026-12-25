//! Gas costs of the initial L1 executor, which depend on its bytecode.
//!
//! PROVISIONAL: these are estimates, and not measurements. They have to be replaced with measurements of the deployed
//! bytecode before anyone pays for a request with them. The TypeScript and Solidity libraries have the same values, and
//! document how to choose them.

/// Work outside of the sections that the executor meters, such as writing the receipt and emitting the event.
pub(crate) global UNMEASURED_GAS: u32 = 120_000;
/// Metered work that does not depend on the request, such as reading the price and accessing the target.
pub(crate) global METERED_BASE_GAS: u32 = 60_000;
/// Exposing the request to the target.
pub(crate) global EXPOSE_CONTEXT_GAS: u32 = 2_000;
/// Validating and expanding a witness, besides what each of its words costs.
pub(crate) global PER_MESSAGE_GAS: u32 = 2_000;
/// Validating, copying and hashing a word of the executor's calldata.
pub(crate) global PER_CALLDATA_WORD_GAS: u32 = 30;
/// Assembling a word of the target's arguments.
pub(crate) global PER_TARGET_ARGS_WORD_GAS: u32 = 10;
/// Verifying the request's own message, with a path of the maximum length and besides what each of its words costs.
pub(crate) global REQUEST_PROOF_GAS: u32 = 30_000;
/// Peak memory in words, besides a copy of the executor's calldata and one of the target's arguments.
pub(crate) global BASE_MEMORY_WORDS: u32 = 64;
