//! Hybrid shared secrets for post-quantum resistance.
//!
//! They combine elliptic curve Diffie-Hellman and ML-KEM shared secrets, such that they are resilient to failure of any
//! of the two. Elliptic curves are expected to be breakable by a quantum computer, unlike ML-KEM, but they are also
//! better understood and regarded classically. This combination is therefore a good mitigation against both current and
//! future threats, and essentially follows the same approach as X-Wing.

use crate::{
    keys::{
        ecdh_shared_secret::{compute_app_siloed_shared_secret_from_point, derive_ecdh_shared_secret},
        ephemeral::generate_positive_ephemeral_key_pair,
        post_quantum::{
            dummy_kem_ciphertext::dummy_kem_ciphertext,
            mlkem768::{KemCiphertext, KemSharedSecret, PostQuantumPublicKey},
        },
    },
    logging::aztecnr_warn_log_format,
    oracle::{mlkem_encapsulate::mlkem_encapsulate, random::random},
    protocol::{address::AztecAddress, hash::poseidon2_hash_with_separator, point::EmbeddedCurvePoint, traits::ToField},
};

/// Domain separator for hybrid shared secrets.
pub(crate) global DOM_SEP__HYBRID_SHARED_SECRET: u32 = 2111733946;

/// A hybrid shared secret a sender created with a recipient.
///
/// Recipients cannot compute this secret, as doing so would require performing ECDH with their address key and
/// decapsulation with their post-quantum secret key, and PXE only exposes the result of these operations app-siloed
/// (via [`get_hybrid_shared_secret`](crate::oracle::hybrid_shared_secret::get_hybrid_shared_secret)) to prevent
/// contracts from learning global secrets that they could then use to learn about private activity of other contracts.
///
/// Instead, contracts use [`AppSiloedHybridSharedSecret`].
struct HybridSharedSecret {
    // The unsiloed hybrid shared secret.
    secret: Field,
    // The unsiloed ECDH shared secret.
    ecdh_shared_secret: EmbeddedCurvePoint,
    eph_pk: EmbeddedCurvePoint,
    kem_ciphertext: KemCiphertext,
}

/// A hybrid shared secret a sender created with a recipient, siloed to a contract.
///
/// The recipient, given `eph_pk` and `kem_ciphertext`, can derive `secret` and `ecdh_shared_secret` by calling
/// [`get_hybrid_shared_secret`](crate::oracle::hybrid_shared_secret::get_hybrid_shared_secret) and
/// [`get_shared_secret`](crate::oracle::shared_secret::get_shared_secret) from the contract the secrets are siloed to.
pub struct AppSiloedHybridSharedSecret {
    /// The hybrid shared secret siloed to the contract, which only the sender and the recipient know.
    pub secret: Field,
    /// The ECDH shared secret of `eph_pk` and the recipient's address, siloed to the contract. Unlike `secret`, someone
    /// able to break the recipient's address key can derive it.
    pub ecdh_shared_secret: Field,
    /// The sender's ephemeral public key.
    pub eph_pk: EmbeddedCurvePoint,
    /// The ciphertext of the sender's encapsulation to the recipient's post-quantum public key.
    pub kem_ciphertext: KemCiphertext,
}

/// Creates a hybrid shared secret with `recipient`, siloed to `contract_address`.
///
/// Every call to this function yields a different secret.
///
/// `recipient_post_quantum_public_key` is the key `recipient` registered (see
/// [`get_post_quantum_public_key`](crate::keys::post_quantum::registry::get_post_quantum_public_key)).
///
/// If `recipient` is not a valid address, or `recipient_post_quantum_public_key` is not a valid ML-KEM-768 public key,
/// a random secret is instead returned which `recipient` cannot derive.
pub unconstrained fn create_app_siloed_hybrid_shared_secret(
    recipient: AztecAddress,
    recipient_post_quantum_public_key: PostQuantumPublicKey,
    contract_address: AztecAddress,
) -> AppSiloedHybridSharedSecret {
    let hybrid_shared_secret = create_hybrid_shared_secret(recipient, recipient_post_quantum_public_key)
        .unwrap_or_else(|| {
            // The registry does not validate the keys that accounts register, so recipients can cause this. Failing
            // would let them keep anyone from creating a secret with them, while a random one looks no different from
            // others.
            aztecnr_warn_log_format!(
                "Using a random hybrid shared secret with {0}, whose address or post-quantum public key is invalid",
            )(
                [recipient.to_field()],
            );
            random_hybrid_shared_secret()
        });

    AppSiloedHybridSharedSecret {
        secret: compute_app_siloed_hybrid_shared_secret(hybrid_shared_secret.secret, contract_address),
        ecdh_shared_secret: compute_app_siloed_shared_secret_from_point(
            hybrid_shared_secret.ecdh_shared_secret,
            contract_address,
        ),
        eph_pk: hybrid_shared_secret.eph_pk,
        kem_ciphertext: hybrid_shared_secret.kem_ciphertext,
    }
}

