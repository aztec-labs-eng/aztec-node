//! Hybrid shared secrets for post-quantum resistance.
//!
//! They combine P-521 elliptic curve Diffie-Hellman and ML-KEM shared secrets, such that they are resilient to failure
//! of any of the two. Elliptic curves are expected to be breakable by a quantum computer, unlike ML-KEM, but they are
//! also better understood and regarded classically. This combination is therefore a good mitigation against both
//! current and future threats, and essentially follows the same approach as X-Wing.

use crate::{
    keys::post_quantum::{
        mlkem768::{KemCiphertext, KemSharedSecret},
        p521::{P521PublicKey, P521SharedSecret},
        PostQuantumPublicKey,
    },
    logging::aztecnr_warn_log_format,
    oracle::{mlkem_encapsulate::mlkem_encapsulate, p521_ecdh::p521_ecdh, random::random},
    protocol::{address::AztecAddress, hash::poseidon2_hash_with_separator, traits::{Packable, ToField}},
};

/// Domain separator for hybrid shared secrets.
pub(crate) global DOM_SEP__HYBRID_SHARED_SECRET: u32 = 2111733946;

/// A hybrid shared secret a sender created with a recipient.
///
/// Recipients cannot compute this secret, as doing so would require performing ECDH and decapsulation with their
/// post-quantum secret keys, and PXE only exposes the result of these operations app-siloed (via
/// [`get_hybrid_shared_secret`](crate::oracle::hybrid_shared_secret::get_hybrid_shared_secret)) to prevent contracts
/// from learning global secrets that they could then use to learn about private activity of other contracts.
///
/// Instead, contracts use [`AppSiloedHybridSharedSecret`].
struct HybridSharedSecret {
    // The unsiloed hybrid shared secret.
    secret: Field,
    key_share: HybridKeyShare,
}

/// A hybrid shared secret a sender created with a recipient, siloed to a contract.
///
/// The sender sends `key_share` to the recipient, and the recipient gets `secret` for it from
/// [`get_hybrid_shared_secret`](crate::oracle::hybrid_shared_secret::get_hybrid_shared_secret).
pub struct AppSiloedHybridSharedSecret {
    /// The hybrid shared secret siloed to the contract, which only the sender and the recipient know.
    pub secret: Field,
    /// What the recipient derives `secret` from.
    pub key_share: HybridKeyShare,
}

/// What a recipient derives an app-siloed hybrid shared secret from: the sender's ephemeral public key, and the
/// ciphertext of the sender's encapsulation to the recipient's KEM public key.
///
/// With the recipient's post-quantum secret keys, it yields the hybrid shared secret itself, which is the same for
/// every contract. Contracts have no access to those keys: they get the secret through
/// [`get_hybrid_shared_secret`](crate::oracle::hybrid_shared_secret::get_hybrid_shared_secret), which PXE answers with
/// the secret siloed to the calling contract, so that no contract learns a secret it could use to learn about the
/// private activity of other contracts.
#[derive(Eq, Packable)]
pub struct HybridKeyShare {
    /// The ephemeral public key of the sender's ECDH exchange with the recipient's P-521 public key.
    pub eph_pk: P521PublicKey,
    /// The ciphertext of the sender's encapsulation to the recipient's KEM public key.
    pub kem_ciphertext: KemCiphertext,
}

/// A key share from which no recipient derives a secret, as its ephemeral public key is not a P-521 public key.
pub(crate) global EMPTY_KEY_SHARE: HybridKeyShare = HybridKeyShare::unpack(std::mem::zeroed());

