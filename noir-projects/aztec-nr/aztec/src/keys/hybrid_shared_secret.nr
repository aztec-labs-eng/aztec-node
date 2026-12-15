//! Hybrid shared secrets for post-quantum resistance.
//!
//! They combine elliptic curve Diffie-Hellman and ML-KEM shared secrets, such that they are resilient to failure of any
//! of the two. Elliptic curves are expected to be breakable by a quantum computer, unlike ML-KEM, but they are also
//! better understood and regarded classically. This combination is therefore a good mitigation against both current and
//! future threats, and essentially follows the same approach as X-Wing.

use crate::{
    keys::{
        ecdh_shared_secret::derive_ecdh_shared_secret,
        ephemeral::generate_positive_ephemeral_key_pair,
        post_quantum::{
            dummy_kem_ciphertext::dummy_kem_ciphertext,
            mlkem768::{KemCiphertext, KemSharedSecret, PostQuantumPublicKey},
        },
    },
    oracle::{mlkem_encapsulate::mlkem_encapsulate, random::random},
    protocol::{address::AztecAddress, hash::poseidon2_hash_with_separator, point::EmbeddedCurvePoint},
};

/// Domain separator for hybrid shared secrets.
pub(crate) global DOM_SEP__HYBRID_SHARED_SECRET: u32 = 2111733946;

/// A hybrid shared secret a sender created with a recipient.
///
/// The sender gives `eph_pk` and `kem_ciphertext` to the recipient, who derives the secret from them (see
/// [`get_hybrid_pre_messaging_secret`](crate::oracle::hybrid_pre_messaging_secret::get_hybrid_pre_messaging_secret)).
/// Nothing is revealed about the secret to anyone else.
pub(crate) struct HybridSharedSecret {
    /// The hybrid shared secret, which only the sender and the recipient know.
    pub(crate) secret: Field,
    /// The sender's ephemeral public key.
    pub(crate) eph_pk: EmbeddedCurvePoint,
    /// The ciphertext of the sender's encapsulation to the recipient's post-quantum public key.
    pub(crate) kem_ciphertext: KemCiphertext,
}

/// Creates a hybrid shared secret with `recipient`.
///
/// The secret combines an ECDH shared secret with `recipient`'s address and a [`KemSharedSecret`] encapsulated to
/// `recipient_post_quantum_public_key` (see
/// [`get_post_quantum_public_key`](crate::keys::post_quantum::registry::get_post_quantum_public_key)). Every call
/// yields a different secret.
///
/// A pre messaging secret can be derived from this secret for each contract via
/// [`crate::messages::delivery::messaging_secret_derivation::compute_hybrid_pre_messaging_secret`].
///
/// Returns `None` if `recipient` is not a valid address, or `recipient_post_quantum_public_key` is not a valid
/// ML-KEM-768 public key.
pub(crate) unconstrained fn create_hybrid_shared_secret(
    recipient: AztecAddress,
    recipient_post_quantum_public_key: PostQuantumPublicKey,
) -> Option<HybridSharedSecret> {
    recipient.to_address_point().and_then(|recipient_point| {
        mlkem_encapsulate(recipient_post_quantum_public_key).map(|encapsulation| {
            // By making the eph_pk positive, we can let the recipient reconstruct it from just the x-coordinate,
            // reducing how much data needs to be sent to them.
            let (eph_sk, eph_pk) = generate_positive_ephemeral_key_pair();
            let ecdh_shared_secret = derive_ecdh_shared_secret(eph_sk, recipient_point.inner);

            HybridSharedSecret {
                secret: compute_hybrid_shared_secret(
                    encapsulation.shared_secret,
                    ecdh_shared_secret,
                    eph_pk,
                    recipient_point.inner,
                ),
                eph_pk,
                kem_ciphertext: encapsulation.ciphertext,
            }
        })
    })
}

