//! The state machine of a single offchain message reception process.
//!
//! Offchain processing needs to handle some complexity, including the possibility of reorgs reverting message effects,
//! and the need to reprocess messages in that case.
//!
//! Each received message is followed with its own [fact collection](crate::facts::FactCollection) of type
//! `OFFCHAIN_RECEPTION_TYPE_ID`, identified by a hash of the `OffchainMessage`, so that receiving the same message
//! again does not start another process. The state chart below summarizes the current behavior.
//!
//! ```text
//!            message received
//!                    |
//!                    v
//!              +-----------+     transaction found     +-----------+
//!         ---- |           | ------------------------> |           |
//! tx not  |    |  RECEIVED |                           | PROCESSED | ~~> process contents
//! found   ---> |           | <------------------------ |           |
//!              +-----------+     tx's block pruned     +-----------+
//!                    |                                       |
//!                    | message                               | tx's
//!                    | expired                               | block finalized
//!                    v                                       v
//!              +---------------------------------------------------+
//!              |                     TERMINATED                    |
//!              +---------------------------------------------------+
//! ```
//!
//! ## Facts
//!
//! - `OFFCHAIN_MESSAGE_RECEIVED`: the message was received.
//! - `OFFCHAIN_MESSAGE_PROCESSED`: the message was processed.
//!
//! ## States
//!
//! `OffchainReception::step` advances a reception by one step each time the contract syncs.
//!
//! - **Received**: the collection only has an `OFFCHAIN_MESSAGE_RECEIVED` fact. The message's originating transaction
//!   has not been found onchain yet (or the message is tx-less; see below), so each sync looks for it. Once it is
//!   found, the message (packaged with its transaction context) is queued to have its actual contents processed (which
//!   can lead for example to the discovery of notes and events), and the reception moves to **Processed**.
//! - **Processed**: the collection also has an `OFFCHAIN_MESSAGE_PROCESSED` fact.
//!
//! ## Termination
//!
//! - **Received**: the collection is deleted once the message expires, as its originating transaction can then no
//!   longer appear. A message expires once `now > anchor_block_timestamp + MAX_MSG_TTL`, where `MAX_MSG_TTL` is
//!   [`MAX_TX_LIFETIME`](crate::protocol::constants::MAX_TX_LIFETIME) plus a safety margin of 2 hours.
//! - **Processed**: the collection is deleted once the block the transaction was found in is finalized.
//!
//! ## Scope
//!
//! Collections are in the scope of the message's recipient.
//!
//! ## Current limitations, future plans
//!
//! - Tx-less messages never reach `Processed` and are only ever removed by expiry. This will be supported in the
//!   future.

use crate::{
    ephemeral::EphemeralArray,
    facts::{
        delete_fact_collection, deserialize_payload, Fact, FactCollection, FactScope, get_fact_collection,
        get_fact_collections_by_type, record_non_retractable_fact, record_retractable_fact,
    },
    messages::{encoding::MESSAGE_CIPHERTEXT_LEN, processing::OffchainMessageWithTx},
    oracle::{block_reference::BlockReference, tx_resolution::ResolvedTx},
    protocol::{
        address::AztecAddress,
        constants::MAX_TX_LIFETIME,
        hash::{poseidon2_hash, sha256_to_field},
        traits::{Deserialize, Serialize},
    },
};
use super::{derive_hybrid_messaging_secret, get_message_ciphertext, OffchainMessage};

/// Maximum time-to-live for a tx-bound offchain message.
///
/// After `anchor_block_timestamp + MAX_MSG_TTL`, the message is evicted from the inbox.
/// (7200 == 2 hours)
pub(crate) global MAX_MSG_TTL: u64 = MAX_TX_LIFETIME + 7200;

/// Maximum amount by which a received message's `anchor_block_timestamp` may exceed our current timestamp.
///
/// A message's anchor is the timestamp of the block the sender anchored its originating tx to, so for a genuine
/// message it is at or before our own anchor timestamp. Our PXE may lag the chain tip though, which can make a
/// legitimate anchor appear to be in our future, so we tolerate a forward skew of `MAX_TX_LIFETIME` (the longest a tx
/// can wait to be mined after its anchor) plus a 2h margin. A larger skew would mean our view trails the tip by more
/// than a tx lifetime -- so far behind that we could not even build a tx that wouldn't be immediately expired -- so
/// such a message cannot be genuine and is rejected on reception. Bounding the anchor this way also keeps accepted
/// values near the present, which prevents the `anchor_block_timestamp + MAX_MSG_TTL` eviction check from overflowing.
/// (7200 == 2 hours)
pub(crate) global MAX_ANCHOR_FUTURE_SKEW: u64 = MAX_TX_LIFETIME + 7200;

