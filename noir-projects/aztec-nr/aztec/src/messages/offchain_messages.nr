use crate::{
    keys::{
        ephemeral::generate_positive_ephemeral_key_pair, hybrid_shared_secret::AppSiloedHybridSharedSecret,
        post_quantum::mlkem768::KEM_CIPHERTEXT_SIZE_IN_FIELDS,
    },
    messages::encoding::{MESSAGE_CIPHERTEXT_LEN, SALT_OR_EPH_PK_X_SIZE_IN_FIELDS},
    oracle::{offchain_effect::emit_offchain_effect, random::random},
    utils::array,
};
use crate::protocol::{address::AztecAddress, hash::poseidon2_hash_bytes, traits::ToField};

// The following identifier was copied over to `yarn-project/stdlib/src/tx/offchain_effect.ts`. If you modify it don't
// forget to update it there as well.
pub global OFFCHAIN_MESSAGE_IDENTIFIER: Field =
    comptime { poseidon2_hash_bytes("aztecnr_offchain_message".as_bytes()) };

/// Emits a message that will be delivered offchain rather than through the data availability layer.
///
/// Sends data through an alternative app-specific channel without incurring data availability (DA) costs. After
/// receiving the message, the recipient is expected to call the `offchain_receive` utility function (injected by the
/// `#[aztec]` macro) on the contract that originally emitted the message.
///
/// # Example use case
///
/// A typical use case would be a payment app where the notes and events do not need to be delivered via DA because the
/// payment is considered successful by the recipient once he receives the notes and events offchain. Hence having the
/// guaranteed delivery via DA is not necessary.
///
/// # When not to use
///
/// This function should not be used when an onchain guarantee of successful delivery is required. This is the case
/// when a smart contract (rather than a person) needs to make decisions based on the message. For example, consider a
/// contract that escrows a privately-stored NFT (i.e. an NFT represented by a note) and releases it to a buyer only
/// after receiving a payment in a specific token. Without onchain delivery, the buyer could potentially obtain the NFT
/// without sending the payment token message (the note hash preimage) to the seller, rugging the seller.
///
/// To clarify the above, while the malicious buyer's payment token would still be deducted from their balance, they
/// would obtain the NFT while the seller would be unable to spend the payment token, keeping the payment token note in
/// limbo.
///
/// # Privacy
///
/// All offchain messages have the same length and format, so they don't reveal how `ciphertext` was encrypted (see
/// [`MessageDelivery::offchain`](crate::messages::delivery::MessageDelivery::offchain)).
///
/// # Arguments
///
/// * `ciphertext` - The message to emit, encrypted for `recipient` with
/// [`encrypt_with_ecdh_secret`](crate::messages::encryption::aes128::encrypt_with_ecdh_secret).
/// * `recipient` - The address of the recipient.
pub unconstrained fn deliver_offchain_message_with_ecdh_secret(
    ciphertext: [Field; MESSAGE_CIPHERTEXT_LEN],
    recipient: AztecAddress,
) {
    // The recipient decrypts the ciphertext with their address keys alone, so the message would not need to carry a key
    // share. It carries a random x-coordinate and random fields in place of one, which look like the x-coordinate and
    // masked KEM ciphertext of a key share, so that it cannot be told apart from messages encrypted with a hybrid
    // messaging secret.
    // TODO(F-1029): put the ephemeral public key of the ECDH secret first, in place of a random x-coordinate, and
    // encrypt the ciphertext with a messaging secret derived from that ECDH secret.
    let (_, eph_pk) = generate_positive_ephemeral_key_pair();
    let masked_kem_ciphertext = [0; KEM_CIPHERTEXT_SIZE_IN_FIELDS].map(|_| random());
    emit_offchain_message(eph_pk.x, masked_kem_ciphertext, ciphertext, recipient);
}

/// Variant of [`deliver_offchain_message_with_ecdh_secret`] for a hybrid messaging secret.
///
/// `ciphertext` is encrypted with the messaging secret that derives from `hybrid_shared_secret`.
pub(crate) unconstrained fn deliver_offchain_message_with_hybrid_secret(
    ciphertext: [Field; MESSAGE_CIPHERTEXT_LEN],
    hybrid_shared_secret: AppSiloedHybridSharedSecret,
    recipient: AztecAddress,
) {
    emit_offchain_message(
        hybrid_shared_secret.key_share.eph_pk.x,
        hybrid_shared_secret.masked_kem_ciphertext(),
        ciphertext,
        recipient,
    );
}

