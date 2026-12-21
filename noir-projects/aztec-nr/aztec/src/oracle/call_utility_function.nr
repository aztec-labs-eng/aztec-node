use crate::{
    oracle::version::assert_oracle_version_at_least,
    protocol::{abis::function_selector::FunctionSelector, address::AztecAddress},
};

#[oracle(aztec_utl_callUtilityFunction)]
unconstrained fn call_utility_function_oracle<let M: u32, let N: u32>(
    _contract_address: AztecAddress,
    _function_selector: FunctionSelector,
    _args: [Field; M],
) -> [Field; N] {}

pub unconstrained fn call_utility_function<let M: u32, let N: u32>(
    contract_address: AztecAddress,
    function_selector: FunctionSelector,
    args: [Field; M],
) -> [Field; N] {
    call_utility_function_oracle(contract_address, function_selector, args)
}

/// Fails if PXE does not copy ephemeral arrays across utility function calls.
///
/// The arrays copied are those that utility functions take and return, between their caller's frame and their own.
pub unconstrained fn assert_copies_ephemeral_arrays() {
    // PXE copies them from oracle version 33.15 on.
    assert_oracle_version_at_least(33, 15);
}