/// The message was received. Its payload is the `OffchainMessage`, and it is not retractable, since it does not come
/// from the chain.
global OFFCHAIN_MESSAGE_RECEIVED: Field = sha256_to_field("AZTEC_NR::OFFCHAIN_MESSAGE_RECEIVED".as_bytes());

/// The message was processed. It has no payload, and its origin block is the block its transaction was found in.
pub(crate) global OFFCHAIN_MESSAGE_PROCESSED: Field =
    sha256_to_field("AZTEC_NR::OFFCHAIN_MESSAGE_PROCESSED".as_bytes());

/// Type of the collections that follow offchain messages. See the module docs.
pub(crate) global OFFCHAIN_RECEPTION_TYPE_ID: Field =
    sha256_to_field("AZTEC_NR::OFFCHAIN_RECEPTION_TYPE_ID".as_bytes());

/// A single offchain message reception machine, backed by a [`FactCollection`](crate::facts::FactCollection).
///
/// Wraps the fact collection that tracks one message's progress through the reception state machine (see the
/// [module documentation](super)); the [`OffchainMessage`] it carries is decoded on demand.
#[derive(Deserialize, Serialize)]
pub(crate) struct OffchainReception {
    collection: FactCollection,
}

impl OffchainReception {
    /// Initializes a new reception for a freshly received message, in the `Received` state.
    ///
    /// Re-initializing the same message is a no-op, which makes redelivery idempotent.
    pub(crate) unconstrained fn init(contract_address: AztecAddress, message: OffchainMessage) {
        record_non_retractable_fact(
            contract_address,
            FactScope::account(message.recipient),
            OFFCHAIN_RECEPTION_TYPE_ID,
            Self::id_for(message),
            OFFCHAIN_MESSAGE_RECEIVED,
            to_payload(message),
        );
    }

    /// Loads every active reception for the given contract and scope, decoding each message body.
    pub(crate) unconstrained fn load_all(
        contract_address: AztecAddress,
        scope: AztecAddress,
    ) -> EphemeralArray<OffchainReception> {
        get_fact_collections_by_type(
            contract_address,
            FactScope::account(scope),
            OFFCHAIN_RECEPTION_TYPE_ID,
        )
            .map(|collection: FactCollection| OffchainReception { collection })
    }

    /// Reads and returns the message this reception carries, decoding it from its fact collection.
    pub(crate) unconstrained fn read_message(self) -> OffchainMessage {
        let message_fact = self.collection.facts.find(|f: Fact| f.fact_type_id == OFFCHAIN_MESSAGE_RECEIVED).unwrap();
        if message_fact.payload.len() == <OffchainMessageWithoutKemCiphertext as Deserialize>::N {
            deserialize_payload::<OffchainMessageWithoutKemCiphertext>(message_fact.payload).into()
        } else {
            deserialize_payload(message_fact.payload)
        }
    }

    /// Computes the fact-collection id that identifies a message's reception machine in the [fact store](crate::facts).
    ///
    /// The id is a hash of the message, which makes duplicate receptions of the same message collapse onto a single
    /// reception.
    pub(crate) fn id_for(message: OffchainMessage) -> Field {
        // A message that is received both before and after a contract upgrade that changes its serialization (e.g. when
        // handling messages from before aztec.nr supported post-quantum encryption) gets two ids, and therefore two
        // receptions. Each is processed and terminated as usual, so neither lingers, and processing a message twice is
        // harmless.
        poseidon2_hash(message.serialize())
    }

    /// Returns `true` if a reception for `message` is currently active for the given contract and scope.
    pub(crate) unconstrained fn is_active(
        contract_address: AztecAddress,
        scope: AztecAddress,
        message: OffchainMessage,
    ) -> bool {
        get_fact_collection(
            contract_address,
            FactScope::account(scope),
            OFFCHAIN_RECEPTION_TYPE_ID,
            Self::id_for(message),
        )
            .is_some()
    }

