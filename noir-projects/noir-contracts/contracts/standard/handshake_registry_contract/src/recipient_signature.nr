use crate::interactive_handshake_message::InteractiveHandshakeMessage;
use aztec::{
    messages::delivery::handshake::INTERACTIVE_HANDSHAKE_REQUEST_KIND,
    oracle::resolve_custom_request::resolve_custom_request,
    protocol::{
        address::{AztecAddress, PartialAddress},
        constants::DOM_SEP__INTERACTIVE_HANDSHAKE_SIGNATURE,
        hash::poseidon2_hash_with_separator,
        public_keys::{hash_public_key, PublicKeys},
        traits::{Deserialize, Serialize, ToField},
    },
    utils::point::point_from_x_coord_and_sign,
};
use std::embedded_curve_ops::EmbeddedCurveScalar;

/// The recipient's signed authorization for an interactive handshake.
///
/// Returned by the interactive-handshake
/// [`resolve_custom_request`](aztec::oracle::resolve_custom_request::resolve_custom_request) oracle call. It is how
/// the sender asserts that the recipient agreed to the handshake's shared secret and will be able to receive messages
/// properly, and it carries everything needed to verify that in-circuit.
#[derive(Deserialize)]
pub struct RecipientSignature {
    /// The recipient's master public keys. With `partial_address` they derive the recipient's address, which is how
    /// [`verify`][Self::verify] binds them to `recipient`.
    pub public_keys: PublicKeys,
    /// The recipient's partial address, combined with `public_keys` to reproduce the recipient's address.
    pub partial_address: PartialAddress,
    /// The x-coordinate of the recipient's master message-signing public key. `PublicKeys` exposes this key only as
    /// its `mspk_m_hash`, so the point travels separately and is reconstructed on-curve, then tied back to that hash.
    pub mspk_x: Field,
    /// Whether that key's y-coordinate is positive, used to pick the correct y when reconstructing the point from
    /// `mspk_x`.
    pub mspk_y_is_positive: bool,
    /// The shared secret of the handshake, which the sender's and the recipient's wallets agreed on.
    pub shared_secret: Field,
    /// The message from which the recipient discovers the handshake, created with
    /// [`create_interactive_handshake_message`](crate::HandshakeRegistry::create_interactive_handshake_message).
    pub interactive_handshake_message: InteractiveHandshakeMessage,
    /// The schnorr signature over the handshake message: its response scalar `s` and challenge `e`.
    pub signature: (EmbeddedCurveScalar, EmbeddedCurveScalar),
}

impl RecipientSignature {
    /// Requests `recipient`'s authorization of an interactive handshake on the chain `chain_id` and `version`.
    ///
    /// Fetches the recipient's response through a
    /// [`resolve_custom_request`](aztec::oracle::resolve_custom_request::resolve_custom_request) oracle call. The
    /// request payload carries `recipient` plus the chain context: it doesn't carry `sender`, so the recipient
    /// authorizes the handshake without learning who initiated it.
    ///
    /// The response is unverified: [`verify`][Self::verify] constrains it.
    pub unconstrained fn request(recipient: AztecAddress, chain_id: Field, version: Field) -> Self {
        RecipientSignature::deserialize(resolve_custom_request(
            INTERACTIVE_HANDSHAKE_REQUEST_KIND,
            [recipient.to_field(), chain_id, version],
        ))
    }