unconstrained fn emit_offchain_message(
    eph_pk_x: Field,
    masked_kem_ciphertext: [Field; KEM_CIPHERTEXT_SIZE_IN_FIELDS],
    ciphertext: [Field; MESSAGE_CIPHERTEXT_LEN],
    recipient: AztecAddress,
) {
    emit_offchain_effect([OFFCHAIN_MESSAGE_IDENTIFIER, recipient.to_field()]
        .concat([eph_pk_x])
        .concat(masked_kem_ciphertext)
        .concat(ciphertext));
}

/// Offset of the masked KEM ciphertext in an offchain message's payload.
global MASKED_KEM_CIPHERTEXT_OFFSET: u32 = SALT_OR_EPH_PK_X_SIZE_IN_FIELDS;

/// Offset of the message's ciphertext in an offchain message's payload.
global CIPHERTEXT_OFFSET: u32 = MASKED_KEM_CIPHERTEXT_OFFSET + KEM_CIPHERTEXT_SIZE_IN_FIELDS;

/// Length of an offchain message's payload in fields.
///
/// It holds the key share of a hybrid shared secret, as the x-coordinate of its ephemeral public key and its
/// [masked KEM ciphertext](crate::keys::hybrid_shared_secret::AppSiloedHybridSharedSecret::masked_kem_ciphertext),
/// followed by the message's ciphertext:
///
/// ```text
/// [ eph_pk_x (1) | masked_kem_ciphertext (36) | ciphertext (15) ]
/// ```
///
/// The recipient derives a hybrid messaging secret from the key share only if the ciphertext is encrypted with one: any
/// other message carries random fields in place of a key share, from which no secret derives.
pub global OFFCHAIN_MESSAGE_PAYLOAD_LEN: u32 = CIPHERTEXT_OFFSET + MESSAGE_CIPHERTEXT_LEN;

/// The parts of an offchain message's payload (see [`OFFCHAIN_MESSAGE_PAYLOAD_LEN`]).
pub(crate) struct OffchainMessagePayloadParts {
    /// The x-coordinate of an ephemeral public key whose y-coordinate is positive.
    pub(crate) eph_pk_x: Field,
    pub(crate) masked_kem_ciphertext: [Field; KEM_CIPHERTEXT_SIZE_IN_FIELDS],
    pub(crate) ciphertext: [Field; MESSAGE_CIPHERTEXT_LEN],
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
                eph_pk_x: payload.get(0),
                masked_kem_ciphertext: array::subarray(payload.storage(), MASKED_KEM_CIPHERTEXT_OFFSET),
                ciphertext: array::subarray(payload.storage(), CIPHERTEXT_OFFSET),
            },
        )
    } else {
        Option::none()
    }
}

mod test {
    use crate::keys::{
        hybrid_shared_secret::{create_app_siloed_hybrid_shared_secret, test::assert_reveals_no_kem_ciphertext},
        post_quantum::mlkem768::KEM_CIPHERTEXT_SIZE_IN_FIELDS,
    };
    use crate::messages::encoding::MESSAGE_CIPHERTEXT_LEN;
    use crate::protocol::{address::AztecAddress, traits::FromField};
    use crate::test::helpers::{test_environment::TestEnvironment, txe_oracles::derive_post_quantum_public_key};
    use crate::utils::point::point_from_x_coord_and_sign;
    use super::{
        deliver_offchain_message_with_ecdh_secret, deliver_offchain_message_with_hybrid_secret,
        OFFCHAIN_MESSAGE_PAYLOAD_LEN, split_offchain_message_payload,
    };

    global RECIPIENT: AztecAddress = AztecAddress::from_field(8);

    unconstrained fn make_ciphertext() -> [Field; MESSAGE_CIPHERTEXT_LEN] {
        [0; MESSAGE_CIPHERTEXT_LEN].mapi(|i, _| 100 + i as Field)
    }

    #[test]
    unconstrained fn delivers_a_ciphertext() {
        let env = TestEnvironment::new();

        env.private_context(|_| deliver_offchain_message_with_ecdh_secret(make_ciphertext(), RECIPIENT));

        let messages = env.offchain_messages();
        assert_eq(messages.len(), 1);
        assert_eq(messages.get(0).recipient, RECIPIENT);
        assert_eq(split_offchain_message_payload(messages.get(0).payload).unwrap().ciphertext, make_ciphertext());
    }

