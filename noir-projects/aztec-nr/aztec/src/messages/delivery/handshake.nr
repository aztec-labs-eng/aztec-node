use crate::protocol::traits::{Deserialize, Packable, Serialize};

use crate::{
    context::PrivateContext,
    ephemeral::EphemeralArray,
    messages::{
        delivery::{messaging_secret_derivation::{compute_messaging_secret, MessagingSecretKind}, OnchainDeliveryMode},
        processing::provided_secret::ProvidedSecret,
    },
    oracle::call_utility_function::call_utility_function,
    protocol::{
        abis::function_selector::FunctionSelector, address::AztecAddress, hash::sha256_to_field, traits::ToField,
    },
    standard_addresses::STANDARD_HANDSHAKE_REGISTRY_ADDRESS,
};

/// Page size for handshake discovery pagination.
pub global MAX_HANDSHAKES_PER_PAGE: u32 = 32;

/// A paginated response of the handshakes discovered for a recipient.
#[derive(Deserialize, Serialize)]
pub struct HandshakePage {
    /// Each handshake's pre messaging secret for the calling contract (see
    /// [`messaging_secret_derivation`](crate::messages::delivery::messaging_secret_derivation)).
    pub items: BoundedVec<Field, MAX_HANDSHAKES_PER_PAGE>,
    pub total_count: u32,
}

/// The app-siloed handshake secrets the registry returns for a `(sender, recipient)` pair.
#[derive(Deserialize, Eq, Serialize)]
pub struct AppSiloedHandshakeSecrets {
    /// The handshake's pre messaging secret (see
    /// [`messaging_secret_derivation`](crate::messages::delivery::messaging_secret_derivation)), which the recipient
    /// can also derive.
    pub pre_messaging_secret: Field,
    /// A secret only the sender knows, which keeps anyone else from emitting the sender's constrained-delivery sequence
    /// nullifiers. It derives from a random secret stored in the sender's handshake note and never shared with the
    /// recipient.
    pub sender_only: Field,
}

impl AppSiloedHandshakeSecrets {
    /// Returns the messaging secret of the handshake's messages.
    pub fn messaging_secret(self) -> Field {
        compute_messaging_secret(MessagingSecretKind::handshake(), self.pre_messaging_secret)
    }
}

global NON_INTERACTIVE_HANDSHAKE_KIND: u8 = 1;
global INTERACTIVE_HANDSHAKE_KIND: u8 = 2;

/// How a handshake was established and what it guarantees.
#[derive(Deserialize, Eq, Packable, Serialize)]
pub struct HandshakeDetails {
    kind: u8,
    post_quantum: bool,
    supports_constrained_delivery: bool,
}

impl HandshakeDetails {
    /// The details of a handshake the sender established alone.
    pub fn non_interactive() -> Self {
        Self { kind: NON_INTERACTIVE_HANDSHAKE_KIND, post_quantum: false, supports_constrained_delivery: true }
    }

    /// The details of a handshake the recipient signed.
    pub fn interactive() -> Self {
        Self { kind: INTERACTIVE_HANDSHAKE_KIND, post_quantum: true, supports_constrained_delivery: true }
    }

    /// Whether the handshake's secret stays private from someone able to break elliptic curve keys, for example with a
    /// quantum computer.
    pub(crate) fn is_post_quantum(self) -> bool {
        self.post_quantum
    }
}

/// A handshake the registry stores, as the calling contract sees it.
#[derive(Deserialize, Eq, Serialize)]
pub struct AppSiloedHandshake {
    /// The handshake's secrets, siloed to the calling contract.
    pub secrets: AppSiloedHandshakeSecrets,
    pub details: HandshakeDetails,
}

/// A handshake a sender has already established with a recipient.
pub(crate) struct ExistingHandshake {
    pub(crate) post_quantum: bool,
}

pub(crate) global PROVIDED_SECRETS_ARRAY_BASE_SLOT: Field =
    sha256_to_field("AZTEC_NR::PROVIDED_SECRETS_ARRAY_BASE_SLOT".as_bytes());

// This module cannot import the handshake registry interface because the registry contract depends on aztec-nr. These
// selector constants pin the registry ABI surface this library calls. The registry's test suite compares them against
// its macro-generated `HandshakeRegistry::at(...).method(...).selector` values so signature drift fails in tests.
pub global GET_APP_SILOED_HANDSHAKE_SELECTOR: FunctionSelector =
    comptime { FunctionSelector::from_signature("get_app_siloed_handshake((Field),(Field))") };
pub global NON_INTERACTIVE_HANDSHAKE_SELECTOR: FunctionSelector =
    comptime { FunctionSelector::from_signature("non_interactive_handshake((Field),(Field))") };
