use crate::interactive_handshake_message::InteractiveHandshakeMessage;
use aztec::{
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
/// the sender asserts that the recipient received the ephemeral key correctly and will be able to receive messages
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
    /// The message from which the recipient discovers the handshake, created with
    /// [`HandshakeRegistry::create_interactive_handshake_message`].
    pub interactive_handshake_message: InteractiveHandshakeMessage,
    /// The schnorr signature over the handshake message: its response scalar `s` and challenge `e`.
    pub signature: (EmbeddedCurveScalar, EmbeddedCurveScalar),
}

impl RecipientSignature {
    /// Verifies that `recipient` authorized a handshake using ephemeral key `eph_pk.x` on this chain, along with its
    /// interactive handshake message.
    ///
    /// # Panics
    /// If the returned public keys do not derive `recipient`'s address, `mspk_x` is not on the curve, the signing
    /// key does not match the address-committed `mspk_m_hash`, or the signature does not verify. Note that an
    /// off-curve `ivpk_m` fails inside the embedded-curve addition in [`AztecAddress::compute`] rather than with
    /// this method's error messages.
    pub fn verify(
        self,
        recipient: AztecAddress,
        chain_id: Field,
        version: Field,
        registry: AztecAddress,
        eph_pk_x: Field,
    ) {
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
        // recomputed message can only come from the recipient. The message commits to the ephemeral key, the chain
        // context and the interactive handshake message, along with its expiration timestamp.
        let message = poseidon2_hash_with_separator(
            [chain_id, version, registry.to_field(), eph_pk_x].concat(self.interactive_handshake_message.serialize()),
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
    // `[chain_id, version, registry, eph_pk_x, ...interactive_handshake_message]`.
    unconstrained fn interactive_handshake_fixture() -> (RecipientSignature, AztecAddress, Field, Field, AztecAddress, Field) {
        let public_keys = PublicKeys {
            npk_m_hash: 0x11db5a83997eb9b8ea8c921a210549638936a39dc2620cb745a28419cb115bea,
            ivpk_m: IvpkM {
                inner: EmbeddedCurvePoint {
                    x: 0x116f987cb9445ca1fcef4076b696369dbbd1e9d5f6abe7b7c59b860cd711594b,
                    y: 0x0266f44a3f0eea78d0900fab6be968dcb637b83ddc7c0e6750e4ffe7c9882d28,
                },
            },
            ovpk_m_hash: 0x0aa7fb38c6156752bcd86b4defd8b93ccad1eb99a79779ef0b7d8964f21b481d,
            tpk_m_hash: 0x2c4cc0b3e7c1f96ab1b0f84711028da2d79e0a5452757c4e2e6e300194802d88,
            mspk_m_hash: 0x0b282264eac5487e5952d6b02b135bb2f68b3cfc492d4380d13192fae3ea6cce,
            fbpk_m_hash: 0x0cf376b4bae218ccb31f1208467ccbd080e3ce551013c14f3eea9b277dbaf955,
        };
        let response = RecipientSignature {
            public_keys,
            partial_address: PartialAddress::from_field(0x0fedcba987654321),
            mspk_x: 0x09b33440c5470501bc85bcce8e71b26c23fa6c7c4c684b36e6a395c553b76550,
            mspk_y_is_positive: true,
            // The expiration timestamp, the raw tag and the ciphertext.
            interactive_handshake_message: InteractiveHandshakeMessage::deserialize([
                1800000000, 0x1357, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
            ]),
            signature: (
                EmbeddedCurveScalar { lo: 0x23c2e5ee78a2529fe5e9fd4ca4de4c93, hi: 0x00fc0a82495a463ad35b53e887e5968f },
                EmbeddedCurveScalar { lo: 0xa612d50f7f6326d35e1a7235ca02d6f9, hi: 0x2cc98dbc5cbf907ad5778b267c0649bf },
            ),
        };
        let recipient = AztecAddress::from_field(
            0x0ddb136fbd0bef6d99b71e141f9962215f39c870f613df60c34b3af31a5d8fbe,
        );
        let chain_id = 0x7a69;
        let version = 1;
        let registry = AztecAddress::from_field(0x0abcabcabcabcabc);
        let eph_pk_x = 0x2468ace2468ace;
        (response, recipient, chain_id, version, registry, eph_pk_x)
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
        let (response, recipient, chain_id, version, registry, eph_pk_x) = interactive_handshake_fixture();
        response.verify(recipient, chain_id, version, registry, eph_pk_x);
    }

    #[test(should_fail_with = "handshake public keys do not match recipient")]
    unconstrained fn interactive_signature_rejects_wrong_recipient() {
        let (response, recipient, chain_id, version, registry, eph_pk_x) = interactive_handshake_fixture();
        let wrong_recipient = AztecAddress::from_field(recipient.to_field() + 1);
        response.verify(wrong_recipient, chain_id, version, registry, eph_pk_x);
    }

    #[test(should_fail_with = "handshake signature key does not match recipient")]
    unconstrained fn interactive_signature_rejects_wrong_signing_key() {
        let (mut response, recipient, chain_id, version, registry, eph_pk_x) = interactive_handshake_fixture();
        // x = 1 is the generator's x-coordinate: a valid curve point, but not the recipient's signing key.
        response.mspk_x = 1;
        response.verify(recipient, chain_id, version, registry, eph_pk_x);
    }

    #[test(should_fail_with = "mspk_x is not a valid curve x-coordinate")]
    unconstrained fn interactive_signature_rejects_off_curve_signing_key() {
        let (mut response, recipient, chain_id, version, registry, eph_pk_x) = interactive_handshake_fixture();
        // x = 3 is a non-residue for the curve, so no point has this x-coordinate.
        response.mspk_x = 3;
        response.verify(recipient, chain_id, version, registry, eph_pk_x);
    }

    #[test(should_fail_with = "invalid recipient handshake signature")]
    unconstrained fn interactive_signature_rejects_tampered_signature() {
        let (mut response, recipient, chain_id, version, registry, eph_pk_x) = interactive_handshake_fixture();
        response.signature.0.lo += 1;
        response.verify(recipient, chain_id, version, registry, eph_pk_x);
    }

    #[test(should_fail_with = "invalid recipient handshake signature")]
    unconstrained fn interactive_signature_rejects_wrong_eph_pk() {
        let (response, recipient, chain_id, version, registry, eph_pk_x) = interactive_handshake_fixture();
        response.verify(recipient, chain_id, version, registry, eph_pk_x + 1);
    }

    #[test(should_fail_with = "invalid recipient handshake signature")]
    unconstrained fn interactive_signature_rejects_tampered_expiration_timestamp() {
        let (mut response, recipient, chain_id, version, registry, eph_pk_x) = interactive_handshake_fixture();
        response.interactive_handshake_message = with_tampered_field(response.interactive_handshake_message, 0);
        response.verify(recipient, chain_id, version, registry, eph_pk_x);
    }

    #[test(should_fail_with = "invalid recipient handshake signature")]
    unconstrained fn interactive_signature_rejects_tampered_interactive_handshake_message_tag() {
        let (mut response, recipient, chain_id, version, registry, eph_pk_x) = interactive_handshake_fixture();
        response.interactive_handshake_message = with_tampered_field(response.interactive_handshake_message, 1);
        response.verify(recipient, chain_id, version, registry, eph_pk_x);
    }

    #[test(should_fail_with = "invalid recipient handshake signature")]
    unconstrained fn interactive_signature_rejects_tampered_interactive_handshake_message_ciphertext() {
        let (mut response, recipient, chain_id, version, registry, eph_pk_x) = interactive_handshake_fixture();
        response.interactive_handshake_message = with_tampered_field(
            response.interactive_handshake_message,
            <InteractiveHandshakeMessage as Serialize>::N - 1,
        );
        response.verify(recipient, chain_id, version, registry, eph_pk_x);
    }

    #[test(should_fail_with = "invalid recipient handshake signature")]
    unconstrained fn interactive_signature_rejects_wrong_registry() {
        let (response, recipient, chain_id, version, registry, eph_pk_x) = interactive_handshake_fixture();
        let wrong_registry = AztecAddress::from_field(registry.to_field() + 1);
        response.verify(recipient, chain_id, version, wrong_registry, eph_pk_x);
    }

    #[test(should_fail_with = "invalid recipient handshake signature")]
    unconstrained fn interactive_signature_rejects_wrong_chain_context() {
        let (response, recipient, chain_id, version, registry, eph_pk_x) = interactive_handshake_fixture();
        response.verify(recipient, chain_id + 1, version, registry, eph_pk_x);
    }
}
