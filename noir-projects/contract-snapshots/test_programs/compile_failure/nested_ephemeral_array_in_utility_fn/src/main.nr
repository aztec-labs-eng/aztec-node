/// The elements of an ephemeral array in a #[external("utility")] function's signature must not hold ephemeral arrays.
use aztec::macros::aztec;

#[aztec]
contract NestedEphemeralArrayInUtilityFn {
    use aztec::{ephemeral::EphemeralArray, macros::functions::external};

    #[external("utility")]
    unconstrained fn foo() -> EphemeralArray<EphemeralArray<Field>> {
        EphemeralArray::empty()
    }
}
