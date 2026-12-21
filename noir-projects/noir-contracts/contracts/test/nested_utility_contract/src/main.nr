// Demonstrates nested utility calls by implementing pow_utility(x, n) = x^n recursively,
// and calling it from a private function via pow_private.
//
// A custom sync_state hook additionally makes a cross-contract utility call to the sync target (when one is set), so
// tests can cover authorization of utility calls made during contract sync.

use aztec::{
    ephemeral::EphemeralArray,
    facts::{
        custom_type_id, deserialize_payload, FactScope, get_fact_collection, record_non_retractable_fact,
        serialize_payload,
    },
    macros::{aztec, AztecConfig},
    messages::{
        discovery::{ComputeNoteHash, ComputeNoteNullifier, CustomMessageHandler, do_sync_state},
        processing::offchain::OffchainInboxSync,
    },
    oracle::call_utility_function::call_utility_function,
    protocol::address::AztecAddress,
};

mod pow_note;
mod test;

/// Type of the collection with the instance that the custom sync calls.
///
/// Each account has a single collection of this type.
///
/// ## Facts
///
/// - `SYNC_TARGET_SET`: a test set the target.
///
/// ## States
///
/// - **Set**: the collection has a single `SYNC_TARGET_SET` fact.
///
/// ## Termination
///
/// The collection is never deleted, as the target of a test does not change.
///
/// ## Scope
///
/// The collection is in the scope of the account whose sync calls the target.
global SYNC_TARGET_TYPE_ID: Field = custom_type_id("SYNC_TARGET");

/// Collection ID of the single collection of type `SYNC_TARGET_TYPE_ID`.
global SYNC_TARGET_COLLECTION_ID: Field = 0;

/// A test set the target. Its payload is the target's address, and it is not retractable, since it does not come from
/// the chain.
global SYNC_TARGET_SET: Field = custom_type_id("SYNC_TARGET_SET");

/// Type of the collection with the results of the custom sync's calls.
///
/// Each account has a single collection of this type.
///
/// ## Facts
///
/// - `SYNC_CALL_RETURNED`: a call returned.
///
/// ## States
///
/// - **Returned**: the collection has a single `SYNC_CALL_RETURNED` fact, as all calls return the same value.
///
/// ## Termination
///
/// The collection is never deleted, as tests read it.
///
/// ## Scope
///
/// The collection is in the scope of the account whose sync made the calls.
global SYNC_CALL_RESULTS_TYPE_ID: Field = custom_type_id("SYNC_CALL_RESULTS");

/// Collection ID of the single collection of type `SYNC_CALL_RESULTS_TYPE_ID`.
global SYNC_CALL_RESULTS_COLLECTION_ID: Field = 0;

/// A call returned. Its payload is the returned value, and it is not retractable, since it does not come from the
/// chain.
global SYNC_CALL_RETURNED: Field = custom_type_id("SYNC_CALL_RETURNED");

unconstrained fn doubled(values: EphemeralArray<Field>) -> EphemeralArray<Field> {
    values.map(|value| value * 2)
}

