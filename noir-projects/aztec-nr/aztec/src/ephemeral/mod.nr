use crate::oracle::ephemeral_oracles;
use crate::protocol::traits::{Deserialize, Serialize};
use crate::protocol::utils::{reader::Reader, writer::Writer};
use crate::unconstrained_array::{ArrayOracles, UnconstrainedArray};

/// A dynamically sized array that exists only during a single contract call frame.
///
/// Ephemeral arrays are backed by in-memory storage on the PXE side rather than a persistent database. Each contract
/// call frame gets its own isolated slot space of ephemeral arrays. Child simulations cannot see the parent's
/// ephemeral arrays, and vice versa.
///
/// Each logical array operation (push, pop, get, etc.) is a single oracle call.
///
/// Slot zero cannot be used: every operation on an array at slot zero fails.
///
/// ## Use Cases
///
/// Ephemeral arrays are designed for passing data between PXE (TypeScript) and contracts (Noir) during simulation,
/// for example, note validation requests or event validation responses. This data type is appropriate for data that
/// is not supposed to be persisted.
///
/// For data that needs to persist across simulations, utility calls, etc, use [facts](crate::facts) instead.
///
/// For data that must be shared across all frames of the same contract (private and utility) within one top-level PXE
/// call (transaction simulation or utility call) but not persisted, use
/// [`TransientArray`](crate::transient::TransientArray).
///
/// ## Contract Utility Function Parameters and Return Values
///
/// A contract utility function can take and return ephemeral arrays: it receives a copy of each array its caller
/// passes, and the caller receives a copy of each array it returns. A TypeScript caller passes and receives plain
/// arrays instead.
///
/// An ephemeral array can appear anywhere in a utility function's signature, such as in a struct's field, a tuple or an
/// `Option`, but nested ephemeral arrays are not allowed.
///
/// Private and public external functions cannot take or return ephemeral arrays. In the signature a function's
/// selector is computed from, an `EphemeralArray<T>` is written as `[T]`: `foo(values: EphemeralArray<Field>)` signs
/// as `foo([Field])`.
pub type EphemeralArray<T> = UnconstrainedArray<T, EphemeralOracles>;

/// An [`EphemeralArray`] as a contract's artifact describes it.
///
/// The artifact describes an `EphemeralArray<T>` in a function's signature by its slot alone, without `T`, so the
/// `#[aztec]` macro also exports this type for each ephemeral array in a utility function's signature. `element` holds
/// no values: it only records `T`. Contracts never use this type. It is public only because the structs the macro
/// exports these types in are part of the contract's crate, and so must be able to name it.
pub struct EphemeralArrayAbi<T> {
    slot: Field,
    element: [T; 0],
}

pub struct EphemeralOracles {}

impl ArrayOracles for EphemeralOracles {
    unconstrained fn len_oracle(slot: Field) -> u32 {
        ephemeral_oracles::len_oracle(slot)
    }

    unconstrained fn push_oracle<let N: u32>(slot: Field, values: [Field; N]) -> u32 {
        ephemeral_oracles::push_oracle(slot, values)
    }

    unconstrained fn pop_oracle<let N: u32>(slot: Field) -> [Field; N] {
        ephemeral_oracles::pop_oracle(slot)
    }

    unconstrained fn get_oracle<let N: u32>(slot: Field, index: u32) -> [Field; N] {
        ephemeral_oracles::get_oracle(slot, index)
    }

    unconstrained fn set_oracle<let N: u32>(slot: Field, index: u32, values: [Field; N]) {
        ephemeral_oracles::set_oracle(slot, index, values)
    }

    unconstrained fn remove_oracle(slot: Field, index: u32) {
        ephemeral_oracles::remove_oracle(slot, index)
    }

    unconstrained fn clear_oracle(slot: Field) {
        ephemeral_oracles::clear_oracle(slot)
    }
}

/// Serializes an `EphemeralArray` as its slot, allowing oracle function signatures to use ephemeral array types
/// instead of opaque `Field` slots.
impl<T> Serialize for UnconstrainedArray<T, EphemeralOracles> {
    let N: u32 = 1;

    fn serialize(self) -> [Field; Self::N] {
        [self.slot]
    }

    fn stream_serialize<let K: u32>(self, writer: &mut Writer<K>) {
        writer.write(self.slot);
    }
}

/// Deserializes a single Field into an `EphemeralArray` handle, treating the field value as the slot identifier.
impl<T> Deserialize for UnconstrainedArray<T, EphemeralOracles> {
    let N: u32 = 1;

    fn deserialize(fields: [Field; Self::N]) -> Self {
        Self { slot: fields[0] }
    }

    fn stream_deserialize<let K: u32>(reader: &mut Reader<K>) -> Self {
        Self { slot: reader.read() }
    }
}

#[crate::unconstrained_array::test_suite::unconstrained_array_tests(quote { crate::ephemeral::EphemeralOracles })]
mod test {
    use crate::test::helpers::test_environment::TestEnvironment;
    use super::EphemeralArray;

    #[test(should_fail_with = "Ephemeral array slot 0 cannot be used")]
    unconstrained fn should_fail_empty_at_slot_zero() {
        let env = TestEnvironment::new();
        env.utility_context(|_| { let _: EphemeralArray<Field> = EphemeralArray::empty_at(0); });
    }

    #[test(should_fail_with = "Ephemeral array slot 0 cannot be used")]
    unconstrained fn should_fail_push_at_slot_zero() {
        let env = TestEnvironment::new();
        env.utility_context(|_| {
            let array: EphemeralArray<Field> = EphemeralArray::at(0);
            array.push(5);
        });
    }
}