    /// Advances this reception by one step of its state machine. See the [module documentation](super) for the
    /// states, transitions, and expiry rules.
    ///
    /// Returns `Some` with the message and its resolved context when this step determines the message is ready to be
    /// processed.
    pub(crate) unconstrained fn step(
        self,
        maybe_resolved_tx: Option<ResolvedTx>,
        now: u64,
    ) -> Option<OffchainMessageWithTx> {
        let message = self.read_message();
        let processed_fact = self.collection.facts.find(|f: Fact| f.fact_type_id == OFFCHAIN_MESSAGE_PROCESSED);

        if processed_fact.is_none() & maybe_resolved_tx.is_some() {
            // Received -> Processed: the originating tx is onchain.
            let resolved = maybe_resolved_tx.unwrap();
            self.mark_processed(resolved.block_number, resolved.block_hash);
            Option::some(
                OffchainMessageWithTx {
                    message_ciphertext: get_message_ciphertext(message),
                    messaging_secret: derive_hybrid_messaging_secret(message, self.collection.contract_address),
                    resolved_tx: resolved,
                },
            )
        } else if processed_fact.is_some() {
            if processed_fact.unwrap().origin_block.unwrap().block_state.is_finalized() {
                // Processed -> Terminated: once the marker's origin block finalizes, the processing is reorg-proof and
                // the reception is complete. Until then we wait: a reorg dropping that block removes the retractable
                // marker and PXE pushes us back to Received.
                self.terminate();
            }
            Option::none()
        } else {
            // Received -> Terminated: the TTL caps how long we keep looking for the originating tx.
            if now > message.anchor_block_timestamp + MAX_MSG_TTL {
                self.terminate();
            }
            Option::none()
        }
    }

    /// Returns `true` if the reception for `message` has been marked processed.
    pub(crate) unconstrained fn is_processed(
        contract_address: AztecAddress,
        scope: AztecAddress,
        message: OffchainMessage,
    ) -> bool {
        let maybe_collection = get_fact_collection(
            contract_address,
            FactScope::account(scope),
            OFFCHAIN_RECEPTION_TYPE_ID,
            Self::id_for(message),
        );
        if maybe_collection.is_some() {
            maybe_collection.unwrap().facts.any(|f: Fact| f.fact_type_id == OFFCHAIN_MESSAGE_PROCESSED)
        } else {
            false
        }
    }

    /// Records the retractable processed marker for this reception, originated at the resolved block.
    unconstrained fn mark_processed(self, block_number: u32, block_hash: Field) {
        let empty_payload: EphemeralArray<Field> = EphemeralArray::empty();
        record_retractable_fact(
            self.collection.contract_address,
            self.collection.scope,
            self.collection.fact_collection_type_id,
            self.collection.fact_collection_id,
            OFFCHAIN_MESSAGE_PROCESSED,
            empty_payload,
            BlockReference { block_number, block_hash },
        );
    }

    /// Terminates this reception by deleting its [fact collection](crate::facts::FactCollection).
    unconstrained fn terminate(self) {
        delete_fact_collection(
            self.collection.contract_address,
            self.collection.scope,
            self.collection.fact_collection_type_id,
            self.collection.fact_collection_id,
        );
    }
}

/// An [`OffchainMessage`] whose payload is just a ciphertext.
///
/// Receptions started by a contract built with older Aztec.nr versions store their message in this layout, and outlive
/// an upgrade of the contract.
#[derive(Deserialize, Serialize)]
struct OffchainMessageWithoutKemCiphertext {
    ciphertext: BoundedVec<Field, MESSAGE_CIPHERTEXT_LEN>,
    recipient: AztecAddress,
    tx_hash: Option<Field>,
    anchor_block_timestamp: u64,
}

impl From<OffchainMessageWithoutKemCiphertext> for OffchainMessage {
    fn from(message: OffchainMessageWithoutKemCiphertext) -> OffchainMessage {
        let mut payload = BoundedVec::new();
        payload.extend_from_bounded_vec(message.ciphertext);

        OffchainMessage {
            payload,
            recipient: message.recipient,
            tx_hash: message.tx_hash,
            anchor_block_timestamp: message.anchor_block_timestamp,
        }
    }
}

/// Serializes an [`OffchainMessage`] into a fact payload.
unconstrained fn to_payload(message: OffchainMessage) -> EphemeralArray<Field> {
    EphemeralArray::from_array(message.serialize())
}

mod test {
    use crate::{
        facts::{FactScope, record_non_retractable_fact, serialize_payload},
        messages::{encoding::MESSAGE_CIPHERTEXT_LEN, processing::offchain::OffchainMessage},
        oracle::{random::random, tx_resolution::ResolvedTx},
        protocol::{address::AztecAddress, hash::poseidon2_hash, traits::Serialize},
        test::helpers::test_environment::TestEnvironment,
    };
    use super::{
        MAX_MSG_TTL, OFFCHAIN_MESSAGE_RECEIVED, OFFCHAIN_RECEPTION_TYPE_ID, OffchainMessageWithoutKemCiphertext,
        OffchainReception,
    };

