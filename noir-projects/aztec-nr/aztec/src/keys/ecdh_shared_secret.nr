use crate::{keys::ephemeral::generate_positive_ephemeral_key_pair, logging::aztecnr_warn_log_format};
use crate::oracle::shared_secret::get_shared_secret;
use crate::protocol::{
    address::aztec_address::AztecAddress,
    constants::DOM_SEP__APP_SILOED_ECDH_SHARED_SECRET,
    hash::poseidon2_hash_with_separator,
    point::EmbeddedCurvePoint,
    scalar::Scalar,
    traits::{FromField, ToField},
};
use crate::utils::point::{point_from_x_coord_and_sign, random_address_point};
use std::{embedded_curve_ops::multi_scalar_mul, ops::Neg};

/// An ECDH shared secret a sender created with a recipient, siloed to a contract.
///
/// The sender sends the x-coordinate of `eph_pk` to the recipient, and the recipient gets `secret` for it from
/// [`get_app_siloed_ecdh_shared_secret`].
pub struct AppSiloedEcdhSharedSecret {
    /// The ECDH shared secret siloed to the contract, which only the sender and the recipient know.
    pub secret: Field,
    /// The sender's ephemeral public key.
    pub eph_pk: EmbeddedCurvePoint,
}

/// Creates an ECDH shared secret with `recipient`, siloed to `contract_address`.
///
/// Every call to this function yields a different secret, whose ephemeral public key has a positive y-coordinate.
///
/// If `recipient` is not a valid address, a random secret is instead returned which `recipient` cannot derive.
pub fn create_app_siloed_ecdh_shared_secret(
    recipient: AztecAddress,
    contract_address: AztecAddress,
) -> AppSiloedEcdhSharedSecret {
    // By making the eph_pk positive, we can let the recipient reconstruct it from just the x-coordinate, reducing how
    // much data needs to be sent to them.
    let (eph_sk, eph_pk) = generate_positive_ephemeral_key_pair();

    let recipient_point = recipient.to_address_point().unwrap_or_else(|| {
        // Failing would let whoever picks the recipient make the transaction impossible to create, while a random
        // secret looks no different from others.
        aztecnr_warn_log_format!(
            "Using a random ECDH shared secret with {0}, as its address is invalid",
        )(
            [recipient.to_field()],
        );

        // Safety: the point is not constrained, so the sender is free to choose it, and with it the shared secret. This
        // has no security implications: no recipient can derive the secret either way, and the sender knows it anyway,
        // as they know the ephemeral secret key.
        unsafe {
            random_address_point()
        }
    });

    AppSiloedEcdhSharedSecret {
        secret: compute_app_siloed_shared_secret_from_point(
            derive_ecdh_shared_secret(eph_sk, recipient_point.inner),
            contract_address,
        ),
        eph_pk,
    }
}

/// Returns `recipient`'s app-siloed ECDH shared secret with the sender of the ephemeral public key whose x-coordinate
/// is `eph_pk_x`.
///
/// This is the recipient's counterpart of [`create_app_siloed_ecdh_shared_secret`], whose secret it returns.
/// `contract_address` must be the address of the calling contract, which the secret is siloed to.
///
/// Returns `None` if `eph_pk_x` is not the x-coordinate of a point, or if PXE does not hold `recipient`'s keys.
pub unconstrained fn get_app_siloed_ecdh_shared_secret(
    recipient: AztecAddress,
    eph_pk_x: Field,
    contract_address: AztecAddress,
) -> Option<Field> {
    // Ephemeral public keys are created with a positive y-coordinate, so their x-coordinate determines them.
    point_from_x_coord_and_sign(eph_pk_x, true).and_then(|eph_pk| {
        get_shared_secret(recipient, eph_pk, contract_address)
    })
}

