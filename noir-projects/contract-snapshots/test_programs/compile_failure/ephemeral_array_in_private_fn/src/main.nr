/// A #[external("private")] function must not take ephemeral arrays.
use aztec::macros::aztec;

#[aztec]
contract EphemeralArrayInPrivateFn {
    use aztec::{ephemeral::EphemeralArray, macros::functions::external};

    #[external("private")]
    fn foo(_values: EphemeralArray<Field>) {}
}