    #[test]
    unconstrained fn delivers_a_ciphertext_with_a_valid_x_coordinate() {
        let env = TestEnvironment::new();

        env.private_context(|_| deliver_offchain_message_with_ecdh_secret(make_ciphertext(), RECIPIENT));

        let parts = split_offchain_message_payload(env.offchain_messages().get(0).payload).unwrap();
        assert(point_from_x_coord_and_sign(parts.eph_pk_x, true).is_some());
    }

    // A value that repeated across messages would give away that it is not from a hybrid shared secret.
    #[test]
    unconstrained fn delivers_random_fields_in_place_of_a_key_share_that_differ_with_each_ciphertext() {
        let env = TestEnvironment::new();

        env.private_context(|_| {
            deliver_offchain_message_with_ecdh_secret(make_ciphertext(), RECIPIENT);
            deliver_offchain_message_with_ecdh_secret(make_ciphertext(), RECIPIENT);
        });

        let messages = env.offchain_messages();
        let parts = split_offchain_message_payload(messages.get(0).payload).unwrap();
        let other_parts = split_offchain_message_payload(messages.get(1).payload).unwrap();
        assert(other_parts.eph_pk_x != parts.eph_pk_x);
        for i in 0..KEM_CIPHERTEXT_SIZE_IN_FIELDS {
            assert(other_parts.masked_kem_ciphertext[i] != parts.masked_kem_ciphertext[i]);
        }
    }

    #[test]
    unconstrained fn a_message_with_an_ecdh_secret_reveals_no_kem_ciphertext() {
        let env = TestEnvironment::new();

        env.private_context(|_| deliver_offchain_message_with_ecdh_secret(make_ciphertext(), RECIPIENT));

        assert_reveals_no_kem_ciphertext(
            split_offchain_message_payload(env.offchain_messages().get(0).payload).unwrap().masked_kem_ciphertext,
        );
    }

    #[test]
    unconstrained fn delivers_a_ciphertext_with_a_hybrid_shared_secret() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();
        let public_key = derive_post_quantum_public_key(recipient);

        let hybrid_shared_secret = env.private_context(|context| {
            let hybrid_shared_secret =
                create_app_siloed_hybrid_shared_secret(recipient, public_key, context.this_address());
            deliver_offchain_message_with_hybrid_secret(make_ciphertext(), hybrid_shared_secret, recipient);
            hybrid_shared_secret
        });

        let messages = env.offchain_messages();
        assert_eq(messages.len(), 1);
        assert_eq(messages.get(0).recipient, recipient);

        let parts = split_offchain_message_payload(messages.get(0).payload).unwrap();
        assert_eq(parts.eph_pk_x, hybrid_shared_secret.key_share.eph_pk.x);
        assert_eq(parts.masked_kem_ciphertext, hybrid_shared_secret.masked_kem_ciphertext());
        assert_eq(parts.ciphertext, make_ciphertext());
    }

    #[test]
    unconstrained fn splits_a_payload_into_its_parts() {
        let payload = [0; OFFCHAIN_MESSAGE_PAYLOAD_LEN].mapi(|i, _| i as Field);

        let parts = split_offchain_message_payload(BoundedVec::from_array(payload)).unwrap();

        assert_eq(parts.eph_pk_x, 0);
        assert_eq(parts.masked_kem_ciphertext, [0; KEM_CIPHERTEXT_SIZE_IN_FIELDS].mapi(|i, _| 1 + i as Field));
        assert_eq(
            parts.ciphertext,
            [0; MESSAGE_CIPHERTEXT_LEN].mapi(|i, _| (1 + KEM_CIPHERTEXT_SIZE_IN_FIELDS + i) as Field),
        );
    }

    #[test]
    unconstrained fn does_not_split_a_payload_of_any_other_length() {
        assert(split_offchain_message_payload(BoundedVec::new()).is_none());
        assert(split_offchain_message_payload(BoundedVec::from_array([1; MESSAGE_CIPHERTEXT_LEN])).is_none());
        assert(
            split_offchain_message_payload(
                BoundedVec::from_array([1; OFFCHAIN_MESSAGE_PAYLOAD_LEN - 1]),
            )
                .is_none(),
        );
    }
}
