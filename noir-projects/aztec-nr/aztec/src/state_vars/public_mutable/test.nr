use crate::{context::{PublicContext, UtilityContext}, state_vars::{PublicMutable, StateVariable}};
use crate::test::{helpers::test_environment::TestEnvironment, mocks::MockStruct};
use std::mem::zeroed;

global storage_slot: Field = 7;

fn in_public(context: PublicContext) -> PublicMutable<MockStruct, PublicContext> {
    PublicMutable::new(context, storage_slot)
}

fn in_utility(context: UtilityContext) -> PublicMutable<MockStruct, UtilityContext> {
    PublicMutable::new(context, storage_slot)
}

fn option_in_public(context: PublicContext) -> PublicMutable<Option<u64>, PublicContext> {
    PublicMutable::new(context, storage_slot)
}

fn bounded_vec_in_public(context: PublicContext) -> PublicMutable<BoundedVec<u64, 3>, PublicContext> {
    PublicMutable::new(context, storage_slot)
}

#[test]
unconstrained fn read_uninitialized_public_returns_zero() {
    let env = TestEnvironment::new();

    env.public_context(|context| {
        let state_var = in_public(context);
        assert_eq(state_var.read(), zeroed());
    });
}

#[test]
unconstrained fn read_uninitialized_utility_returns_default() {
    let env = TestEnvironment::new();

    env.utility_context(|context| {
        let state_var = in_utility(context);
        assert_eq(state_var.read(), zeroed());
    });
}

#[test]
unconstrained fn read_uninitialized_option_public_returns_none() {
    let env = TestEnvironment::new();

    env.public_context(|context| {
        let state_var = option_in_public(context);
        assert_eq(state_var.read(), Option::none());
    });
}

#[test]
unconstrained fn read_uninitialized_bounded_vec_public_returns_empty() {
    let env = TestEnvironment::new();

    env.public_context(|context| {
        let state_var = bounded_vec_in_public(context);
        assert_eq(state_var.read(), BoundedVec::new());
    });
}

#[test]
unconstrained fn write_read_public_same_tx() {
    let env = TestEnvironment::new();

    env.public_context(|context| {
        let state_var = in_public(context);
        let value = MockStruct::new(5, 6);

        state_var.write(value);
        assert_eq(state_var.read(), value);
    });
}

#[test]
unconstrained fn write_read_public_other_tx() {
    let env = TestEnvironment::new();

    let value = MockStruct::new(5, 6);

    env.public_context(|context| {
        let state_var = in_public(context);
        state_var.write(value);
    });

    env.public_context(|context| {
        let state_var = in_public(context);
        assert_eq(state_var.read(), value);
    });
}

#[test]
unconstrained fn write_read_option_public_other_tx() {
    let env = TestEnvironment::new();

    let value = Option::some(5);

    env.public_context(|context| {
        let state_var = option_in_public(context);
        state_var.write(value);
    });

    env.public_context(|context| {
        let state_var = option_in_public(context);
        assert_eq(state_var.read(), value);
    });
}

#[test]
unconstrained fn write_read_bounded_vec_public_other_tx() {
    let env = TestEnvironment::new();

    let value = BoundedVec::from_array([7, 8]);

    env.public_context(|context| {
        let state_var = bounded_vec_in_public(context);
        state_var.write(value);
    });

    env.public_context(|context| {
        let state_var = bounded_vec_in_public(context);
        assert_eq(state_var.read(), value);
    });
}

#[test]
unconstrained fn write_read_utility() {
    let env = TestEnvironment::new();
    let value = MockStruct::new(5, 6);

    env.public_context(|context| {
        let state_var = in_public(context);
        state_var.write(value);
    });

    env.utility_context(|context| {
        let state_var = in_utility(context);
        assert_eq(state_var.read(), value);
    });
}
