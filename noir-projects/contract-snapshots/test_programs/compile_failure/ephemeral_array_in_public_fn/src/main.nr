/// A #[external("public")] function must not return ephemeral arrays.
use aztec::macros::aztec;

#[aztec]
contract EphemeralArrayInPublicFn {
    use aztec::{ephemeral::EphemeralArray, macros::functions::external};

    #[external("public")]
    fn foo() -> EphemeralArray<Field> {
        std::mem::zeroed()
    }
}
