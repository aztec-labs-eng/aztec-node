//! Persistent, reorg-aware storage of data recorded by a contract.
//!
//! A fact is a piece of data that a contract records in the user's PXE, such as "this message was received" or "this
//! log was found". Facts are never modified, and they persist across transactions and utility calls until they are
//! deleted.
//!
//! A fact can be tied to a block, and PXE then deletes it if a reorg prunes that block.
//!
//! ## Use Cases
//!
//! Use facts for data that the contract needs again after the current transaction or utility call. They have two main
//! uses:
//!
//! - **Recording a value**, so that it does not have to be provided or fetched again. For example, an account contract
//!   can record its signing public key, and [`PublicImmutable`](crate::state_vars::PublicImmutable) caches the value
//!   it reads from public storage.
//! - **Following a process** that spans multiple transactions, or that a reorg can undo. For example, a message that is
//!   received offchain cannot be processed until its transaction is included in a block. The contract has to remember
//!   the message, look for its transaction, and process the message again if a reorg moves the transaction to another
//!   block.
//!
//! For data that is not needed afterwards, use an [`EphemeralArray`], which lives for a single contract call, or a
//! [`TransientArray`](crate::transient::TransientArray), which is shared by all the calls to the contract in a
//! transaction.
//!
//! Facts are not part of the contract's state, which is stored in [state variables](crate::state_vars). They only exist
//! in the PXE that recorded them, so a user's other devices do not have them unless they record them as well.
//!
//! ## Facts and Collections
//!
//! Facts are grouped in collections, each with all the facts about one thing. A collection is identified by:
//!
//! - **Its type**: the kind of thing the facts are about. All the collections about things of the same kind have the
//!   same type.
//! - **Its id**: which thing of that kind the facts are about.
//! - **Its scope**: the account the facts belong to, or all accounts. See [`FactScope`].
//!
//! Each fact also has a type of its own, which says what happened. Create the type ids of both collections and facts
//! with [`custom_type_id`].
//!
//! As an example, consider the processing of offchain messages, where each message has its own collection. The type of
//! the collections would be the processing of a message, and the id of each would be a hash of its message, so that
//! receiving the same message twice does not result in two collections. The scope would be the message's recipient.
//! There would be a fact type for the message having been received, and another for it having been processed.
//!
//! A collection exists for as long as it has facts: recording the first one creates it. The order of the facts in a
//! collection is not specified.
//!
//! Reading facts is unconstrained, so a private function must constrain any data it gets from them.
//!
//! ## Retractable Facts
//!
//! Whether a reorg should delete a fact determines how to record it:
//!
//! - [`record_retractable_fact`] is for what is only true because of a block, such as a log having been found in a
//!   transaction in that block. The fact is deleted if the block is pruned.
//! - [`record_non_retractable_fact`] is for what is true regardless of the chain, such as a message having been
//!   received offchain. The fact remains until its collection is deleted.
//!
//! The origin block of a retractable fact must be the one that makes it true, e.g. the block that includes the
//! transaction that emitted the log, and *NOT* the block at which the contract found it. Otherwise, a reorg could
//! delete a fact that is still true, or leave one that no longer is.
//!
//! A fact recorded while executing a transaction exists regardless of whether that transaction is later mined.
//!
//! ## Facts, Not State
//!
//! A contract records what happened, not the state that results from it. It works out the state from the facts each
//! time it reads them, such as which state a process is in or which value is current. When a reorg undoes something
//! that happened, PXE deletes the facts of the pruned blocks, and the state changes back without the contract
//! modifying anything. A contract that follows this model never has to detect reorgs or undo their effects itself.
//!
//! ## Facts From After the Anchor Block
//!
//! Facts outlive the execution that recorded them, so an execution can find facts from after its anchor block: those
//! that another one recorded at a later anchor block. PXE treats them like any other fact, returning them in reads and
//! deleting them along with their collection. What they mean as of the anchor block depends on what the contract uses
//! them for, so the contract has to handle them, in one of two ways:
//!
//! - **Ignoring them**, if it needs what was true as of the anchor block. For example,
//!   [`PublicImmutable`](crate::state_vars::PublicImmutable) ignores a cached value if the variable was initialized
//!   after the anchor block, since it had no value yet. To ignore a fact, compare the number of its origin block with
//!   the anchor block's.
//! - **Using them**, if what they say is also of use as of the anchor block. For example, once a contract has searched
//!   for logs up to a block, there is nothing left to search for in any block before it.
//!
//! ## Recording Values
//!
//! A value is recorded as a fact that has it as its payload (see [`serialize_payload`] and [`deserialize_payload`]):
//!
//! - **A value that never changes** is a collection with a single fact.
//! - **A list of values**, such as the handshakes established with an account, is a single collection with a fact for
//!   each of them.
//! - **A value that changes**, such as the last block that was searched for logs, is a single collection with a
//!   retractable fact for each value, where the current one is that of the fact with the highest origin block. A reorg
//!   then restores the previous value. Values older than the latest finalized one can never be restored, so discard
//!   them when writing a new value, by deleting the collection and recording the remaining facts again.
//!
//! These collections are only deleted if their values stop being useful, so make sure that the number of facts they can
//! have is acceptable.
//!
//! ### Examples
//!
//! An account contract that records its signing public key, which never changes:
//!
//! ```noir
//! /// Type of the collection with the account's signing public key.
//! ///
//! /// There is a single collection of this type.
//! ///
//! /// ## Facts
//! ///
//! /// - `SIGNING_KEY_PROVIDED`: the key was provided.
//! ///
//! /// ## States
//! ///
//! /// - **Stored**: the collection has a single `SIGNING_KEY_PROVIDED` fact.
//! ///
//! /// ## Termination
//! ///
//! /// The collection is never deleted, since the account always needs the key, and the key never changes.
//! ///
//! /// ## Scope
//! ///
//! /// The collection is in the scope of the account itself, which is the only one that uses the key.
//! global SIGNING_KEY_TYPE_ID: Field = custom_type_id("SIGNING_KEY");
//! global SIGNING_KEY_COLLECTION_ID: Field = 0;
//!
//! /// The key was provided. Its payload is the key, and it is not retractable, since it does not come from the
//! /// chain.
//! global SIGNING_KEY_PROVIDED: Field = custom_type_id("SIGNING_KEY_PROVIDED");
//!
//! unconstrained fn store_signing_key(account: AztecAddress, signing_key: EmbeddedCurvePoint) {
//!     record_non_retractable_fact(
//!         account,
//!         FactScope::account(account),
//!         SIGNING_KEY_TYPE_ID,
//!         SIGNING_KEY_COLLECTION_ID,
//!         SIGNING_KEY_PROVIDED,
//!         serialize_payload(signing_key),
//!     );
//! }
//!
//! unconstrained fn load_signing_key(account: AztecAddress) -> Option<EmbeddedCurvePoint> {
//!     get_fact_collection(
//!         account,
//!         FactScope::account(account),
//!         SIGNING_KEY_TYPE_ID,
//!         SIGNING_KEY_COLLECTION_ID,
//!     )
//!         .map(|collection| deserialize_payload(collection.facts.get(0).payload))
//! }
//! ```
//!
//! ## Processes as State Machines
//!
//! A process goes through a number of steps, which can be far apart in time, and which a reorg can undo. An offchain
//! message, for example, is first received and later processed, and a reorg can undo the processing. Each time it
//! syncs, the contract needs to know which step each message is at.
//!
//! To do this, model the process as a finite state machine in which each process has its own collection, and its state
//! is determined by which facts the collection has:
//!
//! - **Starting the process** records its first fact, with the data that later steps need.
//! - **Moving to a later state** records another fact.
//! - **Going back to an earlier state** requires no action from the contract (see Facts, Not State above).
//! - **Terminating the process** deletes the collection, with [`delete_fact_collection`].
//!
//! Processes advance when the contract syncs. Set a custom sync handler with
//! [`AztecConfig::custom_sync_state`](crate::macros::AztecConfig::custom_sync_state), and have it get all processes
//! with [`get_fact_collections_by_type`] and advance each of them by one step: determine its state, check if what it is
//! waiting for has happened, and record a fact or delete the collection accordingly.
//!
//! Because reorgs undo transitions, the same one can happen more than once. For example, if the block with an offchain
//! message's transaction is pruned, and the transaction is then included in another block, the contract processes the
//! message a second time. Make sure that repeating the work done in a transition causes no problems.
//!
//! ### Termination
//!
//! A process terminates when its collection is deleted. Every process should have a condition for this in each of its
//! states. Each sync reads all processes, including those with nothing left to do, so processes that never terminate
//! use up storage and make all later syncs slower. There are two kinds of condition, and a process often needs both:
//!
//! - **Finalization**, for a process that completed. Once the origin block of the fact that completed it is finalized
//!   (see [`OriginBlockState::is_finalized`]) it can no longer be pruned, and so the process cannot go back to an
//!   earlier state. Terminating it before that is incorrect: a reorg could undo the completion, and there would be no
//!   facts left to carry on from.
//! - **Expiration**, for a process that waits for something that might never happen. For example, a transaction can
//!   only be included in a block up to [`MAX_TX_LIFETIME`](crate::protocol::constants::MAX_TX_LIFETIME) seconds after
//!   its anchor block, so there is no point in waiting for it any longer.
//!
//! ### Examples
//!
//! A contract that tracks orders, which are placed in one transaction and fulfilled in another:
//!
//! ```noir
//! /// Type of the collections that track orders.
//! ///
//! /// Each order has its own collection, identified by the order's id.
//! ///
//! /// ## Facts
//! ///
//! /// - `ORDER_PLACED`: the order was placed.
//! /// - `ORDER_FULFILLED`: the order was fulfilled.
//! ///
//! /// ## States
//! ///
//! /// - **Placed**: the collection only has an `ORDER_PLACED` fact. It moves to **Fulfilled** when the order is
//! ///   fulfilled.
//! /// - **Fulfilled**: the collection also has an `ORDER_FULFILLED` fact.
//! ///
//! /// ## Termination
//! ///
//! /// - **Placed**: the collection is deleted once the order expires.
//! /// - **Fulfilled**: the collection is deleted once the block in which the order was fulfilled is finalized.
//! ///
//! /// ## Scope
//! ///
//! /// Collections are in the scope of the account that receives the messages about the order.
//! global ORDER_TYPE_ID: Field = custom_type_id("ORDER");
//!
//! /// The order was placed. Its payload is the `Order`, and its origin block is that of the transaction that placed
//! /// it.
//! global ORDER_PLACED: Field = custom_type_id("ORDER_PLACED");
//!
//! /// The order was fulfilled. It has no payload, and its origin block is that of the transaction that fulfilled it.
//! global ORDER_FULFILLED: Field = custom_type_id("ORDER_FULFILLED");
//!
//! /// Starts tracking an order. Called when processing the message sent by the transaction that placed it.
//! unconstrained fn on_order_placed(
//!     contract_address: AztecAddress,
//!     account: AztecAddress,
//!     order: Order,
//!     resolved_tx: ResolvedTx,
//! ) {
//!     record_retractable_fact(
//!         contract_address,
//!         FactScope::account(account),
//!         ORDER_TYPE_ID,
//!         order.id,
//!         ORDER_PLACED,
//!         serialize_payload(order),
//!         resolved_tx.block_reference(),
//!     );
//! }
//!
//! /// Marks an order as fulfilled. Called when processing the message sent by the transaction that fulfilled it.
//! unconstrained fn on_order_fulfilled(
//!     contract_address: AztecAddress,
//!     account: AztecAddress,
//!     order_id: Field,
//!     resolved_tx: ResolvedTx,
//! ) {
//!     record_retractable_fact(
//!         contract_address,
//!         FactScope::account(account),
//!         ORDER_TYPE_ID,
//!         order_id,
//!         ORDER_FULFILLED,
//!         EphemeralArray::empty(),
//!         resolved_tx.block_reference(),
//!     );
//! }
//!
//! /// Terminates the orders that need no more tracking. Called by the custom sync handler, after `do_sync_state`.
//! unconstrained fn step_orders(contract_address: AztecAddress, account: AztecAddress) {
//!     let now = UtilityContext::new().timestamp();
//!     let orders = get_fact_collections_by_type(contract_address, FactScope::account(account), ORDER_TYPE_ID);
//!
//!     orders.for_each(|_index, order: FactCollection| {
//!         let placed = order.facts.find(|fact: Fact| fact.fact_type_id == ORDER_PLACED);
//!         let fulfilled = order.facts.find(|fact: Fact| fact.fact_type_id == ORDER_FULFILLED);
//!
//!         let is_terminated = if fulfilled.is_some() {
//!             fulfilled.unwrap().origin_block.unwrap().block_state.is_finalized()
//!         } else {
//!             now > deserialize_payload::<Order>(placed.unwrap().payload).expiration_timestamp
//!         };
//!
//!         if is_terminated {
//!             delete_fact_collection(contract_address, order.scope, ORDER_TYPE_ID, order.fact_collection_id);
//!         }
//!     });
//! }
//! ```
//!
//! Aztec.nr also follows its own processes with facts, and their docs have the states and transitions of each:
//!
//! - [Partial notes](crate::partial_notes::fsm)
//! - [Offchain messages](crate::messages::processing::offchain::reception)
//!
//! ## Documenting Collections
//!
//! Document the collections of a type, and the facts they can have, in the doc of the collection type's id. Use these
//! sections, in this order:
//!
//! - **The first paragraphs** say what each collection is about, and whether there is a single collection of this type
//!   or one for each of something, in which case what its id is.
//! - **Facts**: the types of fact that the collections can have, with a few words on each. The doc of each fact type's
//!   id says what happened, what its payload is, and which origin block it has or why it is not retractable.
//! - **States**: the states that a collection can be in, by which facts it has, and what moves it from one to another.
//!   A collection that records a value often has a single state.
//! - **Termination**: when the collection is deleted in each state, or why it never is.
//! - **Scope**: which account the collections belong to, or why all accounts share them.
//!
//! The examples above follow this structure, and so do the docs of Aztec.nr's own processes, which are in their
//! modules.
use crate::ephemeral::EphemeralArray;
use crate::oracle::block_reference::BlockReference;
use crate::oracle::fact_store::{
    delete_fact_collection_oracle, get_fact_collection_oracle, get_fact_collections_by_type_oracle, record_fact_oracle,
};
use crate::protocol::{address::AztecAddress, hash::sha256_to_field, traits::{Deserialize, Serialize}};

