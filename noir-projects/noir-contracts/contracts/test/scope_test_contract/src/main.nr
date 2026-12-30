use aztec::macros::aztec;

/// A simple contract for testing scope isolation on TXE.
/// Uses PrivateImmutable to store a single note per owner. Only owners should be
/// able to initialize their own notes, since their nsk are needed to do so
#[aztec]
pub contract ScopeTest {
    use aztec::{
        keys::getters::{get_public_keys, KeyType, try_get_sk_app},
        macros::{functions::{external, initializer, view}, storage::storage},
        messages::delivery::MessageDelivery,
        protocol::address::AztecAddress,
        state_vars::{Owned, PrivateImmutable},
    };

    use field_note::FieldNote;

    #[storage]
    struct Storage<Context> {
        note: Owned<PrivateImmutable<FieldNote, Context>, Context>,
    }

    #[initializer]
    #[external("private")]
    fn constructor() {}

    /// Creates a note with the given value for the specified owner.
    /// The note is delivered to the owner so they can discover it.
    #[external("private")]
    fn create_note(owner: AztecAddress, value: Field) {
        let note = FieldNote { value };
        self.storage.note.at(owner).initialize(note).deliver(MessageDelivery::onchain_unconstrained());
    }

    /// Creates a note for `owner`, delivered to `recipient` instead.
    #[external("private")]
    fn create_note_delivered_to(owner: AztecAddress, recipient: AztecAddress, value: Field) {
        let note = FieldNote { value };
        self.storage.note.at(owner).initialize(note).deliver_to(recipient, MessageDelivery::onchain_unconstrained());
    }

    /// Reads the note owned by the specified owner and returns its value.
    /// We are not making this a `view` function on purpose, so that we can test scoping a non-static call
    #[external("private")]
    fn read_note(owner: AztecAddress) -> Field {
        let note = self.storage.note.at(owner).get_note();
        note.value
    }

    /// Reads the note owned by the specified owner (view function).
    #[external("private")]
    #[view]
    fn view_note(owner: AztecAddress) -> Field {
        let note = self.storage.note.at(owner).get_note();
        note.value
    }

    /// Returns the hash of the given owner's master nullifier public key.
    /// Will fail if the caller is not authorized to access the owner's keys.
    #[external("private")]
    fn get_npk_m_hash(owner: AztecAddress) -> Field {
        get_public_keys(owner).npk_m_hash
    }

    /// Requests the nullifier hiding key for the owner of the master nullifier public key that hashes to `npk_m_hash`.
    /// Will fail if the caller is not authorized to access the owner's keys.
    #[external("private")]
    fn get_nhk(npk_m_hash: Field) -> Field {
        self.context.request_nhk_app(npk_m_hash)
    }

    /// Reads the note owned by the specified owner via a utility function.
    #[external("utility")]
    unconstrained fn read_note_utility(owner: AztecAddress) -> Field {
        let note = self.storage.note.at(owner).view_note();
        note.value
    }

    /// Returns the hash of the given owner's master nullifier public key via a utility function.
    /// Will fail if the caller is not authorized to access the owner's keys.
    #[external("utility")]
    unconstrained fn get_npk_m_hash_utility(owner: AztecAddress) -> Field {
        get_public_keys(owner).npk_m_hash
    }

    /// Requests the nullifier hiding key for the owner of the master nullifier public key that hashes to `npk_m_hash`
    /// via a utility function.
    /// Will fail if the caller is not authorized to access the owner's keys.
    #[external("utility")]
    unconstrained fn get_nhk_utility(npk_m_hash: Field) -> Field {
        try_get_sk_app(npk_m_hash, KeyType::nullifier_hiding()).expect(
            f"Key validation request denied: no scoped account has a key with hash {npk_m_hash}",
        )
    }

    mod test {
        use crate::ScopeTest;
        use aztec::{
            protocol::address::AztecAddress,
            test::helpers::test_environment::{
                CallPrivateOptions, ExecuteUtilityOptions, TestEnvironment, ViewPrivateOptions,
            },
        };

        unconstrained fn setup() -> (TestEnvironment, AztecAddress) {
            let mut env = TestEnvironment::new();
            let deployer = env.create_light_account();

            // Deploy the contract
            let contract_address =
                env.deploy("ScopeTest").with_private_initializer(deployer, ScopeTest::interface().constructor());

            (env, contract_address)
        }

        /// Creates a note for `owner` and has `owner` read it, which makes PXE discover it.
        ///
        /// Tests that check that a note outside the scopes cannot be read need it to be discovered first: a note that
        /// was never discovered cannot be read either, so they would pass even if the scopes hid nothing.
        unconstrained fn create_and_read_note(
            env: TestEnvironment,
            contract_address: AztecAddress,
            owner: AztecAddress,
            value: Field,
        ) {
            env.call_private(owner, ScopeTest::at(contract_address).create_note(owner, value));

            let read_value = env.view_private(owner, ScopeTest::at(contract_address).view_note(owner));
            assert_eq(read_value, value);
        }

        /// Returns the hash of `owner`'s master nullifier public key, read with `owner` in scope.
        unconstrained fn read_npk_m_hash(
            env: TestEnvironment,
            contract_address: AztecAddress,
            owner: AztecAddress,
        ) -> Field {
            env.execute_utility([owner], ScopeTest::at(contract_address).get_npk_m_hash_utility(owner))
        }

        #[test]
        unconstrained fn owner_can_read_own_notes() {
            let (mut env, contract_address) = setup();

            let alice = env.create_light_account();
            let value: Field = 42;

            // Alice creates a note for herself (delivered encrypted to her)
            env.call_private(alice, ScopeTest::at(contract_address).create_note(alice, value));

            // Alice can read her own note
            let read_value = env.call_private(alice, ScopeTest::at(contract_address).read_note(alice));
            assert_eq(read_value, value);
        }

        #[test(should_fail_with = "Public keys not registered for account")]
        unconstrained fn bob_cannot_read_alice_public_keys() {
            let (mut env, contract_address) = setup();

            let alice = env.create_light_account();
            let bob = env.create_light_account();

            let _ = env.call_private(bob, ScopeTest::at(contract_address).get_npk_m_hash(alice));
        }

        #[test(should_fail_with = "Key validation request denied")]
        unconstrained fn bob_cannot_access_alice_nullifier_hiding_key() {
            let (mut env, contract_address) = setup();

            let alice = env.create_light_account();
            let bob = env.create_light_account();
            let alice_npk_m_hash = read_npk_m_hash(env, contract_address, alice);

            let _ = env.call_private(bob, ScopeTest::at(contract_address).get_nhk(alice_npk_m_hash));
        }

        #[test(should_fail_with = "Failed to get a note")]
        unconstrained fn bob_cannot_read_alice_notes() {
            let (mut env, contract_address) = setup();

            let alice = env.create_light_account();
            let bob = env.create_light_account();
            let value: Field = 42;

            create_and_read_note(env, contract_address, alice, value);

            let _read_value = env.call_private(bob, ScopeTest::at(contract_address).read_note(alice));
        }

        #[test]
        unconstrained fn bob_can_read_own_notes_after_receiving_alice_note() {
            let (mut env, contract_address) = setup();

            let alice = env.create_light_account();
            let bob = env.create_light_account();
            let alice_value: Field = 42;
            let bob_value: Field = 7;

            env.call_private(bob, ScopeTest::at(contract_address).create_note(bob, bob_value));

            // Bob can't compute the nullifier of Alice's note, since her nullifier hiding key is outside his scope, so
            // his sync must skip it instead of failing.
            env.call_private(alice, ScopeTest::at(contract_address).create_note_delivered_to(alice, bob, alice_value));

            let read_value = env.call_private(bob, ScopeTest::at(contract_address).read_note(bob));
            assert_eq(read_value, bob_value);
        }

        #[test]
        unconstrained fn bob_can_read_alice_notes_with_additional_scopes() {
            let (mut env, contract_address) = setup();

            let alice = env.create_light_account();
            let bob = env.create_light_account();
            let value: Field = 42;

            env.call_private(alice, ScopeTest::at(contract_address).create_note(alice, value));

            let read_value = env.call_private_opts(
                bob,
                CallPrivateOptions::new().with_additional_scopes([alice]),
                ScopeTest::at(contract_address).read_note(alice),
            );
            assert_eq(read_value, value);
        }

        #[test]
        unconstrained fn owner_can_view_own_notes() {
            let (mut env, contract_address) = setup();

            let alice = env.create_light_account();
            let value: Field = 42;

            env.call_private(alice, ScopeTest::at(contract_address).create_note(alice, value));

            let read_value = env.view_private(alice, ScopeTest::at(contract_address).view_note(alice));
            assert_eq(read_value, value);
        }

        #[test(should_fail_with = "Failed to get a note")]
        unconstrained fn bob_cannot_view_alice_notes() {
            let (mut env, contract_address) = setup();

            let alice = env.create_light_account();
            let bob = env.create_light_account();
            let value: Field = 42;

            create_and_read_note(env, contract_address, alice, value);

            let _read_value = env.view_private(bob, ScopeTest::at(contract_address).view_note(alice));
        }

        #[test]
        unconstrained fn bob_can_view_alice_notes_with_additional_scopes() {
            let (mut env, contract_address) = setup();

            let alice = env.create_light_account();
            let bob = env.create_light_account();
            let value: Field = 42;

            env.call_private(alice, ScopeTest::at(contract_address).create_note(alice, value));

            let read_value = env.view_private_opts(
                bob,
                ViewPrivateOptions::new().with_additional_scopes([alice]),
                ScopeTest::at(contract_address).view_note(alice),
            );
            assert_eq(read_value, value);
        }

        #[test]
        unconstrained fn utility_can_read_notes_of_scoped_account() {
            let (mut env, contract_address) = setup();

            let alice = env.create_light_account();
            let value: Field = 42;

            env.call_private(alice, ScopeTest::at(contract_address).create_note(alice, value));

            let read_value = env.execute_utility([alice], ScopeTest::at(contract_address).read_note_utility(alice));
            assert_eq(read_value, value);
        }

        #[test]
        unconstrained fn utility_can_read_notes_of_every_scoped_account() {
            let (mut env, contract_address) = setup();

            let alice = env.create_light_account();
            let bob = env.create_light_account();
            let alice_value: Field = 42;
            let bob_value: Field = 7;

            env.call_private(alice, ScopeTest::at(contract_address).create_note(alice, alice_value));
            env.call_private(bob, ScopeTest::at(contract_address).create_note(bob, bob_value));

            let scopes = [alice, bob];
            let read_alice_value =
                env.execute_utility(scopes, ScopeTest::at(contract_address).read_note_utility(alice));
            assert_eq(read_alice_value, alice_value);
            let read_bob_value = env.execute_utility(scopes, ScopeTest::at(contract_address).read_note_utility(bob));
            assert_eq(read_bob_value, bob_value);
        }

        #[test(should_fail_with = "Failed to get a note")]
        unconstrained fn utility_cannot_read_notes_of_unscoped_account() {
            let (mut env, contract_address) = setup();

            let alice = env.create_light_account();
            let bob = env.create_light_account();
            let value: Field = 42;

            create_and_read_note(env, contract_address, alice, value);

            let _ = env.execute_utility([bob], ScopeTest::at(contract_address).read_note_utility(alice));
        }

        #[test(should_fail_with = "Failed to get a note")]
        unconstrained fn utility_cannot_read_notes_with_no_scopes() {
            let (mut env, contract_address) = setup();

            let alice = env.create_light_account();
            let value: Field = 42;

            create_and_read_note(env, contract_address, alice, value);

            let _ = env.execute_utility([], ScopeTest::at(contract_address).read_note_utility(alice));
        }

        #[test]
        unconstrained fn utility_can_access_nullifier_hiding_key_of_scoped_account() {
            let (mut env, contract_address) = setup();

            let alice = env.create_light_account();
            let alice_npk_m_hash = read_npk_m_hash(env, contract_address, alice);

            let nhk = env.execute_utility([alice], ScopeTest::at(contract_address).get_nhk_utility(alice_npk_m_hash));
            assert_eq(nhk, env.call_private(alice, ScopeTest::at(contract_address).get_nhk(alice_npk_m_hash)));
        }

        #[test(should_fail_with = "Public keys not registered for account")]
        unconstrained fn utility_cannot_read_public_keys_of_unscoped_account() {
            let (mut env, contract_address) = setup();

            let alice = env.create_light_account();
            let bob = env.create_light_account();

            let _ = env.execute_utility([bob], ScopeTest::at(contract_address).get_npk_m_hash_utility(alice));
        }

        #[test(should_fail_with = "Key validation request denied")]
        unconstrained fn utility_cannot_access_nullifier_hiding_key_of_unscoped_account() {
            let (mut env, contract_address) = setup();

            let alice = env.create_light_account();
            let bob = env.create_light_account();
            let alice_npk_m_hash = read_npk_m_hash(env, contract_address, alice);

            let _ = env.execute_utility([bob], ScopeTest::at(contract_address).get_nhk_utility(alice_npk_m_hash));
        }

        #[test(should_fail_with = "Public keys not registered for account")]
        unconstrained fn utility_cannot_read_public_keys_of_unscoped_from() {
            let (mut env, contract_address) = setup();

            let alice = env.create_light_account();
            let bob = env.create_light_account();

            let _ = env.execute_utility_opts(
                [bob],
                ExecuteUtilityOptions::new().with_from(alice),
                ScopeTest::at(contract_address).get_npk_m_hash_utility(alice),
            );
        }

        #[test(should_fail_with = "Key validation request denied")]
        unconstrained fn utility_cannot_access_nullifier_hiding_key_of_unscoped_from() {
            let (mut env, contract_address) = setup();

            let alice = env.create_light_account();
            let bob = env.create_light_account();
            let alice_npk_m_hash = read_npk_m_hash(env, contract_address, alice);

            let _ = env.execute_utility_opts(
                [bob],
                ExecuteUtilityOptions::new().with_from(alice),
                ScopeTest::at(contract_address).get_nhk_utility(alice_npk_m_hash),
            );
        }

        #[test]
        unconstrained fn utility_can_access_nullifier_hiding_key_of_scoped_from() {
            let (mut env, contract_address) = setup();

            let alice = env.create_light_account();
            let bob = env.create_light_account();
            let alice_npk_m_hash = read_npk_m_hash(env, contract_address, alice);

            let nhk = env.execute_utility_opts(
                [bob, alice],
                ExecuteUtilityOptions::new().with_from(alice),
                ScopeTest::at(contract_address).get_nhk_utility(alice_npk_m_hash),
            );
            assert_eq(nhk, env.call_private(alice, ScopeTest::at(contract_address).get_nhk(alice_npk_m_hash)));
        }
    }
}