#[aztec(AztecConfig::new().custom_sync_state(sync_with_cross_contract_utility_call))]
pub contract NestedUtility {
    use crate::{doubled, pow_note::PowNote};
    use aztec::{
        ephemeral::EphemeralArray,
        messages::delivery::MessageDelivery,
        protocol::{address::AztecAddress, traits::{Deserialize, Serialize}},
        state_vars::{Owned, PrivateMutable},
    };
    use aztec::macros::{functions::{external, view}, storage::storage};

    #[storage]
    struct Storage<Context> {
        pow_args: Owned<PrivateMutable<PowNote, Context>, Context>,
    }

    #[derive(Deserialize, Eq, Serialize)]
    pub struct Point {
        pub x: Field,
        pub y: u32,
    }

    #[derive(Deserialize, Serialize)]
    pub struct Page {
        pub items: EphemeralArray<Field>,
        pub total: u32,
        pub points: EphemeralArray<Point>,
    }

    #[derive(Deserialize, Serialize)]
    pub struct Matrix<let Rows: u32, let Columns: u32> {
        pub cells: [[Field; Columns]; Rows],
    }

    #[external("utility")]
    unconstrained fn pow_utility(x: Field, n: u32) -> Field {
        if n == 0 {
            1
        } else {
            x * self.call_self.pow_utility(x, n - 1)
        }
    }

    #[external("utility")]
    unconstrained fn delegate_pow_utility(target: AztecAddress, x: Field, n: u32) -> Field {
        self.call(NestedUtility::at(target).pow_utility(x, n))
    }

    /// Stores the base and exponent for pow in a private note.
    #[external("private")]
    fn set_pow_args(x: Field, n: Field) {
        let owner = self.msg_sender();
        self.storage.pow_args.at(owner).initialize_or_replace(|_| PowNote { x, n }).deliver(
            MessageDelivery::onchain_unconstrained(),
        );
    }

    /// Reads x and n from storage and computes x^n.
    #[external("utility")]
    unconstrained fn pow_from_storage(owner: AztecAddress) -> Field {
        let note = self.storage.pow_args.at(owner).view_note();
        self.call_self.pow_utility(note.x, note.n as u32)
    }

    /// Cross-contract version: calls pow_from_storage on the target contract.
    #[external("utility")]
    unconstrained fn delegate_pow_from_storage(target: AztecAddress, owner: AztecAddress) -> Field {
        self.call(NestedUtility::at(target).pow_from_storage(owner))
    }

    /// Returns this utility's `msg_sender`
    #[external("utility")]
    unconstrained fn get_msg_sender() -> Option<AztecAddress> {
        self.context.maybe_msg_sender()
    }

    /// Cross-contract version: calls get_msg_sender on the target, whose msg_sender is therefore this contract.
    #[external("utility")]
    unconstrained fn delegate_get_msg_sender(target: AztecAddress) -> Option<AztecAddress> {
        self.call(NestedUtility::at(target).get_msg_sender())
    }

    /// Returns the values from 0 up to `count - 1`.
    #[external("utility")]
    unconstrained fn range(count: u32) -> EphemeralArray<Field> {
        let values = EphemeralArray::empty();
        for i in 0..count {
            values.push(i as Field);
        }
        values
    }

    /// Cross-contract version: calls range on the target.
    #[external("utility")]
    unconstrained fn delegate_range(target: AztecAddress, count: u32) -> EphemeralArray<Field> {
        self.call(NestedUtility::at(target).range(count))
    }

    /// Pushes 100 to `values`, then returns their sum.
    #[external("utility")]
    unconstrained fn push_100_and_sum(values: EphemeralArray<Field>) -> Field {
        values.push(100);
        let mut sum = 0;
        for i in 0..values.len() {
            sum += values.get(i);
        }
        sum
    }

    /// Cross-contract version: calls push_100_and_sum on the target, then returns its result along with the number
    /// of `values` this function sees afterwards.
    #[external("utility")]
    unconstrained fn delegate_push_100_and_sum(target: AztecAddress, values: EphemeralArray<Field>) -> (Field, u32) {
        let sum = self.call(NestedUtility::at(target).push_100_and_sum(values));
        (sum, values.len())
    }

    /// Returns `values`, or none if they are empty.
    #[external("utility")]
    unconstrained fn non_empty(values: EphemeralArray<Field>) -> Option<EphemeralArray<Field>> {
        if values.len() == 0 {
            Option::none()
        } else {
            Option::some(values)
        }
    }

    /// Cross-contract version: calls non_empty on the target.
    #[external("utility")]
    unconstrained fn delegate_non_empty(
        target: AztecAddress,
        values: EphemeralArray<Field>,
    ) -> Option<EphemeralArray<Field>> {
        self.call(NestedUtility::at(target).non_empty(values))
    }

    /// Returns `values` with each element of its array doubled, and its number doubled.
    #[external("utility")]
    unconstrained fn double_in_tuple(values: (EphemeralArray<Field>, u32)) -> (EphemeralArray<Field>, u32) {
        (doubled(values.0), values.1 * 2)
    }

    /// Cross-contract version: calls double_in_tuple on the target.
    #[external("utility")]
    unconstrained fn delegate_double_in_tuple(
        target: AztecAddress,
        values: (EphemeralArray<Field>, u32),
    ) -> (EphemeralArray<Field>, u32) {
        self.call(NestedUtility::at(target).double_in_tuple(values))
    }

    /// Returns `arrays` with each element of each doubled.
    #[external("utility")]
    unconstrained fn double_in_fixed_array(arrays: [EphemeralArray<Field>; 2]) -> [EphemeralArray<Field>; 2] {
        arrays.map(|values| doubled(values))
    }

    /// Cross-contract version: calls double_in_fixed_array on the target.
    #[external("utility")]
    unconstrained fn delegate_double_in_fixed_array(
        target: AztecAddress,
        arrays: [EphemeralArray<Field>; 2],
    ) -> [EphemeralArray<Field>; 2] {
        self.call(NestedUtility::at(target).double_in_fixed_array(arrays))
    }

    /// Returns `arrays` with each element of each doubled.
    #[external("utility")]
    unconstrained fn double_in_bounded_vec(
        arrays: BoundedVec<EphemeralArray<Field>, 3>,
    ) -> BoundedVec<EphemeralArray<Field>, 3> {
        arrays.map(|values| doubled(values))
    }

    /// Cross-contract version: calls double_in_bounded_vec on the target.
    #[external("utility")]
    unconstrained fn delegate_double_in_bounded_vec(
        target: AztecAddress,
        arrays: BoundedVec<EphemeralArray<Field>, 3>,
    ) -> BoundedVec<EphemeralArray<Field>, 3> {
        self.call(NestedUtility::at(target).double_in_bounded_vec(arrays))
    }

    /// Returns `page` with its items, its total and both coordinates of each of its points doubled.
    #[external("utility")]
    unconstrained fn double_page(page: Page) -> Page {
        Page {
            items: doubled(page.items),
            total: page.total * 2,
            points: page.points.map(|point: Point| Point { x: point.x * 2, y: point.y * 2 }),
        }
    }

    /// Cross-contract version: calls double_page on the target.
    #[external("utility")]
    unconstrained fn delegate_double_page(target: AztecAddress, page: Page) -> Page {
        self.call(NestedUtility::at(target).double_page(page))
    }

    /// Returns `points` with both coordinates of each doubled.
    #[external("utility")]
    unconstrained fn double_points(points: EphemeralArray<Point>) -> EphemeralArray<Point> {
        points.map(|point: Point| Point { x: point.x * 2, y: point.y * 2 })
    }

    /// Cross-contract version: calls double_points on the target.
    #[external("utility")]
    unconstrained fn delegate_double_points(
        target: AztecAddress,
        points: EphemeralArray<Point>,
    ) -> EphemeralArray<Point> {
        self.call(NestedUtility::at(target).double_points(points))
    }

    /// Returns `pairs` with both members of each doubled.
    #[external("utility")]
    unconstrained fn double_pairs(pairs: EphemeralArray<(Field, u32)>) -> EphemeralArray<(Field, u32)> {
        pairs.map(|pair: (Field, u32)| (pair.0 * 2, pair.1 * 2))
    }

    /// Cross-contract version: calls double_pairs on the target.
    #[external("utility")]
    unconstrained fn delegate_double_pairs(
        target: AztecAddress,
        pairs: EphemeralArray<(Field, u32)>,
    ) -> EphemeralArray<(Field, u32)> {
        self.call(NestedUtility::at(target).double_pairs(pairs))
    }

    /// Returns `rows` with each value of each doubled.
    #[external("utility")]
    unconstrained fn double_rows(rows: EphemeralArray<[Field; 2]>) -> EphemeralArray<[Field; 2]> {
        rows.map(|row: [Field; 2]| row.map(|value| value * 2))
    }

    /// Cross-contract version: calls double_rows on the target.
    #[external("utility")]
    unconstrained fn delegate_double_rows(
        target: AztecAddress,
        rows: EphemeralArray<[Field; 2]>,
    ) -> EphemeralArray<[Field; 2]> {
        self.call(NestedUtility::at(target).double_rows(rows))
    }

    /// Returns the sum of the cells of `matrix`.
    ///
    /// This function exists to check that `#[external("utility")]` accepts a parameter whose generics are numbers. The
    /// macro looks for ephemeral arrays in every parameter and return type, and an ephemeral array is a struct with
    /// two generics that are both types, so the search must not read every struct's generics as types.
    #[external("utility")]
    unconstrained fn matrix_sum(matrix: Matrix<2, 3>) -> Field {
        let mut sum = 0;
        for row in matrix.cells {
            for cell in row {
                sum += cell;
            }
        }
        sum
    }

    /// Returns the number of values range returns for `count`.
    #[external("private")]
    fn range_len_private(count: u32) -> u32 {
        // Safety: this is a test contract; the unconstrained result is returned directly
        // and never used as input to a constrained assertion
        unsafe {
            self.utility.call_self.range(count).len()
        }
    }

    #[external("private")]
    fn pow_private(x: Field, n: u32) -> Field {
        // Safety: this is a test contract; the unconstrained result is returned directly
        // and never used as input to a constrained assertion
        unsafe {
            self.utility.call_self.pow_utility(x, n)
        }
    }

    #[external("private")]
    fn delegate_pow_private(target: AztecAddress, x: Field, n: u32) -> Field {
        // Safety: this is a test contract; the unconstrained result is returned directly
        // and never used as input to a constrained assertion
        unsafe {
            self.utility.call(NestedUtility::at(target).pow_utility(x, n))
        }
    }

    #[view]
    #[external("private")]
    fn delegate_pow_view(target: AztecAddress, x: Field, n: u32) -> Field {
        // Safety: this is a test contract; the unconstrained result is returned directly
        // and never used as input to a constrained assertion
        unsafe {
            self.utility.call(NestedUtility::at(target).pow_utility(x, n))
        }
    }
}