    /// Verifies that `recipient` authorized a handshake with `shared_secret` on this chain, along with its interactive
    /// handshake message.
    ///
    /// # Panics
    /// If the returned public keys do not derive `recipient`'s address, `mspk_x` is not on the curve, the signing
    /// key does not match the address-committed `mspk_m_hash`, or the signature does not verify. Note that an
    /// off-curve `ivpk_m` fails inside the embedded-curve addition in [`AztecAddress::compute`] rather than with
    /// this method's error messages.
    pub fn verify(self, recipient: AztecAddress, chain_id: Field, version: Field, registry: AztecAddress) {
        // Bind the returned keys to the recipient's address.
        assert_eq(
            recipient,
            AztecAddress::compute(self.public_keys, self.partial_address),
            "handshake public keys do not match recipient",
        );

        // Reconstruct the signing key on-curve and tie it to the authenticated hash.
        let mspk = point_from_x_coord_and_sign(self.mspk_x, self.mspk_y_is_positive).expect(
            f"mspk_x is not a valid curve x-coordinate",
        );
        assert(
            hash_public_key(mspk) == self.public_keys.mspk_m_hash,
            "handshake signature key does not match recipient",
        );

        // At this point `mspk` is proven to be the recipient's message-signing key, so a valid signature over the
        // recomputed message can only come from the recipient. The message commits to the chain context, the shared
        // secret and the interactive handshake message, along with its expiration timestamp.
        let message = poseidon2_hash_with_separator(
            [chain_id, version, registry.to_field(), self.shared_secret].concat(self
                .interactive_handshake_message
                .serialize()),
            DOM_SEP__INTERACTIVE_HANDSHAKE_SIGNATURE,
        );
        assert(schnorr::verify_signature(mspk, self.signature, message), "invalid recipient handshake signature");
    }
}

mod test {
    use crate::interactive_handshake_message::InteractiveHandshakeMessage;
    use super::RecipientSignature;
    use aztec::protocol::{
        address::{AztecAddress, PartialAddress},
        point::EmbeddedCurvePoint,
        public_keys::{IvpkM, PublicKeys},
        traits::{Deserialize, FromField, Serialize, ToField},
    };
    use std::embedded_curve_ops::EmbeddedCurveScalar;

    // A real interactive-handshake response fixture generated offline: recipient keys, partial address,
    // message-signing key, and a genuine schnorr signature over
    // `[chain_id, version, registry, shared_secret, ...interactive_handshake_message]`.
    unconstrained fn interactive_handshake_fixture() -> (RecipientSignature, AztecAddress, Field, Field, AztecAddress) {
        let public_keys = PublicKeys {
            npk_m_hash: 0x29f81122a21c4593fb257b208087d95a5ed85ce564b792a5a620fee8e19bbf98,
            ivpk_m: IvpkM {
                inner: EmbeddedCurvePoint {
                    x: 0x0ab77438de3d9df95613d88cfc024561ff18958029f7fef1aabd06816d6c145a,
                    y: 0x23334c3b5e634a576b45433f3a8bf1bdd4cf2b978083ff3c890e38a710c75300,
                },
            },
            ovpk_m_hash: 0x126710def68892d9dba64d557f7cf6d7bc06ad9a2b11f96b91b00c00d046b499,
            tpk_m_hash: 0x0af20144a4bac5c12222cdc470db92a957cd6d9ee5343dd4398e37f6a28f9a2c,
            mspk_m_hash: 0x04a1ed5bc85176cadac097da24de1e30512f38f6d8e095d593de3a352d120d37,
            fbpk_m_hash: 0x053d208cacf26aaa0b6130ff98ef35b54188f32665e54e58c86cd8f8d937450e,
        };
        let response = RecipientSignature {
            public_keys,
            partial_address: PartialAddress::from_field(0x0fedcba987654321),
            mspk_x: 0x2fca5e51665b6f31b9a64ca8444ee660592099b4a8089debf424ae99ca8eed48,
            mspk_y_is_positive: false,
            shared_secret: 0x2468ace2468ace,
            // The expiration timestamp, the raw tag and the ciphertext.
            interactive_handshake_message: InteractiveHandshakeMessage::deserialize([
                1800000000, 0x1357, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
            ]),
            signature: (
                EmbeddedCurveScalar { lo: 0x6f57abaf225372a77cb5f7904f0bafad, hi: 0x07febb5b1e5f306b91bf849f4edfca12 },
                EmbeddedCurveScalar { lo: 0x1296fbc6f8c42c89d1569055e5d5caf2, hi: 0x03549023de959ee638bc1882d717cef3 },
            ),
        };
        let recipient = AztecAddress::from_field(
            0x2d319e5410915b0c83680466c4a3a6136096ed243f3df9b49d597ad418a0cf6f,
        );
        let chain_id = 0x7a69;
        let version = 1;
        let registry = AztecAddress::from_field(0x0abcabcabcabcabc);
        (response, recipient, chain_id, version, registry)
    }