pub global INTERACTIVE_HANDSHAKE_SELECTOR: FunctionSelector =
    comptime { FunctionSelector::from_signature("interactive_handshake((Field),(Field))") };
pub global GET_HANDSHAKES_SELECTOR: FunctionSelector =
    comptime { FunctionSelector::from_signature("get_handshakes((Field),u32)") };
pub global VALIDATE_HANDSHAKE_SELECTOR: FunctionSelector =
    comptime { FunctionSelector::from_signature("validate_handshake((Field),(Field),(Field,Field))") };

/// Reads the existing handshake for `(sender, recipient)` from the registry.
///
/// Returns `None` when no handshake has been registered for the pair yet, in which case the caller decides how to
/// source a messaging secret (see [`super::tag::resolve_onchain_delivery_secrets`]).
pub(crate) unconstrained fn get_app_siloed_handshake(
    registry: AztecAddress,
    sender: AztecAddress,
    recipient: AztecAddress,
) -> Option<AppSiloedHandshake> {
    let returns = call_utility_function(
        registry,
        GET_APP_SILOED_HANDSHAKE_SELECTOR,
        [sender.to_field(), recipient.to_field()],
    );
    Deserialize::deserialize(returns)
}

/// Establishes a non-interactive handshake for `(sender, recipient)` and returns its app-siloed secrets.
///
/// The registry inserts a fresh handshake note and returns the app-siloed secrets. The constrained return value is the
/// source of truth for the secrets, so constrained delivery anchoring a newly established handshake needs no separate
/// call to the registry's `validate_handshake`.
///
/// Any handshake already registered for the pair is overwritten.
pub(crate) fn create_non_interactive_handshake(
    context: &mut PrivateContext,
    registry: AztecAddress,
    sender: AztecAddress,
    recipient: AztecAddress,
) -> AppSiloedHandshakeSecrets {
    context
        .call_private_function(registry, NON_INTERACTIVE_HANDSHAKE_SELECTOR, [sender.to_field(), recipient.to_field()])
        .get_preimage()
}

/// Establishes an interactive handshake for `(sender, recipient)` and returns its app-siloed secrets.
///
/// As with [`create_non_interactive_handshake`], the constrained return value is the source of truth for the secrets.
///
/// Any handshake already registered for the pair is overwritten.
pub(crate) fn create_interactive_handshake(
    context: &mut PrivateContext,
    registry: AztecAddress,
    sender: AztecAddress,
    recipient: AztecAddress,
) -> AppSiloedHandshakeSecrets {
    context
        .call_private_function(registry, INTERACTIVE_HANDSHAKE_SELECTOR, [sender.to_field(), recipient.to_field()])
        .get_preimage()
}

/// Derives the messaging secrets of `recipient`'s handshakes that the HandshakeRegistry discovered.
///
/// Pass these to `with_provided_secrets` of
/// [`SyncSecretsOptions`](crate::messages::discovery::sync_secrets_options::SyncSecretsOptions) to find the logs tagged
/// with them.
pub unconstrained fn get_handshake_messaging_secrets(recipient: AztecAddress) -> EphemeralArray<ProvidedSecret> {
    let provided_secrets = EphemeralArray::<ProvidedSecret>::empty_at(PROVIDED_SECRETS_ARRAY_BASE_SLOT);

    let mut page_offset: u32 = 0;
    let mut has_more = true;
    while has_more {
        let page = fetch_handshake_page(recipient, page_offset);

        for j in 0..page.items.len() {
            let secret = compute_messaging_secret(MessagingSecretKind::handshake(), page.items.get(j));
            // Handshakes are mode-agnostic; emit one entry per on-chain tag domain for PXE to scan.
            provided_secrets.push(ProvidedSecret { secret, mode: OnchainDeliveryMode::onchain_unconstrained() });
            provided_secrets.push(ProvidedSecret { secret, mode: OnchainDeliveryMode::onchain_constrained() });
        }

        page_offset += page.items.len();
        has_more = page_offset < page.total_count;
    }

    provided_secrets
}

/// Calls the HandshakeRegistry's `get_handshakes` utility function and deserializes the response.
unconstrained fn fetch_handshake_page(recipient: AztecAddress, page_offset: u32) -> HandshakePage {
    let args: [Field; 2] = [recipient.to_field(), page_offset as Field];
    let response = call_utility_function(
        STANDARD_HANDSHAKE_REGISTRY_ADDRESS,
        GET_HANDSHAKES_SELECTOR,
        args,
    );
    HandshakePage::deserialize(response)
}

mod test {
    use crate::messages::delivery::handshake::{get_handshake_messaging_secrets, HandshakePage, MAX_HANDSHAKES_PER_PAGE};
    use crate::messages::delivery::{
        messaging_secret_derivation::{compute_messaging_secret, MessagingSecretKind},
        OnchainDeliveryMode,
    };
    use crate::protocol::{address::AztecAddress, traits::{FromField, Serialize}};
    use crate::test::helpers::test_environment::TestEnvironment;
    use std::test::OracleMock;