mod origin_state;
mod scope;
pub use origin_state::OriginBlockState;
pub use scope::FactScope;

/// A retractable fact's origin block.
#[derive(Deserialize, Eq, Serialize)]
pub struct RetractableFactOrigin {
    pub block_number: u32,
    pub block_hash: Field,
    pub block_state: OriginBlockState,
}

/// A single immutable fact in a collection.
#[derive(Deserialize, Serialize)]
pub struct Fact {
    /// A user-defined identifier for fact kinds. Typically used to determine how to deserialize `payload`.
    pub fact_type_id: Field,
    pub payload: EphemeralArray<Field>,
    /// The block the fact is tied to, or `None` if the fact is not [retractable](crate::facts).
    pub origin_block: Option<RetractableFactOrigin>,
}

/// A fact collection as returned by the store.
#[derive(Deserialize, Serialize)]
pub struct FactCollection {
    pub contract_address: AztecAddress,
    pub scope: FactScope,
    /// The collection's type. A single contract may have facts in collections of different types (e.g. one for the
    /// processing offchain messages, another for partial notes, etc.).
    pub fact_collection_type_id: Field,
    /// The collection's unique identifier among the other collections of this type in this contract and scope.
    pub fact_collection_id: Field,
    pub facts: EphemeralArray<Fact>,
}