    unconstrained fn with_tampered_field(
        message: InteractiveHandshakeMessage,
        field_index: u32,
    ) -> InteractiveHandshakeMessage {
        let mut fields: [Field; <InteractiveHandshakeMessage as Serialize>::N] = message.serialize();
        fields[field_index] += 1;
        InteractiveHandshakeMessage::deserialize(fields)
    }

    #[test]
    unconstrained fn interactive_signature_verifies_valid_fixture() {
        let (response, recipient, chain_id, version, registry) = interactive_handshake_fixture();
        response.verify(recipient, chain_id, version, registry);
    }

    #[test(should_fail_with = "handshake public keys do not match recipient")]
    unconstrained fn interactive_signature_rejects_wrong_recipient() {
        let (response, recipient, chain_id, version, registry) = interactive_handshake_fixture();
        let wrong_recipient = AztecAddress::from_field(recipient.to_field() + 1);
        response.verify(wrong_recipient, chain_id, version, registry);
    }

    #[test(should_fail_with = "handshake signature key does not match recipient")]
    unconstrained fn interactive_signature_rejects_wrong_signing_key() {
        let (mut response, recipient, chain_id, version, registry) = interactive_handshake_fixture();
        // x = 1 is the generator's x-coordinate: a valid curve point, but not the recipient's signing key.
        response.mspk_x = 1;
        response.verify(recipient, chain_id, version, registry);
    }

    #[test(should_fail_with = "mspk_x is not a valid curve x-coordinate")]
    unconstrained fn interactive_signature_rejects_off_curve_signing_key() {
        let (mut response, recipient, chain_id, version, registry) = interactive_handshake_fixture();
        // x = 3 is a non-residue for the curve, so no point has this x-coordinate.
        response.mspk_x = 3;
        response.verify(recipient, chain_id, version, registry);
    }

    #[test(should_fail_with = "invalid recipient handshake signature")]
    unconstrained fn interactive_signature_rejects_tampered_signature() {
        let (mut response, recipient, chain_id, version, registry) = interactive_handshake_fixture();
        response.signature.0.lo += 1;
        response.verify(recipient, chain_id, version, registry);
    }

    #[test(should_fail_with = "invalid recipient handshake signature")]
    unconstrained fn interactive_signature_rejects_tampered_shared_secret() {
        let (mut response, recipient, chain_id, version, registry) = interactive_handshake_fixture();
        response.shared_secret += 1;
        response.verify(recipient, chain_id, version, registry);
    }

    #[test(should_fail_with = "invalid recipient handshake signature")]
    unconstrained fn interactive_signature_rejects_tampered_expiration_timestamp() {
        let (mut response, recipient, chain_id, version, registry) = interactive_handshake_fixture();
        response.interactive_handshake_message = with_tampered_field(response.interactive_handshake_message, 0);
        response.verify(recipient, chain_id, version, registry);
    }

    #[test(should_fail_with = "invalid recipient handshake signature")]
    unconstrained fn interactive_signature_rejects_tampered_interactive_handshake_message_tag() {
        let (mut response, recipient, chain_id, version, registry) = interactive_handshake_fixture();
        response.interactive_handshake_message = with_tampered_field(response.interactive_handshake_message, 1);
        response.verify(recipient, chain_id, version, registry);
    }

    #[test(should_fail_with = "invalid recipient handshake signature")]
    unconstrained fn interactive_signature_rejects_tampered_interactive_handshake_message_ciphertext() {
        let (mut response, recipient, chain_id, version, registry) = interactive_handshake_fixture();
        response.interactive_handshake_message = with_tampered_field(
            response.interactive_handshake_message,
            <InteractiveHandshakeMessage as Serialize>::N - 1,
        );
        response.verify(recipient, chain_id, version, registry);
    }

    #[test(should_fail_with = "invalid recipient handshake signature")]
    unconstrained fn interactive_signature_rejects_wrong_registry() {
        let (response, recipient, chain_id, version, registry) = interactive_handshake_fixture();
        let wrong_registry = AztecAddress::from_field(registry.to_field() + 1);
        response.verify(recipient, chain_id, version, wrong_registry);
    }

    #[test(should_fail_with = "invalid recipient handshake signature")]
    unconstrained fn interactive_signature_rejects_wrong_chain_context() {
        let (response, recipient, chain_id, version, registry) = interactive_handshake_fixture();
        response.verify(recipient, chain_id + 1, version, registry);
    }
}
