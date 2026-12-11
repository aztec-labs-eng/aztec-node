use aztec::macros::aztec;
mod handshake_note;
mod handshake_secret;
mod interactive_handshake_message;
mod non_interactive_handshake_message;
mod post_quantum_non_interactive_handshake_message;
mod recipient_signature;
mod sync;
mod test;

use sync::handshake_registry_sync;

/// Registry for the message-delivery handshake protocol.
///
/// The registry establishes handshake secrets between a sender and a recipient. The handshake secrets never leaves the
/// registry: contracts are only given app-siloed secrets, via [`HandshakeRegistry::non_interactive_handshake`],
/// [`HandshakeRegistry::post_quantum_non_interactive_handshake`] and [`HandshakeRegistry::interactive_handshake`] (when
/// establishing a handshake), [`HandshakeRegistry::get_outgoing_handshakes`] (for the ones a sender established) and
/// [`HandshakeRegistry::get_incoming_handshakes`] (for the ones a recipient discovered).
/// [`HandshakeRegistry::validate_handshake_for_constrained_delivery`] checks app-siloed secrets against an existing
/// handshake.
///
/// Handshakes cannot be revoked: once created they remain valid forever.
///
/// A handshake can be established three ways: [`HandshakeRegistry::non_interactive_handshake`], where the sender acts
/// alone and the handshake secret derives from an ECDH exchange,
/// [`HandshakeRegistry::post_quantum_non_interactive_handshake`], where the sender acts alone and the handshake secret
/// derives from a hybrid shared secret, and [`HandshakeRegistry::interactive_handshake`], where the handshake secret
/// derives from a shared secret that the recipient signs at establishment time. All of them store the same note for the
/// sender to use during message delivery. Non-interactive handshakes are less private, and post-quantum non-interactive
/// handshakes, unlike the other two, do not support constrained delivery. The note records which way the handshake was
/// established and what it guarantees, in [`HandshakeDetails`], and the recipient records the same details when they
/// discover the handshake. [`HandshakeRegistry::get_outgoing_handshakes`] and
/// [`HandshakeRegistry::get_incoming_handshakes`] return them.
///
/// Each handshake secret can be established only once: storing a handshake emits its
/// [nullifier](crate::handshake_secret::compute_handshake_secret_nullifier), so a transaction that stores
/// the same handshake secret again is invalid.
#[aztec(::aztec::macros::AztecConfig::new().custom_sync_state(crate::handshake_registry_sync))]
pub contract HandshakeRegistry {
    use crate::{
        handshake_note::{find_handshake_secret, HandshakeNote},
        handshake_secret::{
            compute_handshake_pre_messaging_secret, compute_handshake_secret_nullifier,
            compute_interactive_handshake_secret,
        },
        interactive_handshake_message::InteractiveHandshakeMessage,
        non_interactive_handshake_message::NonInteractiveHandshakeMessage,
        post_quantum_non_interactive_handshake_message::create_post_quantum_non_interactive_handshake,
        recipient_signature::RecipientSignature,
        sync::discovered_handshakes::get_all_discovered_handshakes,
    };
    use aztec::{
        keys::{
            ecdh_shared_secret::{compute_app_siloed_shared_secret_from_point, derive_ecdh_shared_secret},
            ephemeral::generate_positive_ephemeral_key_pair,
            getters::get_public_keys,
        },
        macros::{functions::{external, internal}, storage::storage},
        messages::delivery::{
            handshake::{
                AppSiloedHandshakeSecrets, HandshakeDetails, HandshakePage, IncomingHandshake, MAX_HANDSHAKES_PER_PAGE,
                OutgoingHandshake,
            },
            MessageDelivery,
        },
        note::{
            constants::MAX_NOTES_PER_PAGE,
            note_getter_options::{NoteGetterOptions, SortOrder},
            note_interface::NoteProperties,
            note_viewer_options::NoteViewerOptions,
        },
        oracle::{random::random, resolve_custom_request::resolve_custom_request},
        protocol::{address::AztecAddress, hash::sha256_to_field, traits::{Deserialize, ToField}},
        state_vars::{Map, Owned, PrivateSet},
        utils::comparison::Comparator,
    };
    use std::embedded_curve_ops::EmbeddedCurvePoint;

    /// Request kind the registry passes to
    /// [`resolve_custom_request`](aztec::oracle::resolve_custom_request::resolve_custom_request) to obtain a
    /// recipient's interactive-handshake signature.
    global INTERACTIVE_HANDSHAKE_REQUEST_KIND: Field = sha256_to_field(
        "HANDSHAKE_REGISTRY::INTERACTIVE_HANDSHAKE_REQUEST".as_bytes(),
    );

    #[storage]
    struct Storage<Context> {
        /// The [`HandshakeNote`]s of each `(recipient, sender)` pair, owned by the sender.
        handshakes: Map<AztecAddress, Owned<PrivateSet<HandshakeNote, Context>, Context>, Context>,
    }

    /// Performs a non-interactive handshake from `sender` to `recipient`.
    ///
    /// Returns the [app-siloed handshake secrets][AppSiloedHandshakeSecrets] for the calling contract. The recipient
    /// does not participate: they discover the handshake later from the [`NonInteractiveHandshakeMessage`] emitted
    /// here. [`HandshakeRegistry::interactive_handshake`] is the variant the recipient signs.
    ///
    /// ## Privacy
    ///
    /// Anyone who knows `recipient`'s address can tell that the transaction establishes a handshake with them, though
    /// not who `sender` is: the recipient finds the message by a tag derived from their address alone, which anyone can
    /// compute. They can also tell that the handshake is not post-quantum. An
    /// [interactive handshake][`HandshakeRegistry::interactive_handshake`] reveals neither.
    ///
    /// ## Panics
    ///
    /// If `recipient` is not a valid curve point, or if the transaction has no access to `sender`'s keys.
    #[external("private")]
    fn non_interactive_handshake(sender: AztecAddress, recipient: AztecAddress) -> AppSiloedHandshakeSecrets {
        let (eph_pk, handshake_secret) = self.internal._generate_handshake_secret(recipient);

        NonInteractiveHandshakeMessage::new(recipient, eph_pk.x, self.context.this_address()).emit(self.context);

        self.internal._store(sender, recipient, handshake_secret, HandshakeDetails::non_interactive())
    }

    /// Performs a post-quantum non-interactive handshake from `sender` to `recipient`.
    ///
    /// Returns the [app-siloed handshake secrets][AppSiloedHandshakeSecrets] for the calling contract. Like
    /// [`HandshakeRegistry::non_interactive_handshake`], but the handshake secret derives from a hybrid shared secret
    /// with the recipient (see [`create_app_siloed_hybrid_shared_secret`](
    /// aztec::keys::hybrid_shared_secret::create_app_siloed_hybrid_shared_secret)), so it stays private even to someone
    /// able to break `sender`'s or `recipient`'s address key, for example with a quantum computer. The recipient does
    /// not participate: they discover the handshake later from the [`PostQuantumNonInteractiveHandshakeMessage`](
    /// crate::post_quantum_non_interactive_handshake_message::PostQuantumNonInteractiveHandshakeMessage) emitted here.
    ///
    /// The handshake does not support constrained delivery.
    ///
    /// ## Privacy
    ///
    /// As with [`HandshakeRegistry::non_interactive_handshake`], anyone who knows `recipient`'s address can tell that
    /// the transaction establishes a handshake with them, though not who `sender` is. They can also tell that the
    /// handshake is post-quantum.
    ///
    /// ## Panics
    ///
    /// If `recipient` is not a valid curve point or has not registered a post-quantum public key, or if the
    /// transaction has no access to `sender`'s keys.
    #[external("private")]
    fn post_quantum_non_interactive_handshake(
        sender: AztecAddress,
        recipient: AztecAddress,
    ) -> AppSiloedHandshakeSecrets {
        // Safety: the handshake does not support constrained delivery, so nothing relies on the handshake secret nor
        // the message being correct: a malicious sender only keeps the recipient from discovering the handshake.
        let (message, handshake_secret) =
            unsafe { create_post_quantum_non_interactive_handshake(recipient, self.context.this_address()) };

        message.emit(self.context);

        self.internal._store(sender, recipient, handshake_secret, HandshakeDetails::post_quantum_non_interactive())
    }

    /// Performs an interactive handshake from `sender` to `recipient`.
    ///
    /// Returns the [app-siloed handshake secrets][AppSiloedHandshakeSecrets] for the calling contract. Like
    /// [`HandshakeRegistry::non_interactive_handshake`], but the handshake secret derives from a shared secret that the
    /// recipient signed, without learning who initiated the handshake. They also sign a message that the sender emits,
    /// from which they later discover the handshake.
    ///
    /// ## Privacy
    ///
    /// Unlike a [non-interactive handshake][`HandshakeRegistry::non_interactive_handshake`], the transaction does not
    /// reveal to others that it establishes a handshake with `recipient`.
    ///
    /// ## Panics
    ///
    /// If `recipient` is not a valid address, if the recipient's signature does not verify, or if the transaction has
    /// no access to `sender`'s keys. A transaction that stores a handshake with a shared secret that was already stored
    /// for `recipient` is invalid.
    #[external("private")]
    fn interactive_handshake(sender: AztecAddress, recipient: AztecAddress) -> AppSiloedHandshakeSecrets {
        let recipient_signature = self.internal._request_and_verify_signature(recipient);

        recipient_signature.interactive_handshake_message.emit(self.context);

        self.internal._store(
            sender,
            recipient,
            compute_interactive_handshake_secret(recipient_signature.shared_secret, recipient),
            HandshakeDetails::interactive(),
        )
    }

    /// Asserts that `secrets` belong to a handshake supporting constrained delivery.
    ///
    /// The handshake must be one stored from `sender` to `recipient`, and `secrets` its app-siloed secrets for the
    /// caller (`msg_sender()`).
    ///
    /// Apps that receive handshake secrets from an untrusted source call this once to validate those secrets
    /// against the registry before delivering messages with them under constrained delivery.
    ///
    /// ## Panics
    ///
    /// If no handshake stored for `(sender, recipient)` silos to `secrets` under the calling contract's address and
    /// supports constrained delivery.
    #[external("private")]
    fn validate_handshake_for_constrained_delivery(
        sender: AztecAddress,
        recipient: AztecAddress,
        secrets: AppSiloedHandshakeSecrets,
    ) {
        let caller = self.msg_sender();
        let handshakes = self.storage.handshakes.at(recipient).at(sender);

        // The caller wants to validate that there is a handshake that yields app-siloed `secrets`, but the handshakes
        // are stored as raw secrets, so we can't simply search if any match. Instead, we perform an unconstrained query
        // first in which we check all stored handshakes to find a matching one, and if there is one we then prove its
        // existence.

        // Safety: the handshake secret is a hint we use to search for an existing note below, which is then asserted
        // to app-silo into the provided secrets.
        let handshake_secret =
            unsafe { find_handshake_secret(handshakes.storage_slot, handshakes.owner, caller, secrets) };
        assert(handshake_secret.is_some(), "no matching handshake");

        let notes = handshakes.get_notes(NoteGetterOptions::new()
            .select(HandshakeNote::properties().handshake_secret, Comparator.EQ, handshake_secret.unwrap_unchecked())
            .set_limit(1));
        assert(notes.len() != 0, "no matching handshake");

        let note = notes.get(0).note;
        assert_eq(note.app_siloed_secrets_for(caller), secrets, "no matching handshake");
        assert(note.details().supports_constrained_delivery(), "the handshake does not support constrained delivery");
    }

    /// Returns a page of `sender`'s handshakes with `recipient`, newest first.
    ///
    /// These are the handshakes `sender` can deliver messages to `recipient` with.
    /// [`HandshakeRegistry::get_incoming_handshakes`] returns those `recipient` searches for messages with.
    ///
    /// The handshakes are ordered by the number of the anchor block of the transaction that stored each, and those
    /// with the same anchor block in no particular order. The page holds up to [`MAX_HANDSHAKES_PER_PAGE`] of them,
    /// starting at position `page_offset` in that order.
    ///
    /// `total_count` is the number of handshakes from `sender` to `recipient`, so more remain after the page while
    /// `page_offset` plus the number of items is less than it. A `page_offset` past the last handshake returns no
    /// items and a `total_count` of `page_offset`.
    ///
    /// As with every function here, the secrets are siloed to the caller. Contracts that need a constrained proof that
    /// some app-siloed secrets match a stored handshake call
    /// [`HandshakeRegistry::validate_handshake_for_constrained_delivery`].
    #[external("utility")]
    unconstrained fn get_outgoing_handshakes(
        sender: AztecAddress,
        recipient: AztecAddress,
        page_offset: u32,
    ) -> HandshakePage<OutgoingHandshake> {
        let caller = self.msg_sender();
        let handshakes = self.storage.handshakes.at(recipient).at(sender);

        let mut items = BoundedVec::new();
        // The number of handshakes read from `page_offset` on: the first `MAX_HANDSHAKES_PER_PAGE` fill the page, and
        // the rest are only counted.
        let mut read: u32 = 0;
        let mut has_more = true;
        while has_more {
            let notes = handshakes.view_notes(NoteViewerOptions::new()
                .sort(HandshakeNote::properties().anchor_block_number, SortOrder.DESC)
                .set_offset(page_offset + read));
            for i in 0..notes.len() {
                if items.len() < MAX_HANDSHAKES_PER_PAGE {
                    let note = notes.get(i);
                    items.push(
                        OutgoingHandshake { secrets: note.app_siloed_secrets_for(caller), details: note.details() },
                    );
                }
            }
            read += notes.len();
            has_more = notes.len() == MAX_NOTES_PER_PAGE;
        }

        HandshakePage { items, total_count: page_offset + read }
    }

    /// Creates the message from which `recipient` discovers an interactive handshake they are about to sign.
    ///
    /// `recipient` signs the message along with `shared_secret`, the shared secret of the handshake. The sender emits
    /// it when they establish the handshake, and `recipient` later discovers the handshake from it.
    ///
    /// `index` and `expiration_timestamp` must come from a tagging index reservation that `recipient`'s wallet made in
    /// PXE for this contract. Each reservation must be used for a single message: see
    /// [`InteractiveHandshakeMessage::new`].
    #[external("utility")]
    unconstrained fn create_interactive_handshake_message(
        recipient: AztecAddress,
        shared_secret: Field,
        index: u32,
        expiration_timestamp: u64,
    ) -> InteractiveHandshakeMessage {
        InteractiveHandshakeMessage::new(recipient, shared_secret, index, expiration_timestamp)
    }

    /// Returns a page of the handshakes `recipient` discovered.
    ///
    /// These are the handshakes `recipient` searches for messages with, from every sender.
    /// [`HandshakeRegistry::get_outgoing_handshakes`] returns those a sender delivers messages with.
    ///
    /// Each handshake's pre messaging secret is the one for the caller (`msg_sender()`).
    ///
    /// `total_count` is the full list length, so callers can determine whether more pages remain.
    ///
    /// ## Privacy
    ///
    /// PXE authorizes this read for any calling contract without consulting the wallet's `authorizeUtilityCall`
    /// hook, so any contract executing for `recipient` can see how many handshakes that account discovered, and the
    /// details of each. As with every function here, the secrets are siloed to the caller.
    #[external("utility")]
    unconstrained fn get_incoming_handshakes(
        recipient: AztecAddress,
        page_offset: u32,
    ) -> HandshakePage<IncomingHandshake> {
        let handshakes = get_all_discovered_handshakes(self.context.this_address(), recipient);
        let caller = self.msg_sender();
        let total_count = handshakes.len();
        let offset = std::cmp::min(page_offset, total_count);
        let page_len = std::cmp::min(MAX_HANDSHAKES_PER_PAGE, total_count - offset);

        let mut items = BoundedVec::new();
        for i in 0..page_len {
            let handshake = handshakes.get(offset + i);
            items.push(
                IncomingHandshake {
                    pre_messaging_secret: compute_handshake_pre_messaging_secret(handshake.handshake_secret, caller),
                    details: handshake.details,
                },
            );
        }
        HandshakePage { items, total_count }
    }

    /// Generates the ephemeral key and handshake secret of a non-interactive handshake with `recipient`.
    ///
    /// Returns `(eph_pk, handshake_secret)`: the ephemeral public key the recipient learns, and the handshake secret,
    /// which is the ECDH shared secret `S = eph_sk * recipient_point` siloed to this contract.
    ///
    /// ## Panics
    ///
    /// If `recipient` is not a valid curve point.
    #[internal("private")]
    fn _generate_handshake_secret(recipient: AztecAddress) -> (EmbeddedCurvePoint, Field) {
        let recipient_point =
            recipient.to_address_point().expect(f"recipient address is not on the curve: {recipient}");

        // TODO(F-1021): create the ephemeral key and the app-siloed secret in one call, like the hybrid shared secret.
        let (eph_sk, eph_pk) = generate_positive_ephemeral_key_pair();
        // The recipient's PXE reveals an ECDH secret only siloed to the contract that asks for it, so siloing `S` to
        // this contract is what lets the recipient's side of this contract derive the same handshake secret.
        let handshake_secret = compute_app_siloed_shared_secret_from_point(
            derive_ecdh_shared_secret(eph_sk, recipient_point.inner),
            self.context.this_address(),
        );
        (eph_pk, handshake_secret)
    }

    /// Stores a handshake from `sender` to `recipient` with `handshake_secret` and `details`.
    ///
    /// Returns the app-siloed secrets for the caller (`msg_sender()`).
    ///
    /// Emits the nullifier of `handshake_secret`, so a transaction that stores a handshake secret that was already
    /// stored is invalid.
    #[internal("private")]
    fn _store(
        sender: AztecAddress,
        recipient: AztecAddress,
        handshake_secret: Field,
        details: HandshakeDetails,
    ) -> AppSiloedHandshakeSecrets {
        // Requiring `sender`'s nullifier hiding key keeps anyone else from creating a handshake owned by `sender`. If
        // this happened, `sender` might then use it, and its (malicious) creator could read the messages delivered with
        // it. Delivering the note with a secret derived from `sender`'s tagging key, below, is a second defense, as the
        // registry only finds `sender`'s messages under tags derived from that key.
        // `sender`'s nullifier hiding key and tagging key are therefore acting not as authentication keys but instead
        // protecting their privacy (matching their security model), as they prevent third parties from learning about
        // their activity.
        let _ = self.context.request_nhk_app(get_public_keys(sender).npk_m_hash);

        self.context.push_nullifier_unsafe(compute_handshake_secret_nullifier(handshake_secret));

        // Safety: an uncooperative sender could pick a non-random value, but the sender-only secret only protects the
        // sender's own ability to advance their sequence, so a bad value only harms themselves.
        let sender_secret = unsafe { random() };
        let note = HandshakeNote::new(
            handshake_secret,
            sender_secret,
            details,
            self.context.get_anchor_block_header().block_number(),
        );

        // We deliver onchain unconstrained rather than offchain so the note is discoverable via normal PXE sync. This
        // is a self-send (the note is owned by and delivered to `sender`), so a secret derived from `sender`'s tagging
        // key needs no handshake. Unlike one derived from their address key, it also keeps the handshake secret private
        // from someone able to break that key, for example with a quantum computer. Pinning that derivation here at
        // compile time, rather than leaving it to the wallet, keeps a wallet that picks a handshake for this delivery
        // from recursing into the registry. It also lets this contract, the handshake registry itself, skip the default
        // flow's runtime registry check, which would otherwise embed the registry's own address in its bytecode and
        // make its deploy address depend on itself. The tagging key derivation uses no sender, but delivery still needs
        // one: `with_sender` keeps it from depending on the wallet supplying a default.
        self.storage.handshakes.at(recipient).at(sender).insert(note).deliver(MessageDelivery::onchain_unconstrained()
            .with_sender(sender)
            .via_recipient_tsk_secret());

        note.app_siloed_secrets_for(self.msg_sender())
    }

    /// Requests and verifies the recipient's handshake authorization.
    ///
    /// Fetches the recipient's response through a
    /// [`resolve_custom_request`](aztec::oracle::resolve_custom_request::resolve_custom_request) oracle call. The
    /// request payload carries `recipient` plus the chain context: it doesn't carry `sender`, so the recipient
    /// authorizes the handshake without learning who initiated it. The response deserializes into a
    /// [`RecipientSignature`], which contains the shared secret and all the data needed to verify the signature
    /// in-circuit.
    ///
    /// ## Panics
    ///
    /// If the returned public keys do not derive `recipient`'s address, the signing key does not match, or the
    /// signature does not verify.
    #[internal("private")]
    fn _request_and_verify_signature(recipient: AztecAddress) -> RecipientSignature {
        let payload = [recipient.to_field(), self.context.chain_id(), self.context.version()];
        // Safety: the response is unconstrained, but `RecipientSignature::verify` fully constrains it below: it binds
        // the returned public keys to the recipient's address and verifies the signature over an in-circuit message.
        let response = RecipientSignature::deserialize(
            unsafe { resolve_custom_request(INTERACTIVE_HANDSHAKE_REQUEST_KIND, payload) },
        );
        response.verify(recipient, self.context.chain_id(), self.context.version(), self.context.this_address());
        response
    }
}