/// Creates a hybrid shared secret with `recipient`.
///
/// The secret combines an ECDH shared secret with `recipient`'s address and a [`KemSharedSecret`] encapsulated to
/// `recipient_post_quantum_public_key` (see
/// [`get_post_quantum_public_key`](crate::keys::post_quantum::registry::get_post_quantum_public_key)). Every call
/// yields a different secret.
///
/// [`compute_app_siloed_hybrid_shared_secret`] silos it to a contract.
///
/// Returns `None` if `recipient` is not a valid address, or `recipient_post_quantum_public_key` is not a valid
/// ML-KEM-768 public key.
unconstrained fn create_hybrid_shared_secret(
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
                ecdh_shared_secret,
            }
        })
    })
}

/// Creates a random hybrid shared secret, which no recipient can derive.
///
/// Nobody can tell its `eph_pk` and `kem_ciphertext` apart from those that [`create_hybrid_shared_secret`] returns.
/// Every call yields a different secret.
unconstrained fn random_hybrid_shared_secret() -> HybridSharedSecret {
    let (_, eph_pk) = generate_positive_ephemeral_key_pair();
    let (_, ecdh_shared_secret) = generate_positive_ephemeral_key_pair();
    HybridSharedSecret { secret: random(), eph_pk, kem_ciphertext: dummy_kem_ciphertext(), ecdh_shared_secret }
}

