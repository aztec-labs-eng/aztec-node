use aztec::{macros::{aztec, AztecConfig}, messages::discovery::do_sync_state_no_op};

mod test;

#[aztec(AztecConfig::new().custom_sync_state(do_sync_state_no_op))]
pub contract SchnorrInitializerlessAccount {
    use aztec::{
        authwit::{
            account::AccountActions,
            auth::{compute_authwit_message_hash, compute_authwit_nullifier},
            entrypoint::app::AppPayload,
        },
        context::PrivateContext,
        facts::{
            custom_type_id, deserialize_payload, FactScope, get_fact_collection, record_non_retractable_fact,
            serialize_payload,
        },
        macros::functions::{allow_phase_change, external, view},
        oracle::{
            auth_witness::get_auth_witness, get_contract_instance::get_contract_instance,
            get_nullifier_membership_witness::get_low_nullifier_membership_witness,
        },
        protocol::{address::AztecAddress, hash::{compute_siloed_nullifier, poseidon2_hash}, traits::Serialize},
    };
    use std::embedded_curve_ops::EmbeddedCurvePoint;

    /// Type of the collection with the account's signing public key.
    ///
    /// There is a single collection of this type.
    ///
    /// ## Facts
    ///
    /// - `PUB_KEY_STORED`: the key was stored.
    ///
    /// ## States
    ///
    /// - **Stored**: the collection has a single `PUB_KEY_STORED` fact, which `constructor` records.
    ///
    /// ## Termination
    ///
    /// The collection is never deleted, since the account always needs the key, and the key never changes.
    ///
    /// ## Scope
    ///
    /// The collection is in the scope of the account itself, which is the only one that uses the key.
    global PUB_KEY_TYPE_ID: Field = custom_type_id("PUB_KEY");

    /// Collection ID of the single collection of type `PUB_KEY_TYPE_ID`.
    global PUB_KEY_COLLECTION_ID: Field = 0;

    /// The key was stored. Its payload is the key's coordinates, and it is not retractable, since the key is checked
    /// against the instance's immutables hash, which no reorg can change.
    global PUB_KEY_STORED: Field = custom_type_id("PUB_KEY_STORED");

    #[external("utility")]
    unconstrained fn constructor(signing_pub_key_x: Field, signing_pub_key_y: Field) {
        let expected = poseidon2_hash([signing_pub_key_x, signing_pub_key_y]);
        let instance = get_contract_instance(self.address);
        assert_eq(
            expected,
            instance.immutables_hash,
            "Public key hash does not match the immutables hash, refusing to store",
        );

        record_non_retractable_fact(
            self.address,
            FactScope::account(self.address),
            PUB_KEY_TYPE_ID,
            PUB_KEY_COLLECTION_ID,
            PUB_KEY_STORED,
            serialize_payload([signing_pub_key_x, signing_pub_key_y]),
        );
    }

    /// Returns the signing public key that `constructor` stored.
    ///
    /// Fails if `constructor` has not been called.
    #[contract_library_method]
    unconstrained fn load_public_key(account: AztecAddress) -> EmbeddedCurvePoint {
        get_fact_collection(
            account,
            FactScope::account(account),
            PUB_KEY_TYPE_ID,
            PUB_KEY_COLLECTION_ID,
        )
            .map(|collection| deserialize_payload(collection.facts.get(0).payload))
            .expect(f"Public key was not stored in the Private eXecution Environment. Please call `constructor` first")
    }

    #[external("private")]
    #[allow_phase_change]
    fn entrypoint(app_payload: AppPayload, fee_payment_method: u8, cancellable: bool) {
        let actions = AccountActions::init(self.context, is_valid_impl);
        actions.entrypoint(app_payload, fee_payment_method, cancellable);
    }

    #[external("private")]
    #[view]
    fn verify_private_authwit(inner_hash: Field) -> Field {
        let actions = AccountActions::init(self.context, is_valid_impl);
        actions.verify_private_authwit(inner_hash)
    }

    #[contract_library_method]
    fn is_valid_impl(context: &mut PrivateContext, outer_hash: Field) -> bool {
        // Safety: The stored public key is checked to match the immutables_hash of this instance
        let public_key = unsafe { load_public_key(context.this_address()) };

        let expected = poseidon2_hash(public_key.serialize());
        let instance = get_contract_instance(context.this_address());

        assert_eq(expected, instance.immutables_hash, "Immutables do not match instance immutables_hash");

        // Safety: The witness is only used as a "magical value" that makes the
        // signature verification below pass.
        let limbs: [Field; 4] = unsafe { get_auth_witness(outer_hash) };
        let signature = (
            std::embedded_curve_ops::EmbeddedCurveScalar::new(limbs[0], limbs[1]),
            std::embedded_curve_ops::EmbeddedCurveScalar::new(limbs[2], limbs[3]),
        );

        schnorr::verify_signature(public_key, signature, outer_hash)
    }

    /// @notice Helper function to check validity of private authwitnesses
    /// @param consumer The address of the consumer of the message
    /// @param message_hash The message hash of the message to check the validity
    /// @return True if the message_hash can be consumed, false otherwise
    #[external("utility")]
    unconstrained fn lookup_validity(consumer: AztecAddress, inner_hash: Field) -> bool {
        let public_key = load_public_key(self.address);

        let message_hash = compute_authwit_message_hash(
            consumer,
            self.context.chain_id(),
            self.context.version(),
            inner_hash,
        );

        let limbs: [Field; 4] = get_auth_witness(message_hash);
        let signature = (
            std::embedded_curve_ops::EmbeddedCurveScalar::new(limbs[0], limbs[1]),
            std::embedded_curve_ops::EmbeddedCurveScalar::new(limbs[2], limbs[3]),
        );
        let pub_key = std::embedded_curve_ops::EmbeddedCurvePoint { x: public_key.x, y: public_key.y };
        let valid_in_private = schnorr::verify_signature(pub_key, signature, message_hash);

        // Compute the nullifier and check if it is spent
        // This will BLINDLY TRUST the oracle, but the oracle is us, and
        // it is not as part of execution of the contract, so we are good.
        let nullifier = compute_authwit_nullifier(self.address, inner_hash);
        let siloed_nullifier = compute_siloed_nullifier(consumer, nullifier);
        let (low_leaf_preimage, _witness) =
            get_low_nullifier_membership_witness(self.context.block_header(), siloed_nullifier);
        let is_spent = low_leaf_preimage.nullifier == siloed_nullifier;

        !is_spent & valid_in_private
    }
}