/// Makes the custom sync of `contract_address` for `scope` call `target`.
unconstrained fn set_sync_target(contract_address: AztecAddress, scope: AztecAddress, target: AztecAddress) {
    record_non_retractable_fact(
        contract_address,
        FactScope::account(scope),
        SYNC_TARGET_TYPE_ID,
        SYNC_TARGET_COLLECTION_ID,
        SYNC_TARGET_SET,
        serialize_payload(target),
    );
}

/// Returns the result of the custom sync's call for `scope`.
///
/// Returns `None` if the custom sync made no call.
unconstrained fn get_sync_call_result(contract_address: AztecAddress, scope: AztecAddress) -> Option<Field> {
    get_fact_collection(
        contract_address,
        FactScope::account(scope),
        SYNC_CALL_RESULTS_TYPE_ID,
        SYNC_CALL_RESULTS_COLLECTION_ID,
    )
        .map(|collection| deserialize_payload(collection.facts.get(0).payload))
}

/// Calls `pow_utility` on the sync target (when one is set) and records the result, then forwards to [`do_sync_state`]
/// so that normal note discovery still happens.
unconstrained fn sync_with_cross_contract_utility_call(
    contract_address: AztecAddress,
    compute_note_hash: ComputeNoteHash,
    compute_note_nullifier: ComputeNoteNullifier,
    process_custom_message: Option<CustomMessageHandler>,
    offchain_inbox_sync: Option<OffchainInboxSync>,
    scope: AztecAddress,
) {
    let maybe_target: Option<AztecAddress> = get_fact_collection(
        contract_address,
        FactScope::account(scope),
        SYNC_TARGET_TYPE_ID,
        SYNC_TARGET_COLLECTION_ID,
    )
        .map(|collection| deserialize_payload(collection.facts.get(0).payload));
    if maybe_target.is_some() {
        let call = NestedUtility::at(maybe_target.unwrap()).pow_utility(2, 3);
        let return_values: [Field; 1] = call_utility_function(call.target_contract, call.selector, call.args);
        record_non_retractable_fact(
            contract_address,
            FactScope::account(scope),
            SYNC_CALL_RESULTS_TYPE_ID,
            SYNC_CALL_RESULTS_COLLECTION_ID,
            SYNC_CALL_RETURNED,
            serialize_payload(return_values[0]),
        );
    }
    do_sync_state(
        contract_address,
        compute_note_hash,
        compute_note_nullifier,
        process_custom_message,
        offchain_inbox_sync,
        scope,
    );
}