/// Creates a random hybrid shared secret, which no recipient can derive.
///
/// Nobody can tell its `eph_pk` and `kem_ciphertext` apart from those that [`create_hybrid_shared_secret`] returns.
/// Every call yields a different secret.
pub(crate) unconstrained fn random_hybrid_shared_secret() -> HybridSharedSecret {
    let (_, eph_pk) = generate_positive_ephemeral_key_pair();
    HybridSharedSecret { secret: random(), eph_pk, kem_ciphertext: dummy_kem_ciphertext() }
}

/// Combines a KEM shared secret with an ECDH shared secret.
///
/// `eph_pk` and `recipient_point` are the sender's ephemeral public key and the recipient's address point, the two
/// public keys of the ECDH exchange.
pub(crate) fn compute_hybrid_shared_secret(
    kem_shared_secret: KemSharedSecret,
    ecdh_shared_secret: EmbeddedCurvePoint,
    eph_pk: EmbeddedCurvePoint,
    recipient_point: EmbeddedCurvePoint,
) -> Field {
    // Like X-Wing, this hashes the public keys of the ECDH exchange along with its result, binding the secret to them.
    // The ECDH shared secret alone does not: any recipient point yields the same one for some ephemeral key.
    poseidon2_hash_with_separator(
        kem_shared_secret.fields.concat([
            ecdh_shared_secret.x,
            ecdh_shared_secret.y,
            eph_pk.x,
            eph_pk.y,
            recipient_point.x,
            recipient_point.y,
        ]),
        DOM_SEP__HYBRID_SHARED_SECRET,
    )
}

mod test {
    use crate::keys::post_quantum::mlkem768::{
        KemSharedSecret, POST_QUANTUM_PUBLIC_KEY_SIZE_IN_FIELDS, PostQuantumPublicKey,
    };
    use crate::messages::delivery::messaging_secret_derivation::compute_hybrid_pre_messaging_secret;
    use crate::oracle::hybrid_pre_messaging_secret::get_hybrid_pre_messaging_secret;
    use crate::protocol::{address::AztecAddress, point::EmbeddedCurvePoint};
    use crate::test::helpers::{test_environment::TestEnvironment, txe_oracles::derive_post_quantum_public_key};
    use crate::utils::point::get_sign_of_point;
    use super::{compute_hybrid_shared_secret, create_hybrid_shared_secret, random_hybrid_shared_secret};
    use std::ops::Neg;

    global KEM_SHARED_SECRET: KemSharedSecret = KemSharedSecret {
        fields: [
            0x0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f,
            0x20000000000000000000000000000000000000000000000000000000000000,
        ],
    };

    global ECDH_SHARED_SECRET: EmbeddedCurvePoint = EmbeddedCurvePoint {
        x: 0x2688431c705a5ff3e6c6f2573c9e3ba1c1026d2251d0dbbf2d810aa53fd1d186,
        y: 0x1e96887b117afca01c00468264f4f80b5bb16d94c1808a448595f115556e5c8e,
    };

    global EPH_PK: EmbeddedCurvePoint = EmbeddedCurvePoint {
        x: 0x2941b0928df1b9480273773b36397da3e495430a2a7a3857661bc7a446c94f4d,
        y: 0x13ae7e938c892308bef0f45ee7386daa2d3b447349a7d0a11b5aa4cfbe69072c,
    };

    global RECIPIENT_POINT: EmbeddedCurvePoint = EmbeddedCurvePoint {
        x: 0x0e602b9dd6a3e8d039a17f069add3f9c2a187a8f629a1de60a33a8067b9b2842,
        y: 0x14cc8e83df1b5cbb163bd2c94005cb0707fe570def5a165242b1c1419cb014cb,
    };

    // PXE derives the recipient's side in TypeScript, whose tests pin the same value for the same inputs.
    #[test]
    fn hybrid_shared_secret_matches_the_typescript_derivation() {
        assert_eq(
            compute_hybrid_shared_secret(
                KEM_SHARED_SECRET,
                ECDH_SHARED_SECRET,
                EPH_PK,
                RECIPIENT_POINT,
            ),
            0x1309e38992ff8d7ddefcc7ec81a923f6566b6862d360ed6f821a83a7849f3bc7,
        );
    }

