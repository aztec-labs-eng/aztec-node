use crate::{
    context::PrivateCall,
    keys::post_quantum::mlkem768::{POST_QUANTUM_PUBLIC_KEY_SIZE_IN_FIELDS, PostQuantumPublicKey},
    protocol::{abis::function_selector::FunctionSelector, address::AztecAddress, traits::Serialize},
    standard_addresses::STANDARD_POST_QUANTUM_PUBLIC_KEY_REGISTRY_ADDRESS,
    test::helpers::test_environment::TestEnvironment,
};

/// Registers `public_key` as `account`'s post-quantum public key.
///
/// [`derive_post_quantum_public_key`](super::txe_oracles::derive_post_quantum_public_key) returns the key of a
/// `TestEnvironment` account, and [`make_invalid_post_quantum_public_key`] one that is not valid.
pub unconstrained fn register_post_quantum_public_key(
    env: TestEnvironment,
    account: AztecAddress,
    public_key: PostQuantumPublicKey,
) {
    let register = PrivateCall::<_, _, ()>::new(
        STANDARD_POST_QUANTUM_PUBLIC_KEY_REGISTRY_ADDRESS,
        comptime { FunctionSelector::from_signature("register(([Field;39]))") },
        "register",
        public_key.serialize(),
    );
    env.call_private(account, register);
}

/// A post-quantum public key that is not a valid ML-KEM-768 public key.
///
/// Its first coefficients are 4095, where ML-KEM-768 allows none above 3328.
pub unconstrained fn make_invalid_post_quantum_public_key() -> PostQuantumPublicKey {
    let mut fields = [0; POST_QUANTUM_PUBLIC_KEY_SIZE_IN_FIELDS];
    fields[0] = 0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff;
    PostQuantumPublicKey { fields }
}
