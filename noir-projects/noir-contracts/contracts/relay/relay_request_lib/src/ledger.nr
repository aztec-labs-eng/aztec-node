use crate::{payload::RelayPayload, terms::RelayTerms};
use aztec::{
    context::PrivateContext,
    protocol::{abis::function_selector::FunctionSelector, address::AztecAddress, traits::Serialize},
};
use std::assert_constant;

/// Requests an L1 call, paid from the balance of this contract in the ledger, and returns the request ID.
///
/// It calls the ledger function for the smallest bucket that holds the payload. The transaction reverts if the
/// balance does not cover the [`reservation`](RelayTerms::reservation).
///
/// The size of the payload must be known at compile time, so whether each message has a transaction hash cannot
/// depend on the inputs of the circuit. Use [`request_encoded_relay`] if it does.
///
/// ## Arguments
/// * `ledger` - The ledger to call. Take it from trusted configuration.
/// * `salt` - Tells apart the requests of this contract. The ledger rejects a repeated request. To request the call of
/// the same withdrawal again, use a fresh one and keep the salt of the withdrawal. "Requesting an exit again", in the
/// README of `@aztec-labs/relay-lib`, has the rules for that.
pub fn request_relay<let ArgsLen: u32, let MessageCount: u32, let HandlerDataLen: u32>(
    context: &mut PrivateContext,
    ledger: AztecAddress,
    terms: RelayTerms,
    salt: Field,
    payload: RelayPayload<ArgsLen, MessageCount, HandlerDataLen>,
) -> Field {
    let used = payload.used_fields();
    // All the branches but one disappear only if the compiler knows which one it is.
    assert_constant(used);
    let payload_hash = payload.hash();
    if used <= 4 {
        request_encoded_relay::<4>(context, ledger, terms, salt, payload_hash, payload.encode())
    } else if used <= 8 {
        request_encoded_relay::<8>(context, ledger, terms, salt, payload_hash, payload.encode())
    } else if used <= 16 {
        request_encoded_relay::<16>(context, ledger, terms, salt, payload_hash, payload.encode())
    } else if used <= 32 {
        request_encoded_relay::<32>(context, ledger, terms, salt, payload_hash, payload.encode())
    } else if used <= 64 {
        request_encoded_relay::<64>(context, ledger, terms, salt, payload_hash, payload.encode())
    } else if used <= 128 {
        request_encoded_relay::<128>(context, ledger, terms, salt, payload_hash, payload.encode())
    } else if used <= 256 {
        request_encoded_relay::<256>(context, ledger, terms, salt, payload_hash, payload.encode())
    } else if used <= 512 {
        request_encoded_relay::<512>(context, ledger, terms, salt, payload_hash, payload.encode())
    } else if used <= 1024 {
        request_encoded_relay::<1024>(context, ledger, terms, salt, payload_hash, payload.encode())
    } else if used <= 2048 {
        request_encoded_relay::<2048>(context, ledger, terms, salt, payload_hash, payload.encode())
    } else {
        panic(
            f"Payload needs {used} fields, which is more than the ledger takes",
        )
    }
}

/// Variant of [`request_relay`] for a payload that is already hashed and encoded.
///
/// ## Authorization
///
/// The ledger does not check that `payload_hash` commits to `payload_fields`, nor what they ask for. A digest
/// supplied by a user proves nothing about the call that it authorizes, so an app has to compute both from a payload
/// that it constrains, with [`RelayPayload::hash`] and [`RelayPayload::encode`].
pub fn request_encoded_relay<let Bucket: u32>(
    context: &mut PrivateContext,
    ledger: AztecAddress,
    terms: RelayTerms,
    salt: Field,
    payload_hash: Field,
    payload_fields: [Field; Bucket],
) -> Field {
    let args = terms.serialize().concat([salt, payload_hash]).concat(payload_fields);
    context.call_private_function(ledger, request_relay_selector::<Bucket>(), args).get_preimage()
}

/// Requests a fast proof of this transaction, paid from the balance of this contract in the ledger, and returns the
/// request ID.
///
/// ## Arguments
/// * `ledger` - The ledger to call. Take it from trusted configuration.
/// * `salt` - Tells apart the requests of this contract. The ledger rejects a repeated request.
/// * `latency_tip` - Paid to the first prover that covers the request in time. Must be positive, and at most 80 bits.
/// * `latency_deadline` - Last second at which a proof earns the tip, at most 24 hours after the anchor block.
pub fn request_proof(
    context: &mut PrivateContext,
    ledger: AztecAddress,
    salt: Field,
    latency_tip: u128,
    latency_deadline: u64,
) -> Field {
    let selector = comptime { FunctionSelector::from_signature("request_proof(Field,u128,u64)") };
    let args = [salt, latency_tip as Field, latency_deadline as Field];
    context.call_private_function(ledger, selector, args).get_preimage()
}

/// Returns the selector of the ledger function that takes payloads of `Bucket` fields.
pub fn request_relay_selector<let Bucket: u32>() -> FunctionSelector {
    if Bucket == 4 {
        comptime {
            FunctionSelector::from_signature(
                "request_relay_4_fields((u32,u32,u64,u64,u16,u128,u64,u128,u64),Field,Field,[Field;4])",
            )
        }
    } else if Bucket == 8 {
        comptime {
            FunctionSelector::from_signature(
                "request_relay_8_fields((u32,u32,u64,u64,u16,u128,u64,u128,u64),Field,Field,[Field;8])",
            )
        }
    } else if Bucket == 16 {
        comptime {
            FunctionSelector::from_signature(
                "request_relay_16_fields((u32,u32,u64,u64,u16,u128,u64,u128,u64),Field,Field,[Field;16])",
            )
        }
    } else if Bucket == 32 {
        comptime {
            FunctionSelector::from_signature(
                "request_relay_32_fields((u32,u32,u64,u64,u16,u128,u64,u128,u64),Field,Field,[Field;32])",
            )
        }
    } else if Bucket == 64 {
        comptime {
            FunctionSelector::from_signature(
                "request_relay_64_fields((u32,u32,u64,u64,u16,u128,u64,u128,u64),Field,Field,[Field;64])",
            )
        }
    } else if Bucket == 128 {
        comptime {
            FunctionSelector::from_signature(
                "request_relay_128_fields((u32,u32,u64,u64,u16,u128,u64,u128,u64),Field,Field,[Field;128])",
            )
        }
    } else if Bucket == 256 {
        comptime {
            FunctionSelector::from_signature(
                "request_relay_256_fields((u32,u32,u64,u64,u16,u128,u64,u128,u64),Field,Field,[Field;256])",
            )
        }
    } else if Bucket == 512 {
        comptime {
            FunctionSelector::from_signature(
                "request_relay_512_fields((u32,u32,u64,u64,u16,u128,u64,u128,u64),Field,Field,[Field;512])",
            )
        }
    } else if Bucket == 1024 {
        comptime {
            FunctionSelector::from_signature(
                "request_relay_1024_fields((u32,u32,u64,u64,u16,u128,u64,u128,u64),Field,Field,[Field;1024])",
            )
        }
    } else if Bucket == 2048 {
        comptime {
            FunctionSelector::from_signature(
                "request_relay_2048_fields((u32,u32,u64,u64,u16,u128,u64,u128,u64),Field,Field,[Field;2048])",
            )
        }
    } else {
        panic(f"The ledger does not take payloads of {Bucket} fields")
    }
}