/// Records a retractable fact into a collection: PXE prunes it if `origin_block` is reorg'd away. Re-recording an
/// identical fact is a no-op.
pub unconstrained fn record_retractable_fact(
    contract_address: AztecAddress,
    scope: FactScope,
    fact_collection_type_id: Field,
    fact_collection_id: Field,
    fact_type_id: Field,
    payload: EphemeralArray<Field>,
    origin_block: BlockReference,
) {
    record_fact_oracle(
        contract_address,
        scope,
        fact_collection_type_id,
        fact_collection_id,
        fact_type_id,
        payload,
        Option::some(origin_block),
    );
}

/// Records a non-retractable fact into a collection: it survives reorgs and will persist until the fact collection
/// itself is deleted. Re-recording an identical fact is a no-op.
pub unconstrained fn record_non_retractable_fact(
    contract_address: AztecAddress,
    scope: FactScope,
    fact_collection_type_id: Field,
    fact_collection_id: Field,
    fact_type_id: Field,
    payload: EphemeralArray<Field>,
) {
    record_fact_oracle(
        contract_address,
        scope,
        fact_collection_type_id,
        fact_collection_id,
        fact_type_id,
        payload,
        Option::none(),
    );
}

/// Deletes a fact collection, removing all its facts from PXE storage.
///
/// Collections that track a process must eventually be deleted: see Termination in the [`facts`](crate::facts) docs.
///
/// A no-op if no such collection exists.
pub unconstrained fn delete_fact_collection(
    contract_address: AztecAddress,
    scope: FactScope,
    fact_collection_type_id: Field,
    fact_collection_id: Field,
) {
    delete_fact_collection_oracle(
        contract_address,
        scope,
        fact_collection_type_id,
        fact_collection_id,
    );
}

