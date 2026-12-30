use crate::protocol::{address::AztecAddress, traits::{Deserialize, Serialize}};

/// Stores arbitrary information in a per-contract non-volatile database.
///
/// The information can later be retrieved with [`get_capsule`]. If data was already stored at this slot, it is
/// overwritten.
///
/// Deprecated: see [`get_capsule`] for what to use instead of storing capsules.
#[deprecated("use EphemeralArray for data within a transaction, or facts, which handle reorgs, for persisted data")]
pub unconstrained fn store<T>(contract_address: AztecAddress, slot: Field, value: T, scope: AztecAddress)
where
    T: Serialize,
{
    let serialized = value.serialize();
    set_capsule_oracle(contract_address, slot, serialized, scope);
}

/// Returns the data of a capsule attached to the transaction.
///
/// Apps attach capsules to a transaction with Aztec.js, by passing them as `capsules` to the `with` method of a
/// contract interaction, in order to provide a contract with data that does not fit in its arguments, such as a storage
/// proof.
///
/// A capsule is found by the contract address, storage slot and scope it was created with. If it was created without a
/// scope, `scope` must be the zero address. Returns `Option::none()` if there is no such capsule.
///
/// The data is whatever the app provided, so private functions must constrain it.
///
/// ## Stored Capsules
///
/// If no such capsule is attached to the transaction, this function returns the data the contract itself stored at the
/// slot, if any. Storing capsules is discouraged, and the functions that do it are deprecated: use an
/// [`EphemeralArray`](crate::ephemeral::EphemeralArray) or a [`TransientArray`](crate::transient::TransientArray) for
/// data that only lives during the transaction, and [facts](crate::facts), which handle reorgs, for data that must be
/// persisted.
pub unconstrained fn get_capsule<T>(contract_address: AztecAddress, slot: Field, scope: AztecAddress) -> Option<T>
where
    T: Deserialize,
{
    let serialized_option = get_capsule_oracle(contract_address, slot, <T as Deserialize>::N, scope);
    serialized_option.map(|arr| Deserialize::deserialize(arr))
}

#[deprecated("use get_capsule")]
pub unconstrained fn load<T>(contract_address: AztecAddress, slot: Field, scope: AztecAddress) -> Option<T>
where
    T: Deserialize,
{
    get_capsule(contract_address, slot, scope)
}

/// Deletes data in the per-contract non-volatile database. Does nothing if no data was present.
///
/// Deprecated: see [`get_capsule`] for what to use instead of storing capsules.
#[deprecated("use EphemeralArray for data within a transaction, or facts, which handle reorgs, for persisted data")]
pub unconstrained fn delete(contract_address: AztecAddress, slot: Field, scope: AztecAddress) {
    delete_capsule_oracle(contract_address, slot, scope);
}

/// Copies a number of contiguous entries in the per-contract non-volatile database.
///
/// This allows for efficient data structures by avoiding repeated calls to [`get_capsule`] and [`store`]. Supports
/// overlapping source and destination regions (which will result in the overlapped source values being overwritten).
/// All copied slots must exist in the database (i.e. have been stored and not deleted).
///
/// Deprecated: see [`get_capsule`] for what to use instead of storing capsules.
#[deprecated("use EphemeralArray for data within a transaction, or facts, which handle reorgs, for persisted data")]
pub unconstrained fn copy(
    contract_address: AztecAddress,
    src_slot: Field,
    dst_slot: Field,
    num_entries: u32,
    scope: AztecAddress,
) {
    copy_capsule_oracle(contract_address, src_slot, dst_slot, num_entries, scope);
}

#[oracle(aztec_utl_setCapsule)]
pub(crate) unconstrained fn set_capsule_oracle<let N: u32>(
    contract_address: AztecAddress,
    slot: Field,
    values: [Field; N],
    scope: AztecAddress,
) {}

/// We need to pass in `array_len` (the value of N) as a parameter to tell the oracle how many fields the response must
/// have.
///
/// Note that the oracle returns an Option<[Field; N]> because we cannot return an Option<T> directly. That would
/// require for the oracle resolver to know the shape of T (e.g. if T were a struct of 3 u32 values then the expected
/// response shape would be 3 single items, whereas it were a struct containing `u32, [Field;10], u32` then the
/// expected shape would be single, array, single.). Instead, we return the serialization and deserialize in Noir.
#[oracle(aztec_utl_getCapsule)]
unconstrained fn get_capsule_oracle<let N: u32>(
    contract_address: AztecAddress,
    slot: Field,
    array_len: u32,
    scope: AztecAddress,
) -> Option<[Field; N]> {}