/// Creates a hybrid shared secret with `recipient`, siloed to `contract_address`.
///
/// Every call to this function yields a different secret.
///
/// `recipient_post_quantum_public_key` is the key `recipient` registered (see
/// [`get_post_quantum_public_key`](crate::keys::post_quantum::registry::get_post_quantum_public_key)).
///
/// If `recipient` is not a valid address, or either part of `recipient_post_quantum_public_key` is not a valid key, a
/// random secret is instead returned which `recipient` cannot derive.
pub unconstrained fn create_app_siloed_hybrid_shared_secret(
    recipient: AztecAddress,
    recipient_post_quantum_public_key: PostQuantumPublicKey,
    contract_address: AztecAddress,
) -> AppSiloedHybridSharedSecret {
    create_hybrid_shared_secret(recipient, recipient_post_quantum_public_key)
        .map(|hybrid_shared_secret| {
            AppSiloedHybridSharedSecret {
                secret: compute_app_siloed_hybrid_shared_secret(hybrid_shared_secret.secret, contract_address),
                key_share: hybrid_shared_secret.key_share,
            }
        })
        .unwrap_or_else(|| {
            // The registry does not validate the public keys that accounts register, so recipients can cause a key
            // exchange failure. Failing here would let them keep anyone from creating a secret with them, and would
            // force callers to check validity of the recipient's keys before attempting a key exchange. Instead, we
            // produce a random shared secret with an invalid key share, which looks no different from valid ones to
            // anyone unable to break the recipient's address key due to masking. The recipient's keys being invalid and
            // the fact that someone made a handshake with them is public information anyway to someone who knows their
            // address.
            aztecnr_warn_log_format!(
                "Using a random hybrid shared secret with {0}, as its address or post-quantum public key is invalid",
            )(
                [recipient.to_field()],
            );
            random_app_siloed_hybrid_shared_secret()
        })
}

/// Returns an [`AppSiloedHybridSharedSecret`] that no recipient can derive.
///
/// Every call returns a different secret, all with the same key share.
pub unconstrained fn random_app_siloed_hybrid_shared_secret() -> AppSiloedHybridSharedSecret {
    AppSiloedHybridSharedSecret { secret: random(), key_share: EMPTY_KEY_SHARE }
}

/// Creates a hybrid shared secret with `recipient`.
///
/// [`compute_app_siloed_hybrid_shared_secret`] silos it to a contract.
///
/// Returns `None` if `recipient` is not a valid address, or either part of `recipient_post_quantum_public_key` is not a
/// valid key.
unconstrained fn create_hybrid_shared_secret(
    recipient: AztecAddress,
    recipient_post_quantum_public_key: PostQuantumPublicKey,
) -> Option<HybridSharedSecret> {
    // No account has an invalid address, so nobody could ever derive a secret created with one.
    if recipient.to_address_point().is_some() {
        let recipient_p521_public_key = recipient_post_quantum_public_key.p521_public_key;
        mlkem_encapsulate(recipient_post_quantum_public_key.kem_public_key).and_then(|encapsulation| {
            p521_ecdh(recipient_p521_public_key).map(|exchange| {
                HybridSharedSecret {
                    secret: compute_hybrid_shared_secret(
                        encapsulation.shared_secret,
                        exchange.shared_secret,
                        exchange.eph_pk,
                        recipient_p521_public_key,
                    ),
                    key_share: HybridKeyShare { eph_pk: exchange.eph_pk, kem_ciphertext: encapsulation.ciphertext },
                }
            })
        })
    } else {
        Option::none()
    }
}

