use crate::{
    keys::{
        ecdh_shared_secret::AppSiloedEcdhSharedSecret,
        hybrid_shared_secret::{HYBRID_KEY_SHARE_SIZE_IN_FIELDS, HybridKeyShare},
    },
    messages::{
        encoding::{MESSAGE_CIPHERTEXT_SIZE_IN_FIELDS, SALT_SIZE_IN_FIELDS},
        encryption::EncryptedMessage,
        masking::{mask_fields, unmask_fields},
    },
    oracle::offchain_effect::emit_offchain_effect,
    utils::array,
};
use crate::protocol::{address::AztecAddress, hash::poseidon2_hash_bytes, traits::ToField};

// The following identifier was copied over to `yarn-project/stdlib/src/tx/offchain_effect.ts`. If you modify it don't
// forget to update it there as well.
pub global OFFCHAIN_MESSAGE_IDENTIFIER: Field =
    comptime { poseidon2_hash_bytes("aztecnr_offchain_message".as_bytes()) };

/// Emits an offchain message to `recipient`, in the offchain [message layout](crate::messages#message-layout).
///
/// `masking_secret` masks `key_share` and the salt of `message`. If `key_share` is `None`, the payload carries
/// [`EMPTY_KEY_SHARE`] in its place, masked, so that it does not reveal whether it carries one.
pub(crate) unconstrained fn deliver_offchain_message(
    message: EncryptedMessage,
    masking_secret: AppSiloedEcdhSharedSecret,
    key_share: Option<HybridKeyShare>,
    recipient: AztecAddress,
) {
    let key_share_fields = key_share.map_or(EMPTY_KEY_SHARE, |key_share| key_share.encode());
    let masked_fields = mask_fields(
        key_share_fields.concat([message.salt]),
        masking_secret.secret,
    );

    emit_offchain_effect([OFFCHAIN_MESSAGE_IDENTIFIER, recipient.to_field()]
        .concat([masking_secret.eph_pk.x])
        .concat(masked_fields)
        .concat(message.ciphertext));
}

/// What the payload of an offchain message carries in place of a key share if it carries none, before masking.
///
/// [`HybridKeyShare::decode`] rejects it, since 0 is not the x-coordinate of a point.
global EMPTY_KEY_SHARE: [Field; HYBRID_KEY_SHARE_SIZE_IN_FIELDS] = [0; HYBRID_KEY_SHARE_SIZE_IN_FIELDS];

/// Offset of the masked key share in an offchain message's payload.
global MASKED_KEY_SHARE_OFFSET: u32 = SALT_SIZE_IN_FIELDS;

/// Offset of the masked salt in an offchain message's payload.
global MASKED_SALT_OFFSET: u32 = MASKED_KEY_SHARE_OFFSET + HYBRID_KEY_SHARE_SIZE_IN_FIELDS;

/// Offset of the message's ciphertext in an offchain message's payload.
global CIPHERTEXT_OFFSET: u32 = MASKED_SALT_OFFSET + SALT_SIZE_IN_FIELDS;

/// Length of an offchain message's payload in fields (see the [message layout](crate::messages#message-layout)).
pub global OFFCHAIN_MESSAGE_PAYLOAD_LEN: u32 = CIPHERTEXT_OFFSET + MESSAGE_CIPHERTEXT_SIZE_IN_FIELDS;

/// The parts of an offchain message's payload (see the [message layout](crate::messages#message-layout)).
pub(crate) struct OffchainMessagePayloadParts {
    /// The x-coordinate of the masking key, whose y-coordinate is positive.
    pub(crate) masking_key_x: Field,
    pub(crate) masked_key_share: [Field; HYBRID_KEY_SHARE_SIZE_IN_FIELDS],
    pub(crate) masked_salt: Field,
    pub(crate) ciphertext: [Field; MESSAGE_CIPHERTEXT_SIZE_IN_FIELDS],
}