    fn handshake_messaging_secret(pre_messaging_secret: Field) -> Field {
        compute_messaging_secret(MessagingSecretKind::handshake(), pre_messaging_secret)
    }

    #[test]
    unconstrained fn get_handshake_messaging_secrets_returns_secrets_from_single_page() {
        let env = TestEnvironment::new();
        let recipient = AztecAddress::from_field(1);
        let contract_address = AztecAddress { inner: 0xdeadbeef };

        env.utility_context_at(contract_address, |_| {
            let secret_a: Field = 111;
            let secret_b: Field = 222;
            let mut items: BoundedVec<Field, MAX_HANDSHAKES_PER_PAGE> = BoundedVec::new();
            items.push(secret_a);
            items.push(secret_b);
            let page = HandshakePage { items, total_count: 2 };
            let _ = OracleMock::mock("aztec_utl_callUtilityFunction").returns(page.serialize());

            let secrets = get_handshake_messaging_secrets(recipient);

            assert_eq(secrets.len(), 4);
            assert_eq(secrets.get(0).secret, handshake_messaging_secret(secret_a));
            assert(secrets.get(0).mode == OnchainDeliveryMode::onchain_unconstrained());
            assert_eq(secrets.get(1).secret, handshake_messaging_secret(secret_a));
            assert(secrets.get(1).mode == OnchainDeliveryMode::onchain_constrained());
            assert_eq(secrets.get(2).secret, handshake_messaging_secret(secret_b));
            assert(secrets.get(2).mode == OnchainDeliveryMode::onchain_unconstrained());
            assert_eq(secrets.get(3).secret, handshake_messaging_secret(secret_b));
            assert(secrets.get(3).mode == OnchainDeliveryMode::onchain_constrained());
        });
    }

    #[test]
    unconstrained fn get_handshake_messaging_secrets_fetches_multiple_pages() {
        let env = TestEnvironment::new();
        let recipient = AztecAddress::from_field(1);
        let contract_address = AztecAddress { inner: 0xdeadbeef };

        env.utility_context_at(contract_address, |_| {
            let mut page_1_items: BoundedVec<Field, MAX_HANDSHAKES_PER_PAGE> = BoundedVec::new();
            page_1_items.push(111);
            page_1_items.push(222);
            let page_1 = HandshakePage { items: page_1_items, total_count: 3 };

            let mut page_2_items: BoundedVec<Field, MAX_HANDSHAKES_PER_PAGE> = BoundedVec::new();
            page_2_items.push(333);
            let page_2 = HandshakePage { items: page_2_items, total_count: 3 };

            let _ = OracleMock::mock("aztec_utl_callUtilityFunction").returns(page_1.serialize()).times(1);
            let _ = OracleMock::mock("aztec_utl_callUtilityFunction").returns(page_2.serialize()).times(1);

            let secrets = get_handshake_messaging_secrets(recipient);
            assert_eq(secrets.len(), 6);
            assert_eq(secrets.get(0).secret, handshake_messaging_secret(111));
            assert(secrets.get(0).mode == OnchainDeliveryMode::onchain_unconstrained());
            assert_eq(secrets.get(1).secret, handshake_messaging_secret(111));
            assert(secrets.get(1).mode == OnchainDeliveryMode::onchain_constrained());
            assert_eq(secrets.get(2).secret, handshake_messaging_secret(222));
            assert(secrets.get(2).mode == OnchainDeliveryMode::onchain_unconstrained());
            assert_eq(secrets.get(3).secret, handshake_messaging_secret(222));
            assert(secrets.get(3).mode == OnchainDeliveryMode::onchain_constrained());
            assert_eq(secrets.get(4).secret, handshake_messaging_secret(333));
            assert(secrets.get(4).mode == OnchainDeliveryMode::onchain_unconstrained());
            assert_eq(secrets.get(5).secret, handshake_messaging_secret(333));
            assert(secrets.get(5).mode == OnchainDeliveryMode::onchain_constrained());
        });
    }

    #[test]
    unconstrained fn get_handshake_messaging_secrets_returns_empty_when_there_are_no_handshakes() {
        let env = TestEnvironment::new();
        let recipient = AztecAddress::from_field(1);
        let contract_address = AztecAddress { inner: 0xdeadbeef };

        env.utility_context_at(contract_address, |_| {
            let page = HandshakePage { items: BoundedVec::new(), total_count: 0 };
            let _ = OracleMock::mock("aztec_utl_callUtilityFunction").returns(page.serialize());

            assert_eq(get_handshake_messaging_secrets(recipient).len(), 0);
        });
    }
}