    #[test]
    fn hybrid_shared_secret_depends_on_every_field_of_the_kem_shared_secret() {
        let hybrid_shared_secret = compute_hybrid_shared_secret(
            KEM_SHARED_SECRET,
            ECDH_SHARED_SECRET,
            EPH_PK,
            RECIPIENT_POINT,
        );

        for i in 0..KEM_SHARED_SECRET.fields.len() {
            let mut other_kem_shared_secret = KEM_SHARED_SECRET;
            other_kem_shared_secret.fields[i] += 1;

            assert(
                compute_hybrid_shared_secret(
                    other_kem_shared_secret,
                    ECDH_SHARED_SECRET,
                    EPH_PK,
                    RECIPIENT_POINT,
                )
                    != hybrid_shared_secret,
            );
        }
    }

    #[test]
    fn hybrid_shared_secret_depends_on_both_coordinates_of_the_ecdh_shared_secret() {
        let hybrid_shared_secret = compute_hybrid_shared_secret(
            KEM_SHARED_SECRET,
            ECDH_SHARED_SECRET,
            EPH_PK,
            RECIPIENT_POINT,
        );

        // The negated point has the same x-coordinate and a different y-coordinate.
        assert(
            compute_hybrid_shared_secret(
                KEM_SHARED_SECRET,
                ECDH_SHARED_SECRET.neg(),
                EPH_PK,
                RECIPIENT_POINT,
            )
                != hybrid_shared_secret,
        );

        let other_x = EmbeddedCurvePoint { x: ECDH_SHARED_SECRET.x + 1, y: ECDH_SHARED_SECRET.y };
        assert(
            compute_hybrid_shared_secret(KEM_SHARED_SECRET, other_x, EPH_PK, RECIPIENT_POINT) != hybrid_shared_secret,
        );
    }

    #[test]
    fn hybrid_shared_secret_depends_on_both_coordinates_of_the_ephemeral_public_key() {
        let hybrid_shared_secret = compute_hybrid_shared_secret(
            KEM_SHARED_SECRET,
            ECDH_SHARED_SECRET,
            EPH_PK,
            RECIPIENT_POINT,
        );

        // The negated point has the same x-coordinate and a different y-coordinate.
        assert(
            compute_hybrid_shared_secret(
                KEM_SHARED_SECRET,
                ECDH_SHARED_SECRET,
                EPH_PK.neg(),
                RECIPIENT_POINT,
            )
                != hybrid_shared_secret,
        );

        let other_x = EmbeddedCurvePoint { x: EPH_PK.x + 1, y: EPH_PK.y };
        assert(
            compute_hybrid_shared_secret(
                KEM_SHARED_SECRET,
                ECDH_SHARED_SECRET,
                other_x,
                RECIPIENT_POINT,
            )
                != hybrid_shared_secret,
        );
    }

    #[test]
    fn hybrid_shared_secret_depends_on_both_coordinates_of_the_recipient_point() {
        let hybrid_shared_secret = compute_hybrid_shared_secret(
            KEM_SHARED_SECRET,
            ECDH_SHARED_SECRET,
            EPH_PK,
            RECIPIENT_POINT,
        );

        // The negated point has the same x-coordinate and a different y-coordinate.
        assert(
            compute_hybrid_shared_secret(
                KEM_SHARED_SECRET,
                ECDH_SHARED_SECRET,
                EPH_PK,
                RECIPIENT_POINT.neg(),
            )
                != hybrid_shared_secret,
        );

        let other_x = EmbeddedCurvePoint { x: RECIPIENT_POINT.x + 1, y: RECIPIENT_POINT.y };
        assert(
            compute_hybrid_shared_secret(KEM_SHARED_SECRET, ECDH_SHARED_SECRET, EPH_PK, other_x)
                != hybrid_shared_secret,
        );
    }

    #[test]
    unconstrained fn recipient_derives_the_pre_messaging_secret_of_a_created_hybrid_shared_secret() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();
        let recipient_post_quantum_public_key = derive_post_quantum_public_key(recipient);

