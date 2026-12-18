use aztec::{macros::notes::note, protocol::traits::{Deserialize, Packable, Serialize}};

/// A note with `Option` and `BoundedVec` fields.
///
/// `amount` packs to two fields and `values` to four, so `tag` lives at packed index 6.
#[derive(Deserialize, Eq, Packable, Serialize)]
#[note]
pub struct OptionAndVecNote {
    amount: Option<u64>,
    values: BoundedVec<u64, 3>,
    tag: Field,
}

mod test {
    use super::OptionAndVecNote;
    use aztec::{
        note::{note_getter_options::NoteGetterOptions, note_interface::NoteProperties},
        protocol::{address::AztecAddress, traits::Packable},
        state_vars::{OwnedStateVariable, PrivateSet},
        test::helpers::test_environment::TestEnvironment,
    };

    global STORAGE_SLOT: Field = 17;
    global TAG: Field = 66;

    unconstrained fn setup() -> (TestEnvironment, AztecAddress) {
        let mut env = TestEnvironment::new();
        let owner = env.create_light_account();
        (env, owner)
    }

    /// Returns `note` as read back in a later transaction.
    ///
    /// The note is inserted in a transaction and discovered from its message before it is read.
    unconstrained fn insert_and_get_settled(
        env: TestEnvironment,
        owner: AztecAddress,
        note: OptionAndVecNote,
    ) -> OptionAndVecNote {
        let note_message = env.private_context(|context| {
            let set: PrivateSet<OptionAndVecNote, _> = PrivateSet::new(context, STORAGE_SLOT, owner);
            set.insert(note)
        });

        env.discover_note(note_message);

        env.private_context(|context| {
            let set: PrivateSet<OptionAndVecNote, _> = PrivateSet::new(context, STORAGE_SLOT, owner);
            let notes = set.get_notes(NoteGetterOptions::new());

            assert_eq(notes.len(), 1);
            notes.get(0).note
        })
    }

    #[test]
    unconstrained fn selector_indices_match_packed_layout() {
        let props = OptionAndVecNote::properties();
        assert_eq(props.amount.index, 0);
        assert_eq(props.values.index, 2);
        assert_eq(props.tag.index, 6);

        let note = OptionAndVecNote { amount: Option::some(5), values: BoundedVec::from_array([7, 8]), tag: TAG };
        assert_eq(note.pack(), [1, 5, 7, 8, 0, 2, TAG]);
    }

    #[test]
    unconstrained fn insert_and_get_settled_with_some_zero_and_partial_vec() {
        let (env, owner) = setup();
        let note = OptionAndVecNote { amount: Option::some(0), values: BoundedVec::from_array([7, 8]), tag: TAG };
        assert_eq(insert_and_get_settled(env, owner, note), note);
    }

    #[test]
    unconstrained fn insert_and_get_settled_with_none_and_empty_vec() {
        let (env, owner) = setup();
        let note = OptionAndVecNote { amount: Option::none(), values: BoundedVec::new(), tag: TAG };
        assert_eq(insert_and_get_settled(env, owner, note), note);
    }
}