#[oracle(aztec_utl_deleteCapsule)]
pub(crate) unconstrained fn delete_capsule_oracle(contract_address: AztecAddress, slot: Field, scope: AztecAddress) {}

#[oracle(aztec_utl_copyCapsule)]
pub(crate) unconstrained fn copy_capsule_oracle(
    contract_address: AztecAddress,
    src_slot: Field,
    dst_slot: Field,
    num_entries: u32,
    scope: AztecAddress,
) {}

mod test {
    // These tests are sort of redundant since we already test the oracle implementation directly in TypeScript, but
    // they are cheap regardless and help ensure both that the TXE implementation works accordingly and that the Noir
    // oracles are hooked up correctly.

    use crate::{
        oracle::capsules::{copy_capsule_oracle, delete_capsule_oracle, get_capsule, set_capsule_oracle},
        test::{helpers::test_environment::TestEnvironment, mocks::MockStruct},
    };
    use crate::protocol::{address::AztecAddress, traits::{FromField, Serialize, ToField}};

    global SLOT: Field = 1;

    unconstrained fn setup() -> (TestEnvironment, AztecAddress) {
        let mut env = TestEnvironment::new();
        let scope = env.create_light_account();
        (env, scope)
    }

    #[test]
    unconstrained fn stores_and_loads() {
        let (env, scope) = setup();
        env.private_context(|context| {
            let contract_address = context.this_address();

            let value = MockStruct::new(5, 6);
            set_capsule_oracle(contract_address, SLOT, value.serialize(), scope);

            assert_eq(get_capsule(contract_address, SLOT, scope).unwrap(), value);
        });
    }

    #[test]
    unconstrained fn store_overwrites() {
        let (env, scope) = setup();
        env.private_context(|context| {
            let contract_address = context.this_address();

            let value = MockStruct::new(5, 6);
            set_capsule_oracle(contract_address, SLOT, value.serialize(), scope);

            let new_value = MockStruct::new(7, 8);
            set_capsule_oracle(contract_address, SLOT, new_value.serialize(), scope);

            assert_eq(get_capsule(contract_address, SLOT, scope).unwrap(), new_value);
        });
    }

    #[test]
    unconstrained fn loads_empty_slot() {
        let (env, scope) = setup();
        env.private_context(|context| {
            let contract_address = context.this_address();

            let loaded_value: Option<MockStruct> = get_capsule(contract_address, SLOT, scope);
            assert_eq(loaded_value, Option::none());
        });
    }

    #[test]
    unconstrained fn deletes_stored_value() {
        let (env, scope) = setup();
        env.private_context(|context| {
            let contract_address = context.this_address();

            let value = MockStruct::new(5, 6);
            set_capsule_oracle(contract_address, SLOT, value.serialize(), scope);
            delete_capsule_oracle(contract_address, SLOT, scope);

            let loaded_value: Option<MockStruct> = get_capsule(contract_address, SLOT, scope);
            assert_eq(loaded_value, Option::none());
        });
    }

    #[test]
    unconstrained fn deletes_empty_slot() {
        let (env, scope) = setup();
        env.private_context(|context| {
            let contract_address = context.this_address();

            delete_capsule_oracle(contract_address, SLOT, scope);
            let loaded_value: Option<MockStruct> = get_capsule(contract_address, SLOT, scope);
            assert_eq(loaded_value, Option::none());
        });
    }

    #[test]
    unconstrained fn copies_non_overlapping_values() {
        let (env, scope) = setup();
        env.private_context(|context| {
            let contract_address = context.this_address();

            let src = 5;

            let values = [MockStruct::new(5, 6), MockStruct::new(7, 8), MockStruct::new(9, 10)];
            set_capsule_oracle(contract_address, src, values[0].serialize(), scope);
            set_capsule_oracle(contract_address, src + 1, values[1].serialize(), scope);
            set_capsule_oracle(contract_address, src + 2, values[2].serialize(), scope);

            let dst = 10;
            copy_capsule_oracle(contract_address, src, dst, 3, scope);

            assert_eq(get_capsule(contract_address, dst, scope).unwrap(), values[0]);
            assert_eq(get_capsule(contract_address, dst + 1, scope).unwrap(), values[1]);
            assert_eq(get_capsule(contract_address, dst + 2, scope).unwrap(), values[2]);
        });
    }