/// Fetches a fact collection.
///
/// Its facts include those [from after the anchor block](crate::facts).
pub unconstrained fn get_fact_collection(
    contract_address: AztecAddress,
    scope: FactScope,
    fact_collection_type_id: Field,
    fact_collection_id: Field,
) -> Option<FactCollection> {
    get_fact_collection_oracle(
        contract_address,
        scope,
        fact_collection_type_id,
        fact_collection_id,
    )
}

/// Returns every fact collection of `fact_collection_type_id`.
///
/// Their facts include those [from after the anchor block](crate::facts).
pub unconstrained fn get_fact_collections_by_type(
    contract_address: AztecAddress,
    scope: FactScope,
    fact_collection_type_id: Field,
) -> EphemeralArray<FactCollection> {
    get_fact_collections_by_type_oracle(contract_address, scope, fact_collection_type_id)
}

/// Creates the type id of a custom fact or fact collection.
///
/// `name` must be different for each type in the contract. The ids never clash with those of Aztec.nr's own types.
///
/// ## Examples
///
/// ```noir
/// global ORDER_TYPE_ID: Field = custom_type_id("ORDER");
/// global ORDER_PLACED: Field = custom_type_id("ORDER_PLACED");
/// ```
pub comptime fn custom_type_id<let N: u32>(name: str<N>) -> Field {
    // Aztec.nr's own ids are hashes of strings with a different prefix.
    sha256_to_field("CUSTOM::".as_bytes().concat(name.as_bytes()))
}

