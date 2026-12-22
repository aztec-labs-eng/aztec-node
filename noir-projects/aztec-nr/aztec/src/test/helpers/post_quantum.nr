use crate::{
    context::PrivateCall,
    keys::post_quantum::{mlkem768::KemPublicKey, p521::P521PublicKey, PostQuantumPublicKey},
    protocol::{abis::function_selector::FunctionSelector, address::AztecAddress, traits::{Packable, Serialize}},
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
        comptime { FunctionSelector::from_signature("register((([Field;39]),([Field;3])))") },
        "register",
        public_key.serialize(),
    );
    env.call_private(account, register);
}

/// A post-quantum public key neither of whose parts is a valid key.
pub unconstrained fn make_invalid_post_quantum_public_key() -> PostQuantumPublicKey {
    PostQuantumPublicKey {
        kem_public_key: make_invalid_kem_public_key(),
        p521_public_key: make_invalid_p521_public_key(),
    }
}

/// A KEM public key that is not a valid ML-KEM-768 public key.
///
/// Its first coefficients are 4095, where ML-KEM-768 allows none above 3328.
pub(crate) unconstrained fn make_invalid_kem_public_key() -> KemPublicKey {
    let mut fields = [0; <KemPublicKey as Packable>::N];
    fields[0] = 0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff;
    KemPublicKey { fields }
}

/// A P-521 public key that is not the encoding of a point on the curve.
///
/// It is a well-formed compressed key, with x-coordinate 3, which is not that of any point on the curve.
pub unconstrained fn make_invalid_p521_public_key() -> P521PublicKey {
    P521PublicKey {
        fields: [
            0x02000000000000000000000000000000000000000000000000000000000000,
            0x00000000000000000000000000000000000000000000000000000000000000,
            0x00000000030000000000000000000000000000000000000000000000000000,
        ],
    }
}