    #[test]
    unconstrained fn copies_overlapping_values_with_src_ahead() {
        let (env, scope) = setup();
        env.private_context(|context| {
            let contract_address = context.this_address();

            let src = 1;

            let values = [MockStruct::new(5, 6), MockStruct::new(7, 8), MockStruct::new(9, 10)];
            set_capsule_oracle(contract_address, src, values[0].serialize(), scope);
            set_capsule_oracle(contract_address, src + 1, values[1].serialize(), scope);
            set_capsule_oracle(contract_address, src + 2, values[2].serialize(), scope);

            let dst = 2;
            copy_capsule_oracle(contract_address, src, dst, 3, scope);

            assert_eq(get_capsule(contract_address, dst, scope).unwrap(), values[0]);
            assert_eq(get_capsule(contract_address, dst + 1, scope).unwrap(), values[1]);
            assert_eq(get_capsule(contract_address, dst + 2, scope).unwrap(), values[2]);

            // src[1] and src[2] should have been overwritten since they are also dst[0] and dst[1]
            assert_eq(get_capsule(contract_address, src, scope).unwrap(), values[0]); // src[0] (unchanged)
            assert_eq(get_capsule(contract_address, src + 1, scope).unwrap(), values[0]); // dst[0]
            assert_eq(get_capsule(contract_address, src + 2, scope).unwrap(), values[1]); // dst[1]
        });
    }

    #[test]
    unconstrained fn copies_overlapping_values_with_dst_ahead() {
        let (env, scope) = setup();
        env.private_context(|context| {
            let contract_address = context.this_address();

            let src = 2;

            let values = [MockStruct::new(5, 6), MockStruct::new(7, 8), MockStruct::new(9, 10)];
            set_capsule_oracle(contract_address, src, values[0].serialize(), scope);
            set_capsule_oracle(contract_address, src + 1, values[1].serialize(), scope);
            set_capsule_oracle(contract_address, src + 2, values[2].serialize(), scope);

            let dst = 1;
            copy_capsule_oracle(contract_address, src, dst, 3, scope);

            assert_eq(get_capsule(contract_address, dst, scope).unwrap(), values[0]);
            assert_eq(get_capsule(contract_address, dst + 1, scope).unwrap(), values[1]);
            assert_eq(get_capsule(contract_address, dst + 2, scope).unwrap(), values[2]);

            // src[0] and src[1] should have been overwritten since they are also dst[1] and dst[2]
            assert_eq(get_capsule(contract_address, src, scope).unwrap(), values[1]); // dst[1]
            assert_eq(get_capsule(contract_address, src + 1, scope).unwrap(), values[2]); // dst[2]
            assert_eq(get_capsule(contract_address, src + 2, scope).unwrap(), values[2]); // src[2] (unchanged)
        });
    }

    #[test(should_fail_with = "copy empty slot")]
    unconstrained fn cannot_copy_empty_values() {
        let (env, scope) = setup();
        env.private_context(|context| {
            let contract_address = context.this_address();

            copy_capsule_oracle(contract_address, SLOT, SLOT, 1, scope);
        });
    }

    #[test(should_fail_with = "not allowed to act as")]
    unconstrained fn cannot_store_other_contract() {
        let (env, scope) = setup();
        env.private_context(|context| {
            let contract_address = context.this_address();
            let other_contract_address = AztecAddress::from_field(contract_address.to_field() + 1);

            let value = MockStruct::new(5, 6);
            set_capsule_oracle(other_contract_address, SLOT, value.serialize(), scope);
        });
    }

    #[test(should_fail_with = "not allowed to act as")]
    unconstrained fn cannot_load_other_contract() {
        let (env, scope) = setup();
        env.private_context(|context| {
            let contract_address = context.this_address();
            let other_contract_address = AztecAddress::from_field(contract_address.to_field() + 1);

            let _: Option<MockStruct> = get_capsule(other_contract_address, SLOT, scope);
        });
    }

    #[test(should_fail_with = "not allowed to act as")]
    unconstrained fn cannot_delete_other_contract() {
        let (env, scope) = setup();
        env.private_context(|context| {
            let contract_address = context.this_address();
            let other_contract_address = AztecAddress::from_field(contract_address.to_field() + 1);

            delete_capsule_oracle(other_contract_address, SLOT, scope);
        });
    }

    #[test(should_fail_with = "not allowed to act as")]
    unconstrained fn cannot_copy_other_contract() {
        let (env, scope) = setup();
        env.private_context(|context| {
            let contract_address = context.this_address();
            let other_contract_address = AztecAddress::from_field(contract_address.to_field() + 1);

            copy_capsule_oracle(other_contract_address, SLOT, SLOT, 0, scope);
        });
    }
}