/// Combines a KEM shared secret with a P-521 shared secret.
///
/// `eph_pk` and `recipient_public_key` are the sender's ephemeral public key and the recipient's P-521 public key, the
/// two public keys of the ECDH exchange.
fn compute_hybrid_shared_secret(
    kem_shared_secret: KemSharedSecret,
    p521_shared_secret: P521SharedSecret,
    eph_pk: P521PublicKey,
    recipient_public_key: P521PublicKey,
) -> Field {
    // Like X-Wing, this hashes the public keys of the ECDH exchange along with its result, binding the secret to them.
    // The P-521 shared secret alone does not: negating either public key leaves it unchanged. The KEM ciphertext and
    // public key need no hashing, since an ML-KEM shared secret already depends on both.
    poseidon2_hash_with_separator(
        kem_shared_secret.fields.concat(p521_shared_secret.fields).concat(eph_pk.fields).concat(
            recipient_public_key.fields,
        ),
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
    use crate::keys::post_quantum::{
        mlkem768::KemSharedSecret,
        p521::{P521PublicKey, P521SharedSecret},
        PostQuantumPublicKey,
    };
    use crate::oracle::{hybrid_shared_secret::get_hybrid_shared_secret, p521_ecdh::p521_ecdh};
    use crate::protocol::{address::AztecAddress, traits::{FromField, Packable, ToField}};
    use crate::test::helpers::{
        post_quantum::{make_invalid_kem_public_key, make_invalid_p521_public_key, make_invalid_post_quantum_public_key},
        test_environment::TestEnvironment,
        txe_oracles::derive_post_quantum_public_key,
    };
    use crate::utils::math::TWO_POW_248;
    use super::{
        AppSiloedHybridSharedSecret, compute_app_siloed_hybrid_shared_secret, compute_hybrid_shared_secret,
        create_app_siloed_hybrid_shared_secret, create_hybrid_shared_secret, HybridKeyShare,
        random_app_siloed_hybrid_shared_secret,
    };

    // These hold the bytes 1, 2, 3 and so on, chunked like the values they stand for.

    global KEM_SHARED_SECRET: KemSharedSecret = KemSharedSecret {
        fields: [
            0x0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f,
            0x20000000000000000000000000000000000000000000000000000000000000,
        ],
    };

    global P521_SHARED_SECRET: P521SharedSecret = P521SharedSecret {
        fields: [
            0x2122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f,
            0x404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e,
            0x5f606162000000000000000000000000000000000000000000000000000000,
        ],
    };

    global EPH_PK: P521PublicKey = P521PublicKey {
        fields: [
            0x636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f8081,
            0x82838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9fa0,
            0xa1a2a3a4a50000000000000000000000000000000000000000000000000000,
        ],
    };

    global RECIPIENT_PUBLIC_KEY: P521PublicKey = P521PublicKey {
        fields: [
            0xa6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebfc0c1c2c3c4,
            0xc5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d7d8d9dadbdcdddedfe0e1e2e3,
            0xe4e5e6e7e80000000000000000000000000000000000000000000000000000,
        ],
    };

    fn pinned_hybrid_shared_secret() -> Field {
        compute_hybrid_shared_secret(
            KEM_SHARED_SECRET,
            P521_SHARED_SECRET,
            EPH_PK,
            RECIPIENT_PUBLIC_KEY,
        )
    }

    /// Derives `recipient`'s app-siloed hybrid shared secret from the key share of `created`, as a message carries it.
    unconstrained fn derive_from_packed_key_share(
        recipient: AztecAddress,
        created: AppSiloedHybridSharedSecret,
        contract_address: AztecAddress,
    ) -> Option<Field> {
        get_hybrid_shared_secret(
            recipient,
            HybridKeyShare::unpack(created.key_share.pack()),
            contract_address,
        )
    }

    // PXE derives the recipient's side in TypeScript, whose tests pin the same value for the same inputs.
    #[test]
    fn hybrid_shared_secret_matches_the_typescript_derivation() {
        assert_eq(pinned_hybrid_shared_secret(), 0x2645d0924218fa5ad08cdb020118ee8894c7d4c334159ff674da3669ed3caede);
    }

    #[test]
    fn hybrid_shared_secret_depends_on_every_field_of_the_kem_shared_secret() {
        for i in 0..KEM_SHARED_SECRET.fields.len() {
            let mut other = KEM_SHARED_SECRET;
            other.fields[i] += 1;

            assert(
                compute_hybrid_shared_secret(other, P521_SHARED_SECRET, EPH_PK, RECIPIENT_PUBLIC_KEY)
                    != pinned_hybrid_shared_secret(),
            );
        }
    }

    #[test]
    fn hybrid_shared_secret_depends_on_every_field_of_the_p521_shared_secret() {
        for i in 0..P521_SHARED_SECRET.fields.len() {
            let mut other = P521_SHARED_SECRET;
            other.fields[i] += 1;

            assert(
                compute_hybrid_shared_secret(KEM_SHARED_SECRET, other, EPH_PK, RECIPIENT_PUBLIC_KEY)
                    != pinned_hybrid_shared_secret(),
            );
        }
    }

    #[test]
    fn hybrid_shared_secret_depends_on_every_field_of_the_ephemeral_public_key() {
        for i in 0..EPH_PK.fields.len() {
            let mut other = EPH_PK;
            other.fields[i] += 1;

            assert(
                compute_hybrid_shared_secret(
                    KEM_SHARED_SECRET,
                    P521_SHARED_SECRET,
                    other,
                    RECIPIENT_PUBLIC_KEY,
                )
                    != pinned_hybrid_shared_secret(),
            );
        }
    }

    #[test]
    fn hybrid_shared_secret_depends_on_every_field_of_the_recipient_public_key() {
        for i in 0..RECIPIENT_PUBLIC_KEY.fields.len() {
            let mut other = RECIPIENT_PUBLIC_KEY;
            other.fields[i] += 1;

            assert(
                compute_hybrid_shared_secret(KEM_SHARED_SECRET, P521_SHARED_SECRET, EPH_PK, other)
                    != pinned_hybrid_shared_secret(),
            );
        }
    }

    #[test]
    fn hybrid_shared_secret_depends_on_which_public_key_is_the_ephemeral_one() {
        assert(
            compute_hybrid_shared_secret(
                KEM_SHARED_SECRET,
                P521_SHARED_SECRET,
                RECIPIENT_PUBLIC_KEY,
                EPH_PK,
            )
                != pinned_hybrid_shared_secret(),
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
                get_hybrid_shared_secret(recipient, created.key_share, contract_address).unwrap(),
                compute_app_siloed_hybrid_shared_secret(created.secret, contract_address),
            );
        });
    }

    #[test]
    unconstrained fn recipient_derives_a_created_app_siloed_hybrid_shared_secret_from_its_packed_key_share() {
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
                derive_from_packed_key_share(recipient, created, contract_address),
                Option::some(created.secret),
            );
        });
    }

    #[test]
    unconstrained fn another_recipient_does_not_derive_a_created_app_siloed_hybrid_shared_secret() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();
        let other_recipient = env.create_light_account();
        let recipient_post_quantum_public_key = derive_post_quantum_public_key(recipient);

        env.utility_context(|context| {
            let contract_address = context.this_address();
            let created = create_app_siloed_hybrid_shared_secret(
                recipient,
                recipient_post_quantum_public_key,
                contract_address,
            );

            assert(
                derive_from_packed_key_share(other_recipient, created, contract_address)
                    != Option::some(created.secret),
            );
        });
    }

    #[test]
    unconstrained fn recipient_does_not_derive_an_app_siloed_hybrid_shared_secret_in_another_contract() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();
        let recipient_post_quantum_public_key = derive_post_quantum_public_key(recipient);

        let (created, contract_address) = env.utility_context(|context| {
            let contract_address = context.this_address();
            let created = create_app_siloed_hybrid_shared_secret(
                recipient,
                recipient_post_quantum_public_key,
                contract_address,
            );
            (created, contract_address)
        });

        let other_contract_address = AztecAddress::from_field(contract_address.to_field() + 1);
        env.utility_context_at(other_contract_address, |_| {
            assert(
                derive_from_packed_key_share(recipient, created, other_contract_address)
                    != Option::some(created.secret),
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

            assert(derive_from_packed_key_share(recipient, created, contract_address).is_none());
        });
    }

    #[test]
    unconstrained fn recipient_derives_another_secret_from_a_key_share_for_another_post_quantum_key() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();
        let other_post_quantum_public_key = derive_post_quantum_public_key(env.create_light_account());

        env.utility_context(|context| {
            let contract_address = context.this_address();
            let created =
                create_app_siloed_hybrid_shared_secret(recipient, other_post_quantum_public_key, contract_address);

            let derived = derive_from_packed_key_share(recipient, created, contract_address);
            assert(derived.unwrap() != created.secret);
        });
    }

    #[test]
    unconstrained fn recipient_does_not_derive_a_secret_from_a_key_share_with_a_kem_ciphertext_field_that_does_not_fit_in_31_bytes() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();
        let recipient_post_quantum_public_key = derive_post_quantum_public_key(recipient);

        env.utility_context(|context| {
            let contract_address = context.this_address();
            let mut key_share = create_app_siloed_hybrid_shared_secret(
                recipient,
                recipient_post_quantum_public_key,
                contract_address,
            )
                .key_share;
            // The field is below 2^248, so it now is at least p - 2^248.
            key_share.kem_ciphertext.fields[0] -= TWO_POW_248;

            assert(get_hybrid_shared_secret(recipient, key_share, contract_address).is_none());
        });
    }

    #[test]
    unconstrained fn recipient_does_not_derive_a_secret_from_a_key_share_with_an_ephemeral_public_key_field_that_does_not_fit_in_31_bytes() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();
        let recipient_post_quantum_public_key = derive_post_quantum_public_key(recipient);

        env.utility_context(|context| {
            let contract_address = context.this_address();
            let mut key_share = create_app_siloed_hybrid_shared_secret(
                recipient,
                recipient_post_quantum_public_key,
                contract_address,
            )
                .key_share;
            // The field is below 2^248, so it now is at least p - 2^248.
            key_share.eph_pk.fields[0] -= TWO_POW_248;

            assert(get_hybrid_shared_secret(recipient, key_share, contract_address).is_none());
        });
    }

    #[test]
    unconstrained fn recipient_does_not_derive_a_secret_from_a_key_share_whose_ephemeral_public_key_is_not_a_point() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();
        let recipient_post_quantum_public_key = derive_post_quantum_public_key(recipient);

        env.utility_context(|context| {
            let contract_address = context.this_address();
            let mut key_share = create_app_siloed_hybrid_shared_secret(
                recipient,
                recipient_post_quantum_public_key,
                contract_address,
            )
                .key_share;
            key_share.eph_pk = make_invalid_p521_public_key();

            assert(get_hybrid_shared_secret(recipient, key_share, contract_address).is_none());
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
            assert(other_created.key_share.eph_pk != created.key_share.eph_pk);
            assert(other_created.key_share.kem_ciphertext != created.key_share.kem_ciphertext);
        });
    }

    #[test]
    unconstrained fn created_ephemeral_public_key_is_a_valid_p521_public_key() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();
        let recipient_post_quantum_public_key = derive_post_quantum_public_key(recipient);

        env.utility_context(|_| {
            let created = create_hybrid_shared_secret(recipient, recipient_post_quantum_public_key).unwrap();

            assert(p521_ecdh(created.key_share.eph_pk).is_some());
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
    unconstrained fn creating_a_hybrid_shared_secret_with_an_invalid_kem_public_key_returns_none() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();
        let public_key = PostQuantumPublicKey {
            kem_public_key: make_invalid_kem_public_key(),
            p521_public_key: derive_post_quantum_public_key(recipient).p521_public_key,
        };

        env.utility_context(|_| { assert(create_hybrid_shared_secret(recipient, public_key).is_none()); });
    }

    #[test]
    unconstrained fn creating_a_hybrid_shared_secret_with_an_invalid_p521_public_key_returns_none() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();
        let public_key = PostQuantumPublicKey {
            kem_public_key: derive_post_quantum_public_key(recipient).kem_public_key,
            p521_public_key: make_invalid_p521_public_key(),
        };

        env.utility_context(|_| { assert(create_hybrid_shared_secret(recipient, public_key).is_none()); });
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
    unconstrained fn recipient_does_not_derive_a_random_secret() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();

        env.utility_context(|context| {
            let random = random_app_siloed_hybrid_shared_secret();

            assert(
                get_hybrid_shared_secret(recipient, random.key_share, context.this_address())
                    != Option::some(random.secret),
            );
        });
    }

    #[test]
    unconstrained fn each_call_returns_a_different_random_secret() {
        let env = TestEnvironment::new();

        env.utility_context(|_| {
            let random = random_app_siloed_hybrid_shared_secret();
            let other = random_app_siloed_hybrid_shared_secret();

            assert(other.secret != random.secret);
        });
    }
}