/// Computes a standard ECDH shared secret: secret * public_key = shared_secret.
///
/// The input secret is known only to one party. The output shared secret can be derived given knowledge of
/// `public_key`'s key-pair and the public ephemeral secret, using this same function (with reversed inputs).
///
/// E.g.: Epk = esk * G // ephemeral key-pair
///       Pk = sk * G // recipient key-pair
///       Shared secret S = esk * Pk = sk * Epk
///
/// See also: https://en.wikipedia.org/wiki/Elliptic-curve_Diffie%E2%80%93Hellman
pub fn derive_ecdh_shared_secret(secret: Scalar, public_key: EmbeddedCurvePoint) -> EmbeddedCurvePoint {
    multi_scalar_mul([public_key], [secret])
}

/// Computes a shared secret point's app-siloed shared secret for a contract.
///
/// `h(DOM_SEP__APP_SILOED_ECDH_SHARED_SECRET, S.x, S.y, contract_address)`
pub fn compute_app_siloed_shared_secret_from_point(
    shared_secret: EmbeddedCurvePoint,
    contract_address: AztecAddress,
) -> Field {
    // The separator name is ECDH-specific, but this silos any shared secret point, not only ECDH ones.
    poseidon2_hash_with_separator(
        [shared_secret.x, shared_secret.y, contract_address.to_field()],
        DOM_SEP__APP_SILOED_ECDH_SHARED_SECRET,
    )
}

#[deprecated("use compute_app_siloed_shared_secret_from_point")]
pub fn compute_app_siloed_shared_secret(shared_secret: EmbeddedCurvePoint, contract_address: AztecAddress) -> Field {
    compute_app_siloed_shared_secret_from_point(shared_secret, contract_address)
}

#[test]
unconstrained fn test_consistency_with_typescript() {
    let secret = Scalar {
        lo: 0x00000000000000000000000000000000649e7ca01d9de27b21624098b897babd,
        hi: 0x0000000000000000000000000000000023b3127c127b1f29a7adff5cccf8fb06,
    };
    let point = EmbeddedCurvePoint {
        x: 0x2688431c705a5ff3e6c6f2573c9e3ba1c1026d2251d0dbbf2d810aa53fd1d186,
        y: 0x1e96887b117afca01c00468264f4f80b5bb16d94c1808a448595f115556e5c8e,
    };

    let shared_secret = derive_ecdh_shared_secret(secret, point);

    // This is just pasted from a test run. The original typescript code from which this could be generated seems to
    // have been deleted by someone, and soon the typescript code for encryption and decryption won't be needed, so
    // this will have to do.
    let hard_coded_shared_secret = EmbeddedCurvePoint {
        x: 0x15d55a5b3b2caa6a6207f313f05c5113deba5da9927d6421bcaa164822b911bc,
        y: 0x0974c3d0825031ae933243d653ebb1a0b08b90ee7f228f94c5c74739ea3c871e,
    };
    assert_eq(shared_secret, hard_coded_shared_secret);
}

#[test]
unconstrained fn test_shared_secret_computation_in_both_directions() {
    let secret_a = Scalar { lo: 0x1234, hi: 0x2345 };
    let secret_b = Scalar { lo: 0x3456, hi: 0x4567 };

    let pk_a = std::embedded_curve_ops::fixed_base_scalar_mul(secret_a);
    let pk_b = std::embedded_curve_ops::fixed_base_scalar_mul(secret_b);

    let shared_secret = derive_ecdh_shared_secret(secret_a, pk_b);
    let shared_secret_alt = derive_ecdh_shared_secret(secret_b, pk_a);

    assert_eq(shared_secret, shared_secret_alt);
}

#[test]
unconstrained fn test_shared_secret_computation_from_address_in_both_directions() {
    let secret_a = Scalar { lo: 0x1234, hi: 0x2345 };
    let secret_b = Scalar { lo: 0x3456, hi: 0x4567 };

    let mut pk_a = std::embedded_curve_ops::fixed_base_scalar_mul(secret_a);
    let mut pk_b = std::embedded_curve_ops::fixed_base_scalar_mul(secret_b);

    let address_b = AztecAddress::from_field(pk_b.x);

    // We were lazy in deriving the secret keys, and didn't check the resulting y-coordinates of the pk_a or pk_b to be
    // less than half the field modulus. If needed, we negate the pk's so that they yield valid address points. (We
    // could also have negated the secrets, but there's no negate method for EmbeddedCurvesScalar).
    pk_a = if (AztecAddress::from_field(pk_a.x).to_address_point().unwrap().inner == pk_a) {
        pk_a
    } else {
        pk_a.neg()
    };
    pk_b = if (address_b.to_address_point().unwrap().inner == pk_b) {
        pk_b
    } else {
        pk_b.neg()
    };

    let shared_secret = derive_ecdh_shared_secret(secret_a, address_b.to_address_point().unwrap().inner);
    let shared_secret_alt = derive_ecdh_shared_secret(secret_b, pk_a);

    assert_eq(shared_secret, shared_secret_alt);
}