    unconstrained fn setup() -> (TestEnvironment, AztecAddress) {
        let mut env = TestEnvironment::new();
        let scope = env.create_light_account();
        (env, scope)
    }

    /// Creates an `OffchainMessage` with a dummy payload and the given scope as recipient.
    fn make_msg(recipient: AztecAddress, tx_hash: Option<Field>, anchor_block_timestamp: u64) -> OffchainMessage {
        OffchainMessage { payload: BoundedVec::new(), recipient, tx_hash, anchor_block_timestamp }
    }

    /// Builds the resolved-tx context PXE would return for `tx_hash`, found in `block_number`.
    fn resolved_tx_at_block(tx_hash: Field, block_number: u32) -> ResolvedTx {
        ResolvedTx {
            tx_hash,
            unique_note_hashes_in_tx: BoundedVec::new(),
            first_nullifier_in_tx: 0,
            block_number,
            block_hash: 0,
        }
    }

    /// Builds a resolved-tx context found in a low block, which TXE (proven == finalized == latest) reports as
    /// `Finalized`.
    fn resolved_tx(tx_hash: Field) -> ResolvedTx {
        resolved_tx_at_block(tx_hash, 1)
    }

    #[test]
    unconstrained fn expired_reception_is_terminated() {
        let (env, scope) = setup();
        let msg = make_msg(scope, Option::some(random()), 0);

        env.utility_context(|context| {
            let address = context.this_address();
            OffchainReception::init(address, msg);
            let reception = OffchainReception::load_all(address, scope).get(0);

            // Past the TTL with no resolved tx: the reception is terminated.
            assert(reception.step(Option::none(), MAX_MSG_TTL + 1).is_none());
            assert(!OffchainReception::is_active(address, scope, msg), "expired reception should be terminated");
        });
    }

    #[test]
    unconstrained fn unresolved_reception_stays_active() {
        let (env, scope) = setup();
        let msg = make_msg(scope, Option::some(random()), 0);

        env.utility_context(|context| {
            let address = context.this_address();
            OffchainReception::init(address, msg);
            let reception = OffchainReception::load_all(address, scope).get(0);

            // Within the TTL with no resolved tx: nothing to process, the reception stays.
            assert(reception.step(Option::none(), 100).is_none());
            assert(OffchainReception::is_active(address, scope, msg), "unresolved reception should stay active");
            assert(!OffchainReception::is_processed(address, scope, msg), "should still be unprocessed");
        });
    }

    #[test]
    unconstrained fn reads_a_stored_message_with_no_capacity_for_a_kem_ciphertext() {
        let (env, scope) = setup();
        let stored = OffchainMessageWithoutKemCiphertext {
            ciphertext: BoundedVec::from_array([1; MESSAGE_CIPHERTEXT_LEN]),
            recipient: scope,
            tx_hash: Option::some(2),
            anchor_block_timestamp: 3,
        };

        env.utility_context(|context| {
            let address = context.this_address();
            record_non_retractable_fact(
                address,
                FactScope::account(scope),
                OFFCHAIN_RECEPTION_TYPE_ID,
                poseidon2_hash(stored.serialize()),
                OFFCHAIN_MESSAGE_RECEIVED,
                serialize_payload(stored),
            );

            let message = OffchainReception::load_all(address, scope).get(0).read_message();

            assert_eq(message.payload, BoundedVec::from_array([1; MESSAGE_CIPHERTEXT_LEN]));
            assert_eq(message.recipient, scope);
            assert_eq(message.tx_hash, Option::some(2));
            assert_eq(message.anchor_block_timestamp, 3);
        });
    }

    #[test]
    unconstrained fn resolved_reception_is_ready_to_process() {
        let (env, scope) = setup();
        let tx_hash = random();
        let msg = make_msg(scope, Option::some(tx_hash), 0);

        env.utility_context(|context| {
            let address = context.this_address();
            OffchainReception::init(address, msg);
            let reception = OffchainReception::load_all(address, scope).get(0);

            // A resolved tx within the TTL: the message is handed off with its tx context attached.
            let processable = reception.step(Option::some(resolved_tx(tx_hash)), 100);
            assert(processable.is_some());
            assert_eq(processable.unwrap().resolved_tx.tx_hash, tx_hash);

            // It stays active for reorg safety and is now marked processed.
            assert(OffchainReception::is_active(address, scope, msg), "processed reception should stay active");
            assert(OffchainReception::is_processed(address, scope, msg), "should be processed");
        });
    }