/// Serializes `value` into a fact payload, which [`deserialize_payload`] reads back.
pub unconstrained fn serialize_payload<T>(value: T) -> EphemeralArray<Field>
where
    T: Serialize,
{
    EphemeralArray::from_array(value.serialize())
}

/// Deserializes a fact payload written by [`serialize_payload`].
///
/// Fails if the payload's length is not `T`'s serialized length.
pub unconstrained fn deserialize_payload<T>(payload: EphemeralArray<Field>) -> T
where
    T: Deserialize,
{
    let len = payload.len();
    let serialized_len = <T as Deserialize>::N;
    assert(
        len == serialized_len,
        f"Fact payload has {len} fields, but the value's serialized length is {serialized_len}",
    );

    let mut fields = [0; <T as Deserialize>::N];
    for i in 0..fields.len() {
        fields[i] = payload.get(i);
    }
    T::deserialize(fields)
}

mod test {
    use crate::ephemeral::EphemeralArray;
    use crate::facts::{
        custom_type_id, delete_fact_collection, deserialize_payload, FactScope, get_fact_collection,
        get_fact_collections_by_type, record_non_retractable_fact, record_retractable_fact, serialize_payload,
    };
    use crate::oracle::block_reference::BlockReference;
    use crate::protocol::address::AztecAddress;
    use crate::protocol::hash::sha256_to_field;
    use crate::protocol::traits::{FromField, ToField};
    use crate::test::helpers::test_environment::{PrivateContextOptions, TestEnvironment};

    global TYPE_ID: Field = 42;
    global COLLECTION_ID: Field = 7;
    global FACT_TYPE_ID: Field = 99;
    global PAYLOAD: [Field; 3] = [123, 456, 789];

    unconstrained fn setup() -> (TestEnvironment, FactScope) {
        let mut env = TestEnvironment::new();
        let scope = FactScope::account(env.create_light_account());
        (env, scope)
    }

