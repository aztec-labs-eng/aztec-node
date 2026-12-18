use crate::{SelectedSecretKinds, SyncSecretsTest};
use aztec::ephemeral::EphemeralArray;
use aztec::oracle::capsules;
use aztec::test::helpers::test_environment::TestEnvironment;

global RECIPIENT_TSK_NOTE_VALUE: Field = 1;
global ADDRESS_DERIVED_NOTE_VALUE: Field = 2;

#[test]
unconstrained fn sync_with_no_kind_finds_no_note() {
    let values = sync_and_get_note_values(
        SelectedSecretKinds { recipient_tsk: false, address_derived: false },
    );

    assert_eq(values.len(), 0);
}

#[test]
unconstrained fn sync_with_recipient_tsk_finds_only_its_note() {
    let values = sync_and_get_note_values(
        SelectedSecretKinds { recipient_tsk: true, address_derived: false },
    );

    assert_eq(values.len(), 1);
    assert_eq(values.get(0), RECIPIENT_TSK_NOTE_VALUE);
}

#[test]
unconstrained fn sync_with_address_derived_finds_only_its_note() {
    let values = sync_and_get_note_values(
        SelectedSecretKinds { recipient_tsk: false, address_derived: true },
    );

    assert_eq(values.len(), 1);
    assert_eq(values.get(0), ADDRESS_DERIVED_NOTE_VALUE);
}

#[test]
unconstrained fn sync_with_both_kinds_finds_both_notes() {
    let values = sync_and_get_note_values(
        SelectedSecretKinds { recipient_tsk: true, address_derived: true },
    );

    assert_eq(values.len(), 2);
    assert(values.any(|value| value == RECIPIENT_TSK_NOTE_VALUE));
    assert(values.any(|value| value == ADDRESS_DERIVED_NOTE_VALUE));
}

/// Delivers one note with each kind of messaging secret, then returns the notes a sync with `selected_kinds` finds.
unconstrained fn sync_and_get_note_values(selected_kinds: SelectedSecretKinds) -> EphemeralArray<Field> {
    let mut env = TestEnvironment::new();
    let owner = env.create_light_account();
    let contract_address = env.deploy("SyncSecretsTest").without_initializer();
    let test_contract = SyncSecretsTest::at(contract_address);

    env.utility_context_at(contract_address, |_| {
        capsules::store(
            contract_address,
            crate::SELECTED_SECRET_KINDS_SLOT,
            selected_kinds,
            owner,
        );
    });

    env.call_private(owner, test_contract.create_note_via_recipient_tsk_secret(owner, RECIPIENT_TSK_NOTE_VALUE));
    env.call_private(owner, test_contract.create_note_via_address_derived_secret(owner, ADDRESS_DERIVED_NOTE_VALUE));

    env.execute_utility([owner], test_contract.get_note_values(owner))
}