#[test]
unconstrained fn test_app_siloed_shared_secret_differs_per_contract() {
    let secret_a = Scalar { lo: 0x1234, hi: 0x2345 };
    let pk_b = std::embedded_curve_ops::fixed_base_scalar_mul(Scalar { lo: 0x3456, hi: 0x4567 });

    let shared_secret = derive_ecdh_shared_secret(secret_a, pk_b);

    assert(
        compute_app_siloed_shared_secret_from_point(shared_secret, AztecAddress::from_field(0xAAAA))
            != compute_app_siloed_shared_secret_from_point(shared_secret, AztecAddress::from_field(0xBBBB)),
    );
}

mod test {
    use crate::protocol::address::AztecAddress;
    use crate::test::helpers::test_environment::TestEnvironment;
    use crate::utils::point::get_sign_of_point;
    use super::{create_app_siloed_ecdh_shared_secret, get_app_siloed_ecdh_shared_secret};

    #[test]
    unconstrained fn recipient_gets_a_created_app_siloed_ecdh_shared_secret() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();

        env.utility_context(|context| {
            let contract_address = context.this_address();
            let created = create_app_siloed_ecdh_shared_secret(recipient, contract_address);

            assert_eq(
                get_app_siloed_ecdh_shared_secret(recipient, created.eph_pk.x, contract_address),
                Option::some(created.secret),
            );
        });
    }

    #[test]
    unconstrained fn another_recipient_does_not_get_a_created_app_siloed_ecdh_shared_secret() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();
        let other_recipient = env.create_light_account();

        env.utility_context(|context| {
            let contract_address = context.this_address();
            let created = create_app_siloed_ecdh_shared_secret(recipient, contract_address);

            assert(
                get_app_siloed_ecdh_shared_secret(other_recipient, created.eph_pk.x, contract_address).unwrap()
                    != created.secret,
            );
        });
    }

    #[test]
    unconstrained fn no_app_siloed_ecdh_shared_secret_is_got_for_an_x_coordinate_off_the_curve() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();

        env.utility_context(|context| {
            // x = 3 is a non-residue for this curve
            assert(get_app_siloed_ecdh_shared_secret(recipient, 3, context.this_address()).is_none());
        });
    }

    #[test]
    unconstrained fn creating_an_app_siloed_ecdh_shared_secret_twice_yields_different_secrets() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();

        env.utility_context(|context| {
            let created = create_app_siloed_ecdh_shared_secret(recipient, context.this_address());
            let other_created = create_app_siloed_ecdh_shared_secret(recipient, context.this_address());

            assert(other_created.secret != created.secret);
            assert(other_created.eph_pk != created.eph_pk);
        });
    }

    #[test]
    unconstrained fn created_ephemeral_public_key_has_a_positive_y_coordinate() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();

        env.utility_context(|context| {
            // About half of all points are negative, so a few creations give high confidence that none is.
            for _ in 0..10 {
                assert(get_sign_of_point(
                    create_app_siloed_ecdh_shared_secret(recipient, context.this_address()).eph_pk,
                ));
            }
        });
    }

    #[test]
    unconstrained fn creating_an_app_siloed_ecdh_shared_secret_with_an_invalid_recipient_does_not_fail() {
        let env = TestEnvironment::new();
        // x = 3 is a non-residue for this curve, resulting in an invalid address
        let invalid_recipient = AztecAddress { inner: 3 };

        env.utility_context(|context| {
            let _ = create_app_siloed_ecdh_shared_secret(invalid_recipient, context.this_address());
        });
    }
}