    unconstrained fn assert_payload(payload: EphemeralArray<Field>) {
        assert_eq(payload.len(), PAYLOAD.len());
        for i in 0..PAYLOAD.len() {
            assert_eq(payload.get(i), PAYLOAD[i]);
        }
    }

    unconstrained fn record_fact(contract_address: AztecAddress, scope: FactScope) {
        record_non_retractable_fact(
            contract_address,
            scope,
            TYPE_ID,
            COLLECTION_ID,
            FACT_TYPE_ID,
            EphemeralArray::from_array(PAYLOAD),
        );
    }

    /// Records a fact at the latest block, and returns that block's number.
    unconstrained fn record_fact_at_latest_block(env: TestEnvironment, scope: FactScope) -> u32 {
        let origin_block_number = env.last_block_number();
        env.private_context(|context| {
            record_retractable_fact(
                context.this_address(),
                scope,
                TYPE_ID,
                COLLECTION_ID,
                FACT_TYPE_ID,
                EphemeralArray::from_array(PAYLOAD),
                BlockReference { block_number: origin_block_number, block_hash: 0xabc },
            );
        });
        origin_block_number
    }

    #[test]
    fn custom_type_ids_are_different_for_each_name() {
        let order = comptime { custom_type_id("ORDER") };
        let order_placed = comptime { custom_type_id("ORDER_PLACED") };
        assert(order != order_placed);
    }

    #[test]
    fn custom_type_id_does_not_clash_with_an_aztec_nr_type_of_the_same_name() {
        let custom = comptime { custom_type_id("AZTEC_NR::PUBLIC_IMMUTABLE_VALUE_READ") };
        assert(custom != sha256_to_field("AZTEC_NR::PUBLIC_IMMUTABLE_VALUE_READ".as_bytes()));
    }

    #[test]
    unconstrained fn records_and_reads_a_fact() {
        let (env, scope) = setup();
        env.private_context(|context| {
            let contract_address = context.this_address();
            record_fact(contract_address, scope);

            let collection = get_fact_collection(contract_address, scope, TYPE_ID, COLLECTION_ID).unwrap();
            assert_eq(collection.contract_address, contract_address);
            assert_eq(collection.scope, scope);
            assert_eq(collection.fact_collection_type_id, TYPE_ID);
            assert_eq(collection.fact_collection_id, COLLECTION_ID);
            assert_eq(collection.facts.len(), 1);

            let fact = collection.facts.get(0);
            assert_eq(fact.fact_type_id, FACT_TYPE_ID);
            assert_payload(fact.payload);
            assert(fact.origin_block.is_none());
        });
    }

    #[test]
    unconstrained fn records_and_reads_a_public_fact() {
        let env = TestEnvironment::new();
        env.private_context(|context| {
            let contract_address = context.this_address();
            record_fact(contract_address, FactScope::public());

            let collection = get_fact_collection(
                contract_address,
                FactScope::public(),
                TYPE_ID,
                COLLECTION_ID,
            )
                .unwrap();
            assert_eq(collection.scope, FactScope::public());
            assert_eq(collection.facts.len(), 1);
            assert_payload(collection.facts.get(0).payload);

            let collections = get_fact_collections_by_type(contract_address, FactScope::public(), TYPE_ID);
            assert_eq(collections.len(), 1);
            assert_eq(collections.get(0).scope, FactScope::public());
        });
    }

    #[test]
    unconstrained fn reading_the_public_scope_excludes_account_facts() {
        let (env, scope) = setup();
        env.private_context(|context| {
            let contract_address = context.this_address();
            record_fact(contract_address, scope);

            assert(
                get_fact_collection(
                    contract_address,
                    FactScope::public(),
                    TYPE_ID,
                    COLLECTION_ID,
                )
                    .is_none(),
            );
            assert_eq(get_fact_collections_by_type(contract_address, FactScope::public(), TYPE_ID).len(), 0);
        });
    }