impl OffchainMessagePayloadParts {
    /// Unmasks the key share and the message that [`deliver_offchain_message`] delivered with `masking_secret`.
    ///
    /// The key share is `None` if the payload carries none, or carries fields that do not decode as one.
    pub(crate) fn unmask(self, masking_secret: Field) -> (Option<HybridKeyShare>, EncryptedMessage) {
        let unmasked = unmask_fields(
            self.masked_key_share.concat([self.masked_salt]),
            masking_secret,
        );
        let message = EncryptedMessage { salt: unmasked[HYBRID_KEY_SHARE_SIZE_IN_FIELDS], ciphertext: self.ciphertext };
        (HybridKeyShare::decode(array::subarray(unmasked, 0)), message)
    }
}

/// Splits an offchain message's payload into its parts.
///
/// Returns `None` if `payload` does not have exactly [`OFFCHAIN_MESSAGE_PAYLOAD_LEN`] fields.
pub(crate) unconstrained fn split_offchain_message_payload(
    payload: BoundedVec<Field, OFFCHAIN_MESSAGE_PAYLOAD_LEN>,
) -> Option<OffchainMessagePayloadParts> {
    if payload.len() == OFFCHAIN_MESSAGE_PAYLOAD_LEN {
        Option::some(
            OffchainMessagePayloadParts {
                masking_key_x: payload.get(0),
                masked_key_share: array::subarray(payload.storage(), MASKED_KEY_SHARE_OFFSET),
                masked_salt: payload.get(MASKED_SALT_OFFSET),
                ciphertext: array::subarray(payload.storage(), CIPHERTEXT_OFFSET),
            },
        )
    } else {
        Option::none()
    }
}

pub(crate) mod test {
    use crate::keys::{
        ecdh_shared_secret::{AppSiloedEcdhSharedSecret, create_app_siloed_ecdh_shared_secret},
        hybrid_shared_secret::{
            AppSiloedHybridSharedSecret, create_app_siloed_hybrid_shared_secret, HYBRID_KEY_SHARE_SIZE_IN_FIELDS,
        },
    };
    use crate::messages::{
        encoding::MESSAGE_CIPHERTEXT_SIZE_IN_FIELDS, encryption::EncryptedMessage,
        masking::test::assert_look_uniformly_random, processing::offchain::OffchainMessage,
    };
    use crate::protocol::{address::AztecAddress, constants::PRIVATE_LOG_CIPHERTEXT_LEN};
    use crate::test::helpers::{test_environment::TestEnvironment, txe_oracles::derive_post_quantum_public_key};
    use super::{
        deliver_offchain_message, OFFCHAIN_MESSAGE_PAYLOAD_LEN, OffchainMessagePayloadParts,
        split_offchain_message_payload,
    };

    /// An encrypted message with a different value in each field, which decrypts to nothing.
    pub(crate) unconstrained fn make_encrypted_message() -> EncryptedMessage {
        EncryptedMessage { salt: 7, ciphertext: [0; MESSAGE_CIPHERTEXT_SIZE_IN_FIELDS].mapi(|i, _| 100 + i as Field) }
    }

    unconstrained fn setup() -> (TestEnvironment, AztecAddress) {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();
        (env, recipient)
    }

    /// Delivers a message to `recipient` with a key share, and returns its masking secret and hybrid shared secret.
    unconstrained fn deliver_with_key_share(
        env: TestEnvironment,
        recipient: AztecAddress,
    ) -> (AppSiloedEcdhSharedSecret, AppSiloedHybridSharedSecret) {
        let public_key = derive_post_quantum_public_key(recipient);
        env.private_context(|context| {
            let masking_secret = create_app_siloed_ecdh_shared_secret(recipient, context.this_address());
            let hybrid_shared_secret =
                create_app_siloed_hybrid_shared_secret(recipient, public_key, context.this_address());
            deliver_offchain_message(
                make_encrypted_message(),
                masking_secret,
                Option::some(hybrid_shared_secret.key_share),
                recipient,
            );
            (masking_secret, hybrid_shared_secret)
        })
    }

