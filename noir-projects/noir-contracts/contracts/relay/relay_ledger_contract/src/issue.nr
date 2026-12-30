use crate::RelayLedger;
use aztec::{
    context::PrivateContext,
    oracle::get_contract_instance::get_contract_instance,
    protocol::address::{AztecAddress, EthAddress},
};
use relay_request_lib::{request::{RelayDeployment, RelayRequest}, terms::{MAX_TARGET_ARGS_LEN, RelayTerms}};

global MAX_EXECUTION_WINDOW: u64 = 7 * 24 * 3600;
global MAX_LATENCY_WINDOW: u64 = 24 * 3600;

/// Issues a request for an L1 call, with an optional reward for a fast proof.
pub(crate) fn issue_relay<let N: u32>(
    context: &mut PrivateContext,
    terms: RelayTerms,
    salt: Field,
    payload_hash: Field,
    payload: [Field; N],
) -> Field {
    let anchor = context.get_anchor_block_header().timestamp();
    assert(payload_hash != 0, "A request for a call needs a payload hash");
    payload_hash.assert_max_bit_size::<248>();
    assert(terms.max_args_len <= MAX_TARGET_ARGS_LEN, "Arguments limit is too high");
    assert_deadline(terms.deadline, anchor, MAX_EXECUTION_WINDOW);
    if terms.latency_tip == 0 {
        assert(terms.latency_deadline == 0, "A latency deadline needs a latency tip");
    } else {
        assert_deadline(terms.latency_deadline, anchor, MAX_LATENCY_WINDOW);
    }
    issue(
        context,
        current_deployment(*context),
        get_app(*context),
        terms,
        salt,
        payload_hash,
        payload,
    )
}

/// Issues a request that only rewards a fast proof.
pub(crate) fn issue_proof(
    context: &mut PrivateContext,
    salt: Field,
    latency_tip: u128,
    latency_deadline: u64,
) -> Field {
    let anchor = context.get_anchor_block_header().timestamp();
    assert(latency_tip != 0, "A request for a proof needs a latency tip");
    assert_deadline(latency_deadline, anchor, MAX_LATENCY_WINDOW);
    let terms = RelayTerms::proof_only(latency_tip, latency_deadline);
    issue(
        context,
        current_deployment(*context),
        get_app(*context),
        terms,
        salt,
        0,
        [],
    )
}

/// Emits the effects of a request: its ID as a nullifier and as a message to the vault, and the call that pays for
/// it.
///
/// If the call reverts, the protocol discards the nullifier and the message, or the whole transaction if they are in
/// its setup phase. This needs all three to be in the same phase, which the callers ensure by not using
/// `#[allow_phase_change]`.
pub(crate) fn issue<let N: u32>(
    context: &mut PrivateContext,
    deployment: RelayDeployment,
    app: AztecAddress,
    terms: RelayTerms,
    salt: Field,
    payload_hash: Field,
    payload: [Field; N],
) -> Field {
    let (a, b) = terms.pack();
    let request_id = RelayRequest { app, salt, payload_hash, a, b }.id(deployment);
    context.push_nullifier_unsafe(request_id);
    context.message_portal(deployment.vault, request_id);

    let ledger = context.this_address();
    let debit = RelayLedger::at(ledger)._debit_v1(app, terms.reservation(), salt, payload_hash, a, b);
    context.call_public_function(ledger, debit.selector, debit.args.concat(payload), false);
    request_id
}

fn get_app(context: PrivateContext) -> AztecAddress {
    context.maybe_msg_sender().expect(f"Requests need a visible caller")
}

fn assert_deadline(deadline: u64, anchor: u64, max_window: u64) {
    assert(deadline > anchor, "Deadline is not after the anchor block");
    assert(deadline <= anchor + max_window, "Deadline is too far in the future");
}

/// Returns the pair of the ledger that runs, in a private function.
pub(crate) fn current_deployment(context: PrivateContext) -> RelayDeployment {
    let ledger = context.this_address();
    let vault = EthAddress::from_field(get_contract_instance(ledger).immutables_hash);
    assert(!vault.is_zero(), "The ledger has no vault");
    RelayDeployment { l1_chain_id: context.chain_id(), rollup_version: context.version(), ledger, vault }
}