        env.utility_context(|context| {
            let contract_address = context.this_address();
            let created = create_hybrid_shared_secret(recipient, recipient_post_quantum_public_key).unwrap();

            assert_eq(
                get_hybrid_pre_messaging_secret(
                    recipient,
                    created.eph_pk,
                    created.kem_ciphertext,
                    contract_address,
                )
                    .unwrap(),
                compute_hybrid_pre_messaging_secret(created.secret, contract_address),
            );
        });
    }

    #[test]
    unconstrained fn creating_a_hybrid_shared_secret_twice_yields_different_secrets() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();
        let recipient_post_quantum_public_key = derive_post_quantum_public_key(recipient);

        env.utility_context(|_| {
            let created = create_hybrid_shared_secret(recipient, recipient_post_quantum_public_key).unwrap();
            let other_created = create_hybrid_shared_secret(recipient, recipient_post_quantum_public_key).unwrap();

            assert(other_created.secret != created.secret);
            assert(other_created.eph_pk != created.eph_pk);
            assert(other_created.kem_ciphertext != created.kem_ciphertext);
        });
    }

    #[test]
    unconstrained fn created_ephemeral_public_key_has_a_positive_y_coordinate() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();
        let recipient_post_quantum_public_key = derive_post_quantum_public_key(recipient);

        env.utility_context(|_| {
            // About half of all points are negative, so a few creations give high confidence that none is.
            for _ in 0..10 {
                assert(get_sign_of_point(
                    create_hybrid_shared_secret(recipient, recipient_post_quantum_public_key).unwrap().eph_pk,
                ));
            }
        });
    }

    #[test]
    unconstrained fn creating_a_hybrid_shared_secret_with_an_invalid_recipient_returns_none() {
        let mut env = TestEnvironment::new();
        let recipient_post_quantum_public_key = derive_post_quantum_public_key(env.create_light_account());

        // x = 3 is a non-residue for this curve, resulting in an invalid address
        let invalid_recipient = AztecAddress { inner: 3 };

        env.utility_context(|_| {
            assert(create_hybrid_shared_secret(invalid_recipient, recipient_post_quantum_public_key).is_none());
        });
    }

    #[test]
    unconstrained fn creating_a_hybrid_shared_secret_with_an_invalid_public_key_returns_none() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();

        // The first coefficients of this key are 4095, and ML-KEM-768 allows none above 3328.
        let mut fields = [0; POST_QUANTUM_PUBLIC_KEY_SIZE_IN_FIELDS];
        fields[0] = 0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff;
        let invalid_public_key = PostQuantumPublicKey { fields };

        env.utility_context(|_| { assert(create_hybrid_shared_secret(recipient, invalid_public_key).is_none()); });
    }

    #[test]
    unconstrained fn recipient_does_not_derive_the_pre_messaging_secret_of_a_random_hybrid_shared_secret() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();

        env.utility_context(|context| {
            let contract_address = context.this_address();
            let hybrid_shared_secret = random_hybrid_shared_secret();

            let derived = get_hybrid_pre_messaging_secret(
                recipient,
                hybrid_shared_secret.eph_pk,
                hybrid_shared_secret.kem_ciphertext,
                contract_address,
            )
                .unwrap();
            assert(derived != compute_hybrid_pre_messaging_secret(hybrid_shared_secret.secret, contract_address));
        });
    }

    #[test]
    unconstrained fn random_hybrid_shared_secrets_differ() {
        let env = TestEnvironment::new();

        env.utility_context(|_| {
            let hybrid_shared_secret = random_hybrid_shared_secret();
            let other = random_hybrid_shared_secret();

            assert(other.secret != hybrid_shared_secret.secret);
            assert(other.eph_pk != hybrid_shared_secret.eph_pk);
            assert(other.kem_ciphertext != hybrid_shared_secret.kem_ciphertext);
        });
    }

    #[test]
    unconstrained fn random_ephemeral_public_key_has_a_positive_y_coordinate() {
        let env = TestEnvironment::new();

        env.utility_context(|_| {
            // About half of all points are negative, so a few tries give high confidence that none is.
            for _ in 0..10 {
                assert(get_sign_of_point(random_hybrid_shared_secret().eph_pk));
            }
        });
    }
}