    #[test]
    unconstrained fn deleting_an_account_collection_keeps_the_public_collection() {
        let (env, scope) = setup();
        env.private_context(|context| {
            let contract_address = context.this_address();
            record_fact(contract_address, scope);
            record_fact(contract_address, FactScope::public());

            delete_fact_collection(contract_address, scope, TYPE_ID, COLLECTION_ID);
            assert(get_fact_collection(contract_address, scope, TYPE_ID, COLLECTION_ID).is_none());
            assert(
                get_fact_collection(
                    contract_address,
                    FactScope::public(),
                    TYPE_ID,
                    COLLECTION_ID,
                )
                    .is_some(),
            );
        });
    }

    #[test]
    unconstrained fn reads_collections_by_type() {
        let (env, scope) = setup();
        env.private_context(|context| {
            let contract_address = context.this_address();
            record_fact(contract_address, scope);

            let collections = get_fact_collections_by_type(contract_address, scope, TYPE_ID);
            assert_eq(collections.len(), 1);

            let collection = collections.get(0);
            assert_eq(collection.fact_collection_id, COLLECTION_ID);
            assert_eq(collection.facts.len(), 1);

            let fact = collection.facts.get(0);
            assert_eq(fact.fact_type_id, FACT_TYPE_ID);
            assert_payload(fact.payload);
        });
    }

    #[test]
    unconstrained fn records_a_retractable_fact_finalized_at_latest_block() {
        let (env, scope) = setup();
        let origin_block_number = env.last_block_number();
        env.private_context(|context| {
            let contract_address = context.this_address();
            record_retractable_fact(
                contract_address,
                scope,
                TYPE_ID,
                COLLECTION_ID,
                FACT_TYPE_ID,
                EphemeralArray::from_array(PAYLOAD),
                BlockReference { block_number: origin_block_number, block_hash: 0xabc },
            );

            let collection = get_fact_collection(contract_address, scope, TYPE_ID, COLLECTION_ID).unwrap();
            assert_eq(collection.facts.len(), 1);

            let fact = collection.facts.get(0);
            assert_eq(fact.fact_type_id, FACT_TYPE_ID);
            assert_payload(fact.payload);

            let origin = fact.origin_block.unwrap();
            assert_eq(origin.block_number, origin_block_number);
            assert_eq(origin.block_hash, 0xabc);
            // TXE finalizes every mined block, so an origin at the latest block is Finalized.
            assert(origin.block_state.is_finalized());
        });
    }

    #[test]
    unconstrained fn retractable_fact_above_proven_tip_is_pending() {
        let (env, scope) = setup();
        let future_block_number = env.last_block_number() + 100;
        env.private_context(|context| {
            let contract_address = context.this_address();
            record_retractable_fact(
                contract_address,
                scope,
                TYPE_ID,
                COLLECTION_ID,
                FACT_TYPE_ID,
                EphemeralArray::from_array(PAYLOAD),
                BlockReference { block_number: future_block_number, block_hash: 0xabc },
            );

            let origin = get_fact_collection(contract_address, scope, TYPE_ID, COLLECTION_ID)
                .unwrap()
                .facts
                .get(0)
                .origin_block
                .unwrap();
            assert(origin.block_state.is_pending());
        });
    }

    #[test]
    unconstrained fn reads_a_fact_from_after_the_anchor_block() {
        let (env, scope) = setup();
        env.mine_block();
        let origin_block_number = record_fact_at_latest_block(env, scope);

        env.private_context_opts(
            PrivateContextOptions::new().at_anchor_block_number(origin_block_number - 1),
            |context| {
                let contract_address = context.this_address();
                let collection = get_fact_collection(contract_address, scope, TYPE_ID, COLLECTION_ID).unwrap();
                assert_eq(collection.facts.get(0).origin_block.unwrap().block_number, origin_block_number);
                assert_eq(get_fact_collections_by_type(contract_address, scope, TYPE_ID).len(), 1);
            },
        );
    }

    #[test]
    unconstrained fn deletes_a_fact_from_after_the_anchor_block() {
        let (env, scope) = setup();
        env.mine_block();
        let origin_block_number = record_fact_at_latest_block(env, scope);

        env.private_context_opts(
            PrivateContextOptions::new().at_anchor_block_number(origin_block_number - 1),
            |context| delete_fact_collection(context.this_address(), scope, TYPE_ID, COLLECTION_ID),
        );

        env.private_context(|context| {
            assert(get_fact_collection(context.this_address(), scope, TYPE_ID, COLLECTION_ID).is_none());
        });
    }