    #[test]
    unconstrained fn already_processed_reception_is_not_re_pushed() {
        let (env, scope) = setup();
        let tx_hash = random();
        let msg = make_msg(scope, Option::some(tx_hash), 0);
        // A future origin block stays unfinalized, so the reception lingers in Processed across steps.
        let future_block = env.last_block_number() + 100;

        env.utility_context(|context| {
            let address = context.this_address();
            OffchainReception::init(address, msg);

            // First step processes the message.
            let reception = OffchainReception::load_all(address, scope).get(0);
            assert(reception.step(Option::some(resolved_tx_at_block(tx_hash, future_block)), 100).is_some());
            assert(OffchainReception::is_processed(address, scope, msg), "should be processed");

            // Second step (still resolved, not finalized) recognizes it as processed and does not re-push it.
            let reloaded = OffchainReception::load_all(address, scope).get(0);
            assert(
                reloaded.step(Option::some(resolved_tx_at_block(tx_hash, future_block)), 100).is_none(),
                "already processed",
            );
            assert(OffchainReception::is_active(address, scope, msg), "processed reception should still be active");
        });
    }

    #[test]
    unconstrained fn processed_reception_terminates_once_its_origin_block_finalizes() {
        let (env, scope) = setup();
        let tx_hash = random();
        let msg = make_msg(scope, Option::some(tx_hash), 0);

        env.utility_context(|context| {
            let address = context.this_address();
            OffchainReception::init(address, msg);

            // Process the message against a finalized block.
            let reception = OffchainReception::load_all(address, scope).get(0);
            assert(reception.step(Option::some(resolved_tx(tx_hash)), 100).is_some());
            assert(OffchainReception::is_processed(address, scope, msg), "should be processed");

            // Next step, still well within the TTL: a finalized origin block makes the processing reorg-proof, so the
            // reception terminates regardless of the TTL.
            let reloaded = OffchainReception::load_all(address, scope).get(0);
            assert(reloaded.step(Option::some(resolved_tx(tx_hash)), 100).is_none());
            assert(
                !OffchainReception::is_active(address, scope, msg),
                "finalized processed reception should be terminated",
            );
        });
    }

    #[test]
    unconstrained fn unfinalized_processed_reception_survives_past_the_ttl() {
        let (env, scope) = setup();
        let tx_hash = random();
        let msg = make_msg(scope, Option::some(tx_hash), 0);
        // A future origin block never finalizes here, so the reception must not be terminated by the TTL.
        let future_block = env.last_block_number() + 100;

        env.utility_context(|context| {
            let address = context.this_address();
            OffchainReception::init(address, msg);

            let reception = OffchainReception::load_all(address, scope).get(0);
            assert(reception.step(Option::some(resolved_tx_at_block(tx_hash, future_block)), 100).is_some());
            assert(OffchainReception::is_processed(address, scope, msg), "should be processed");

            // Past the TTL, but the origin block has not finalized: the reception stays active. The TTL no longer
            // governs an already-processed reception.
            let reloaded = OffchainReception::load_all(address, scope).get(0);
            assert(reloaded.step(Option::some(resolved_tx_at_block(tx_hash, future_block)), MAX_MSG_TTL + 1).is_none());
            assert(
                OffchainReception::is_active(address, scope, msg),
                "unfinalized processed reception should survive past the TTL",
            );
        });
    }

    #[test]
    unconstrained fn expired_reception_is_still_processed_when_its_tx_resolves() {
        let (env, scope) = setup();
        let tx_hash = random();
        let msg = make_msg(scope, Option::some(tx_hash), 0);

        env.utility_context(|context| {
            let address = context.this_address();
            OffchainReception::init(address, msg);

            // Even past the TTL, a freshly resolved tx is still handed off: expiry only caps the search for the
            // originating tx, it does not pre-empt processing once that tx is found.
            let reception = OffchainReception::load_all(address, scope).get(0);
            assert(reception.step(Option::some(resolved_tx(tx_hash)), MAX_MSG_TTL + 1).is_some());
            assert(OffchainReception::is_processed(address, scope, msg), "should be processed");
            assert(OffchainReception::is_active(address, scope, msg), "just-processed reception should stay active");
        });
    }
}