    /// Delivers a message to `recipient` without a key share, and returns its masking secret.
    unconstrained fn deliver_without_key_share(
        env: TestEnvironment,
        recipient: AztecAddress,
    ) -> AppSiloedEcdhSharedSecret {
        env.private_context(|context| {
            let masking_secret = create_app_siloed_ecdh_shared_secret(recipient, context.this_address());
            deliver_offchain_message(
                make_encrypted_message(),
                masking_secret,
                Option::none(),
                recipient,
            );
            masking_secret
        })
    }

    /// Returns the parts of the only message delivered in `env`, after checking it is to `recipient`.
    unconstrained fn delivered_parts(env: TestEnvironment, recipient: AztecAddress) -> OffchainMessagePayloadParts {
        let messages = env.offchain_messages();
        assert_eq(messages.len(), 1);
        let message: OffchainMessage = messages.get(0);
        assert_eq(message.recipient, recipient);
        split_offchain_message_payload(message.payload).unwrap()
    }

    #[test]
    unconstrained fn delivers_a_message_with_a_key_share() {
        let (env, recipient) = setup();
        let (masking_secret, hybrid_shared_secret) = deliver_with_key_share(env, recipient);

        let parts = delivered_parts(env, recipient);
        assert_eq(parts.masking_key_x, masking_secret.eph_pk.x);
        let (key_share, message) = parts.unmask(masking_secret.secret);
        assert_eq(key_share.unwrap().encode(), hybrid_shared_secret.key_share.encode());
        assert_eq(message, make_encrypted_message());
    }

    #[test]
    unconstrained fn delivers_a_message_without_a_key_share() {
        let (env, recipient) = setup();
        let masking_secret = deliver_without_key_share(env, recipient);

        let parts = delivered_parts(env, recipient);
        assert_eq(parts.masking_key_x, masking_secret.eph_pk.x);
        let (key_share, message) = parts.unmask(masking_secret.secret);
        assert(key_share.is_none());
        assert_eq(message, make_encrypted_message());
    }

    #[test]
    unconstrained fn a_message_with_a_key_share_reveals_no_kem_ciphertext() {
        let (env, recipient) = setup();
        let _ = deliver_with_key_share(env, recipient);

        assert_look_uniformly_random(delivered_parts(env, recipient).masked_key_share);
    }

    #[test]
    unconstrained fn a_message_without_a_key_share_carries_fields_that_look_uniformly_random_in_its_place() {
        let (env, recipient) = setup();
        let _ = deliver_without_key_share(env, recipient);

        assert_look_uniformly_random(delivered_parts(env, recipient).masked_key_share);
    }

    #[test]
    unconstrained fn splits_a_payload_into_its_parts() {
        let payload = [0; OFFCHAIN_MESSAGE_PAYLOAD_LEN].mapi(|i, _| i as Field);

        let parts = split_offchain_message_payload(BoundedVec::from_array(payload)).unwrap();

        assert_eq(parts.masking_key_x, 0);
        assert_eq(parts.masked_key_share, [0; HYBRID_KEY_SHARE_SIZE_IN_FIELDS].mapi(|i, _| 1 + i as Field));
        assert_eq(parts.masked_salt, 1 + HYBRID_KEY_SHARE_SIZE_IN_FIELDS as Field);
        assert_eq(
            parts.ciphertext,
            [0; MESSAGE_CIPHERTEXT_SIZE_IN_FIELDS].mapi(|i, _| (2 + HYBRID_KEY_SHARE_SIZE_IN_FIELDS + i) as Field),
        );
    }

    #[test]
    unconstrained fn does_not_split_a_payload_of_any_other_length() {
        assert(split_offchain_message_payload(BoundedVec::new()).is_none());
        assert(split_offchain_message_payload(BoundedVec::from_array([1; PRIVATE_LOG_CIPHERTEXT_LEN])).is_none());
        assert(
            split_offchain_message_payload(
                BoundedVec::from_array([1; OFFCHAIN_MESSAGE_PAYLOAD_LEN - 1]),
            )
                .is_none(),
        );
    }
}