    #[test]
    unconstrained fn deletes_a_fact_collection() {
        let (env, scope) = setup();
        env.private_context(|context| {
            let contract_address = context.this_address();
            record_fact(contract_address, scope);
            delete_fact_collection(contract_address, scope, TYPE_ID, COLLECTION_ID);

            let collections = get_fact_collections_by_type(contract_address, scope, TYPE_ID);
            assert_eq(collections.len(), 0);
        });
    }

    #[test]
    unconstrained fn reading_unknown_collection_returns_none() {
        let (env, scope) = setup();
        env.private_context(|context| {
            let contract_address = context.this_address();
            let collection = get_fact_collection(contract_address, scope, TYPE_ID, COLLECTION_ID);
            assert(collection.is_none());
        });
    }

    #[test(should_fail_with = "not allowed to act as")]
    unconstrained fn cannot_record_for_other_contract() {
        let (env, scope) = setup();
        env.private_context(|context| {
            let other = AztecAddress::from_field(context.this_address().to_field() + 1);
            record_fact(other, scope);
        });
    }

    #[test(should_fail_with = "not in the allowed scopes list")]
    unconstrained fn cannot_record_for_an_account_outside_the_allowed_scopes() {
        let (env, _) = setup();
        env.private_context(|context| {
            let outsider = AztecAddress::from_field(context.this_address().to_field() + 1);
            record_fact(context.this_address(), FactScope::account(outsider));
        });
    }

    #[test]
    unconstrained fn re_recording_an_identical_fact_is_a_no_op() {
        let (env, scope) = setup();
        env.private_context(|context| {
            let contract_address = context.this_address();
            record_fact(contract_address, scope);
            record_fact(contract_address, scope);

            let collection = get_fact_collection(contract_address, scope, TYPE_ID, COLLECTION_ID).unwrap();
            assert_eq(collection.facts.len(), 1);
        });
    }

    #[test]
    unconstrained fn deleting_a_non_existing_collection_is_a_no_op() {
        let (env, scope) = setup();
        env.private_context(|context| {
            let contract_address = context.this_address();
            delete_fact_collection(contract_address, scope, TYPE_ID, COLLECTION_ID);

            assert(get_fact_collection(contract_address, scope, TYPE_ID, COLLECTION_ID).is_none());
        });
    }

    #[test]
    unconstrained fn recording_a_fact_after_delete_recreates_the_collection() {
        let (env, scope) = setup();
        env.private_context(|context| {
            let contract_address = context.this_address();

            record_fact(contract_address, scope);
            let collection_before_delete =
                get_fact_collection(contract_address, scope, TYPE_ID, COLLECTION_ID).unwrap();
            assert_eq(collection_before_delete.facts.len(), 1);

            delete_fact_collection(contract_address, scope, TYPE_ID, COLLECTION_ID);
            assert(get_fact_collection(contract_address, scope, TYPE_ID, COLLECTION_ID).is_none());

            record_fact(contract_address, scope);
            let collection_after_recreate =
                get_fact_collection(contract_address, scope, TYPE_ID, COLLECTION_ID).unwrap();
            assert_eq(collection_after_recreate.facts.len(), 1);
        });
    }

    #[test]
    unconstrained fn deserialize_payload_reads_back_a_serialized_value() {
        let env = TestEnvironment::new();
        env.utility_context(|_| {
            let payload = serialize_payload(PAYLOAD);
            assert_payload(payload);

            let value: [Field; 3] = deserialize_payload(payload);
            assert_eq(value, PAYLOAD);
        });
    }

    #[test(should_fail_with = "Fact payload has 2 fields, but the value's serialized length is 3")]
    unconstrained fn deserialize_payload_fails_on_a_shorter_payload() {
        let env = TestEnvironment::new();
        env.utility_context(|_| { let _: [Field; 3] = deserialize_payload(EphemeralArray::from_array([123, 456])); });
    }

    #[test(should_fail_with = "Fact payload has 4 fields, but the value's serialized length is 3")]
    unconstrained fn deserialize_payload_fails_on_a_longer_payload() {
        let env = TestEnvironment::new();
        env.utility_context(|_| {
            let _: [Field; 3] = deserialize_payload(EphemeralArray::from_array([123, 456, 789, 0]));
        });
    }
}