/// Combines a KEM shared secret with an ECDH shared secret.
///
/// `eph_pk` and `recipient_point` are the sender's ephemeral public key and the recipient's address point, the two
/// public keys of the ECDH exchange.
fn compute_hybrid_shared_secret(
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

/// Domain separator for app-siloed hybrid shared secrets.
pub(crate) global DOM_SEP__APP_SILOED_HYBRID_SHARED_SECRET: u32 = 634416668;

/// Computes a hybrid shared secret's app-siloed hybrid shared secret for a contract.
///
/// `h(DOM_SEP__APP_SILOED_HYBRID_SHARED_SECRET, hybrid_shared_secret, contract_address)`
fn compute_app_siloed_hybrid_shared_secret(hybrid_shared_secret: Field, contract_address: AztecAddress) -> Field {
    poseidon2_hash_with_separator(
        [hybrid_shared_secret, contract_address.to_field()],
        DOM_SEP__APP_SILOED_HYBRID_SHARED_SECRET,
    )
}

mod test {
    use crate::keys::post_quantum::mlkem768::KemSharedSecret;
    use crate::oracle::{hybrid_shared_secret::get_hybrid_shared_secret, shared_secret::get_shared_secret};
    use crate::protocol::{address::AztecAddress, point::EmbeddedCurvePoint, traits::FromField};
    use crate::test::helpers::{
        post_quantum::make_invalid_post_quantum_public_key, test_environment::TestEnvironment,
        txe_oracles::derive_post_quantum_public_key,
    };
    use crate::utils::point::get_sign_of_point;
    use super::{
        compute_app_siloed_hybrid_shared_secret, compute_hybrid_shared_secret, create_app_siloed_hybrid_shared_secret,
        create_hybrid_shared_secret, random_hybrid_shared_secret,
    };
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
    unconstrained fn recipient_derives_the_app_siloed_secret_of_a_created_hybrid_shared_secret() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();
        let recipient_post_quantum_public_key = derive_post_quantum_public_key(recipient);

        env.utility_context(|context| {
            let contract_address = context.this_address();
            let created = create_hybrid_shared_secret(recipient, recipient_post_quantum_public_key).unwrap();

            assert_eq(
                get_hybrid_shared_secret(
                    recipient,
                    created.eph_pk,
                    created.kem_ciphertext,
                    contract_address,
                )
                    .unwrap(),
                compute_app_siloed_hybrid_shared_secret(created.secret, contract_address),
            );
        });
    }

    #[test]
    unconstrained fn recipient_derives_a_created_app_siloed_hybrid_shared_secret() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();
        let recipient_post_quantum_public_key = derive_post_quantum_public_key(recipient);

        env.utility_context(|context| {
            let contract_address = context.this_address();
            let created = create_app_siloed_hybrid_shared_secret(
                recipient,
                recipient_post_quantum_public_key,
                contract_address,
            );

            assert_eq(
                get_hybrid_shared_secret(
                    recipient,
                    created.eph_pk,
                    created.kem_ciphertext,
                    contract_address,
                )
                    .unwrap(),
                created.secret,
            );
            assert_eq(
                get_shared_secret(recipient, created.eph_pk, contract_address).unwrap(),
                created.ecdh_shared_secret,
            );
        });
    }

    #[test]
    unconstrained fn recipient_does_not_derive_an_app_siloed_hybrid_shared_secret_created_with_an_invalid_public_key() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();

        env.utility_context(|context| {
            let contract_address = context.this_address();
            let created = create_app_siloed_hybrid_shared_secret(
                recipient,
                make_invalid_post_quantum_public_key(),
                contract_address,
            );

            let derived = get_hybrid_shared_secret(
                recipient,
                created.eph_pk,
                created.kem_ciphertext,
                contract_address,
            )
                .unwrap();
            assert(derived != created.secret);
            assert(
                get_shared_secret(recipient, created.eph_pk, contract_address).unwrap() != created.ecdh_shared_secret,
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
            assert(other_created.ecdh_shared_secret != created.ecdh_shared_secret);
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

        env.utility_context(|_| {
            assert(create_hybrid_shared_secret(recipient, make_invalid_post_quantum_public_key()).is_none());
        });
    }

    #[test]
    unconstrained fn recipient_does_not_derive_the_app_siloed_secret_of_a_random_hybrid_shared_secret() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();

        env.utility_context(|context| {
            let contract_address = context.this_address();
            let hybrid_shared_secret = random_hybrid_shared_secret();

            let derived = get_hybrid_shared_secret(
                recipient,
                hybrid_shared_secret.eph_pk,
                hybrid_shared_secret.kem_ciphertext,
                contract_address,
            )
                .unwrap();
            assert(derived != compute_app_siloed_hybrid_shared_secret(hybrid_shared_secret.secret, contract_address));
        });
    }

    // PXE derives the recipient's side in TypeScript, whose tests pin the same value for the same inputs.
    #[test]
    fn app_siloed_hybrid_shared_secret_matches_the_typescript_derivation() {
        assert_eq(
            compute_app_siloed_hybrid_shared_secret(7, AztecAddress::from_field(42)),
            0x295b261995b6e61517e1ef2bb9d06bbdc7736d3de068b6a84b9948d1d856c0e4,
        );
    }

    #[test]
    fn app_siloed_hybrid_shared_secret_differs_per_contract() {
        assert(
            compute_app_siloed_hybrid_shared_secret(7, AztecAddress::from_field(42))
                != compute_app_siloed_hybrid_shared_secret(7, AztecAddress::from_field(43)),
        );
    }

    #[test]
    fn app_siloed_hybrid_shared_secret_differs_per_hybrid_shared_secret() {
        assert(
            compute_app_siloed_hybrid_shared_secret(7, AztecAddress::from_field(42))
                != compute_app_siloed_hybrid_shared_secret(8, AztecAddress::from_field(42)),
        );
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
            assert(other.ecdh_shared_secret != hybrid_shared_secret.ecdh_shared_secret);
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
