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

/// Page size of the handshake registry's paginated responses.
pub global MAX_HANDSHAKES_PER_PAGE: u32 = 32;

/// A page of handshakes, as the HandshakeRegistry returns it.
///
/// Its `get_outgoing_handshakes` returns pages of [`OutgoingHandshake`]s (see [`GET_OUTGOING_HANDSHAKES_SELECTOR`]),
/// and its `get_incoming_handshakes` pages of [`IncomingHandshake`]s (see [`GET_INCOMING_HANDSHAKES_SELECTOR`]).
#[derive(Deserialize, Serialize)]
pub struct HandshakePage<Item> {
    pub items: BoundedVec<Item, MAX_HANDSHAKES_PER_PAGE>,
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
global POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_KIND: u8 = 3;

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

    /// The details of a post-quantum handshake the sender established alone.
    pub fn post_quantum_non_interactive() -> Self {
        Self {
            kind: POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_KIND,
            post_quantum: true,
            supports_constrained_delivery: false,
        }
    }

    /// Whether the handshake's secret stays private from someone able to break elliptic curve keys, for example with a
    /// quantum computer.
    pub(crate) fn is_post_quantum(self) -> bool {
        self.post_quantum
    }

    /// Whether messages can be delivered with the handshake's secret under constrained delivery.
    pub fn supports_constrained_delivery(self) -> bool {
        self.supports_constrained_delivery
    }
}

/// A handshake a sender delivers messages to a recipient with.
///
/// The HandshakeRegistry's `get_outgoing_handshakes` returns these to the calling contract, in a [`HandshakePage`].
#[derive(Deserialize, Eq, Serialize)]
pub struct OutgoingHandshake {
    /// The handshake's secrets, siloed to the calling contract.
    pub secrets: AppSiloedHandshakeSecrets,
    pub details: HandshakeDetails,
}

/// A handshake a recipient searches for messages with.
///
/// The HandshakeRegistry's `get_incoming_handshakes` returns these to the calling contract, in a [`HandshakePage`].
#[derive(Deserialize, Eq, Serialize)]
pub struct IncomingHandshake {
    /// The handshake's pre messaging secret (see
    /// [`messaging_secret_derivation`](crate::messages::delivery::messaging_secret_derivation)), siloed to the calling
    /// contract.
    pub pre_messaging_secret: Field,
    pub details: HandshakeDetails,
}

/// Returns the handshake from `sender` to `recipient` that constrained delivery reuses, if any.
///
/// It is the newest post-quantum handshake that supports constrained delivery, or the newest that supports it if none
/// is post-quantum. Its secrets are siloed to the calling contract.
pub unconstrained fn get_preferred_outgoing_handshake_for_constrained_delivery(
    sender: AztecAddress,
    recipient: AztecAddress,
) -> Option<OutgoingHandshake> {
    get_preferred_outgoing_handshake(
        STANDARD_HANDSHAKE_REGISTRY_ADDRESS,
        sender,
        recipient,
        OnchainDeliveryMode::onchain_constrained(),
        false,
    )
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
pub global GET_OUTGOING_HANDSHAKES_SELECTOR: FunctionSelector =
    comptime { FunctionSelector::from_signature("get_outgoing_handshakes((Field),(Field),u32)") };
pub global NON_INTERACTIVE_HANDSHAKE_SELECTOR: FunctionSelector =
    comptime { FunctionSelector::from_signature("non_interactive_handshake((Field),(Field))") };
pub global INTERACTIVE_HANDSHAKE_SELECTOR: FunctionSelector =
    comptime { FunctionSelector::from_signature("interactive_handshake((Field),(Field))") };
pub global POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_SELECTOR: FunctionSelector =
    comptime { FunctionSelector::from_signature("post_quantum_non_interactive_handshake((Field),(Field))") };
pub global GET_INCOMING_HANDSHAKES_SELECTOR: FunctionSelector =
    comptime { FunctionSelector::from_signature("get_incoming_handshakes((Field),u32)") };
pub global VALIDATE_HANDSHAKE_FOR_CONSTRAINED_DELIVERY_SELECTOR: FunctionSelector = comptime {
    FunctionSelector::from_signature(
        "validate_handshake_for_constrained_delivery((Field),(Field),(Field,Field))",
    )
};

/// Request kind the handshake registry passes to
/// [`resolve_custom_request`](crate::oracle::resolve_custom_request::resolve_custom_request) to obtain a recipient's
/// interactive-handshake signature.
pub global INTERACTIVE_HANDSHAKE_REQUEST_KIND: Field = sha256_to_field(
    "HANDSHAKE_REGISTRY::INTERACTIVE_HANDSHAKE_REQUEST".as_bytes(),
);

/// Reads the `(sender, recipient)` handshake a delivery in `mode` reuses.
///
/// Constrained delivery only reuses a handshake that supports it, while unconstrained delivery reuses any. If
/// `requires_post_quantum`, only a post-quantum handshake is reused. Of those, it reuses the newest post-quantum
/// handshake, or the newest if none is post-quantum.
///
/// Returns `None` when the pair has no handshake the delivery can reuse, in which case the caller decides how to source
/// a messaging secret (see [`super::tag::resolve_onchain_delivery_secrets`]).
pub(crate) unconstrained fn get_preferred_outgoing_handshake(
    registry: AztecAddress,
    sender: AztecAddress,
    recipient: AztecAddress,
    mode: OnchainDeliveryMode,
    requires_post_quantum: bool,
) -> Option<OutgoingHandshake> {
    let requires_constrained_delivery_support = if mode == OnchainDeliveryMode::onchain_constrained() {
        true
    } else if mode == OnchainDeliveryMode::onchain_unconstrained() {
        false
    } else {
        panic(f"unknown on-chain delivery mode: {mode}")
    };

    // The registry returns the handshakes newest first, so keeping the first match in each of these keeps the newest.
    let mut newest_post_quantum = Option::none();
    let mut newest = Option::none();
    let mut page_offset: u32 = 0;
    let mut has_more = true;
    while has_more & newest_post_quantum.is_none() {
        let page = get_outgoing_handshakes(registry, sender, recipient, page_offset);

        for i in 0..page.items.len() {
            let handshake = page.items.get(i);
            let can_reuse = (!requires_constrained_delivery_support | handshake.details.supports_constrained_delivery())
                & (!requires_post_quantum | handshake.details.is_post_quantum());
            if can_reuse {
                newest = newest.or(Option::some(handshake));
                if handshake.details.is_post_quantum() {
                    newest_post_quantum = Option::some(handshake);
                    break;
                }
            }
        }

        page_offset += page.items.len();
        has_more = page_offset < page.total_count;
    }

    newest_post_quantum.or(newest)
}

unconstrained fn get_outgoing_handshakes(
    registry: AztecAddress,
    sender: AztecAddress,
    recipient: AztecAddress,
    page_offset: u32,
) -> HandshakePage<OutgoingHandshake> {
    let args: [Field; 3] = [sender.to_field(), recipient.to_field(), page_offset as Field];
    let response = call_utility_function(registry, GET_OUTGOING_HANDSHAKES_SELECTOR, args);
    HandshakePage::deserialize(response)
}

/// Establishes a handshake with `details` for `(sender, recipient)` and returns its app-siloed secrets.
///
/// The registry inserts a fresh handshake note and returns the app-siloed secrets. The constrained return value is the
/// source of truth for the secrets, so constrained delivery anchoring a newly established handshake needs no separate
/// call to the registry's `validate_handshake_for_constrained_delivery`.
pub(crate) fn create_handshake(
    context: &mut PrivateContext,
    registry: AztecAddress,
    sender: AztecAddress,
    recipient: AztecAddress,
    details: HandshakeDetails,
) -> AppSiloedHandshakeSecrets {
    let selector = if details == HandshakeDetails::non_interactive() {
        NON_INTERACTIVE_HANDSHAKE_SELECTOR
    } else if details == HandshakeDetails::interactive() {
        INTERACTIVE_HANDSHAKE_SELECTOR
    } else if details == HandshakeDetails::post_quantum_non_interactive() {
        POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_SELECTOR
    } else {
        panic(
            f"no handshake registry function establishes a handshake with details {details}",
        )
    };
    context.call_private_function(registry, selector, [sender.to_field(), recipient.to_field()]).get_preimage()
}

/// Derives the messaging secrets of `recipient`'s incoming handshakes.
///
/// Each handshake's messaging secret appears once for unconstrained delivery, and once more for constrained delivery if
/// the handshake supports it. Pass these to `with_provided_secrets` of
/// [`SyncSecretsOptions`](crate::messages::discovery::sync_secrets_options::SyncSecretsOptions) to find the logs tagged
/// with them.
pub unconstrained fn get_incoming_handshake_messaging_secrets(
    recipient: AztecAddress,
) -> EphemeralArray<ProvidedSecret> {
    let provided_secrets = EphemeralArray::<ProvidedSecret>::empty_at(PROVIDED_SECRETS_ARRAY_BASE_SLOT);

    let mut page_offset: u32 = 0;
    let mut has_more = true;
    while has_more {
        let page = get_incoming_handshakes(recipient, page_offset);

        for j in 0..page.items.len() {
            let handshake = page.items.get(j);
            let secret = compute_messaging_secret(
                MessagingSecretKind::handshake(),
                handshake.pre_messaging_secret,
            );
            provided_secrets.push(ProvidedSecret { secret, mode: OnchainDeliveryMode::onchain_unconstrained() });
            if handshake.details.supports_constrained_delivery() {
                provided_secrets.push(ProvidedSecret { secret, mode: OnchainDeliveryMode::onchain_constrained() });
            }
        }

        page_offset += page.items.len();
        has_more = page_offset < page.total_count;
    }

    provided_secrets
}

unconstrained fn get_incoming_handshakes(
    recipient: AztecAddress,
    page_offset: u32,
) -> HandshakePage<IncomingHandshake> {
    let args: [Field; 2] = [recipient.to_field(), page_offset as Field];
    let response = call_utility_function(
        STANDARD_HANDSHAKE_REGISTRY_ADDRESS,
        GET_INCOMING_HANDSHAKES_SELECTOR,
        args,
    );
    HandshakePage::deserialize(response)
}

pub(crate) mod test {
    use crate::context::PrivateContext;
    use crate::hash::hash_args;
    use crate::messages::delivery::handshake::{
        AppSiloedHandshakeSecrets, get_incoming_handshake_messaging_secrets, GET_OUTGOING_HANDSHAKES_SELECTOR,
        get_preferred_outgoing_handshake, HandshakeDetails, HandshakePage, IncomingHandshake, MAX_HANDSHAKES_PER_PAGE,
        OutgoingHandshake,
    };
    use crate::messages::delivery::{
        messaging_secret_derivation::{compute_messaging_secret, MessagingSecretKind},
        OnchainDeliveryMode,
    };
    use crate::oracle::execution_cache;
    use crate::protocol::{
        abis::function_selector::FunctionSelector,
        address::AztecAddress,
        traits::{FromField, Serialize, ToField},
    };
    use crate::standard_addresses::STANDARD_HANDSHAKE_REGISTRY_ADDRESS;
    use crate::test::helpers::test_environment::TestEnvironment;
    use std::test::OracleMock;

    global SENDER: AztecAddress = AztecAddress::from_field(1);
    global RECIPIENT: AztecAddress = AztecAddress::from_field(8);

    /// Mocks the registry's response with the handshakes from `sender` to `recipient`, newest first, as a single page.
    pub(crate) unconstrained fn mock_outgoing_handshakes(
        sender: AztecAddress,
        recipient: AztecAddress,
        handshakes: BoundedVec<OutgoingHandshake, MAX_HANDSHAKES_PER_PAGE>,
    ) {
        mock_outgoing_handshake_page(sender, recipient, 0, handshakes, handshakes.len());
    }

    /// Mocks the registry establishing a handshake from `sender` to `recipient` with `secrets`, when called through
    /// `selector` as the next call of `context`.
    pub(crate) unconstrained fn mock_handshake_creation(
        context: &mut PrivateContext,
        selector: FunctionSelector,
        sender: AztecAddress,
        recipient: AztecAddress,
        secrets: AppSiloedHandshakeSecrets,
    ) {
        let returns = secrets.serialize();
        let returns_hash = hash_args(returns);
        execution_cache::store(returns, returns_hash);
        let start_side_effect_counter = context.get_side_effect_counter();
        let args_hash = hash_args([sender.to_field(), recipient.to_field()]);
        let _ = OracleMock::mock("aztec_prv_callPrivateFunction")
            .with_params((STANDARD_HANDSHAKE_REGISTRY_ADDRESS, selector, args_hash, start_side_effect_counter, false))
            .returns((start_side_effect_counter + 1, returns_hash))
            .times(1);
    }

    /// Mocks the registry's page at `page_offset` of the `total_count` handshakes from `sender` to `recipient`.
    unconstrained fn mock_outgoing_handshake_page(
        sender: AztecAddress,
        recipient: AztecAddress,
        page_offset: u32,
        items: BoundedVec<OutgoingHandshake, MAX_HANDSHAKES_PER_PAGE>,
        total_count: u32,
    ) {
        let _ = OracleMock::mock("aztec_utl_callUtilityFunction")
            .with_params((
                STANDARD_HANDSHAKE_REGISTRY_ADDRESS, GET_OUTGOING_HANDSHAKES_SELECTOR,
                [sender.to_field(), recipient.to_field(), page_offset as Field],
            ))
            .returns(HandshakePage { items, total_count }.serialize());
    }

    /// A full page of classical handshakes that support constrained delivery, each with its own secrets.
    fn full_page_of_classical_outgoing_handshakes() -> BoundedVec<OutgoingHandshake, MAX_HANDSHAKES_PER_PAGE> {
        let mut handshakes = BoundedVec::new();
        for i in 0..MAX_HANDSHAKES_PER_PAGE {
            handshakes.push(
                OutgoingHandshake {
                    secrets: AppSiloedHandshakeSecrets {
                        pre_messaging_secret: 100 + i as Field,
                        sender_only: 200 + i as Field,
                    },
                    details: HandshakeDetails::non_interactive(),
                },
            );
        }
        handshakes
    }

    fn handshake_messaging_secret(pre_messaging_secret: Field) -> Field {
        compute_messaging_secret(MessagingSecretKind::handshake(), pre_messaging_secret)
    }

    fn incoming_handshake_with_constrained_delivery_support(pre_messaging_secret: Field) -> IncomingHandshake {
        IncomingHandshake { pre_messaging_secret, details: HandshakeDetails::non_interactive() }
    }

    fn outgoing_handshake_with_constrained_delivery_support() -> OutgoingHandshake {
        OutgoingHandshake {
            secrets: AppSiloedHandshakeSecrets { pre_messaging_secret: 1, sender_only: 2 },
            details: HandshakeDetails::non_interactive(),
        }
    }

    fn post_quantum_outgoing_handshake_without_constrained_delivery_support() -> OutgoingHandshake {
        OutgoingHandshake {
            secrets: AppSiloedHandshakeSecrets { pre_messaging_secret: 3, sender_only: 4 },
            details: HandshakeDetails::post_quantum_non_interactive(),
        }
    }

    fn post_quantum_outgoing_handshake_with_constrained_delivery_support() -> OutgoingHandshake {
        OutgoingHandshake {
            secrets: AppSiloedHandshakeSecrets { pre_messaging_secret: 5, sender_only: 6 },
            details: HandshakeDetails::interactive(),
        }
    }

    fn other_outgoing_handshake_with_constrained_delivery_support() -> OutgoingHandshake {
        OutgoingHandshake {
            secrets: AppSiloedHandshakeSecrets { pre_messaging_secret: 7, sender_only: 8 },
            details: HandshakeDetails::non_interactive(),
        }
    }

    unconstrained fn get_preferred_outgoing_handshake_for(mode: OnchainDeliveryMode) -> Option<OutgoingHandshake> {
        get_preferred_outgoing_handshake(
            STANDARD_HANDSHAKE_REGISTRY_ADDRESS,
            SENDER,
            RECIPIENT,
            mode,
            false,
        )
    }

    unconstrained fn get_preferred_post_quantum_outgoing_handshake_for(
        mode: OnchainDeliveryMode,
    ) -> Option<OutgoingHandshake> {
        get_preferred_outgoing_handshake(
            STANDARD_HANDSHAKE_REGISTRY_ADDRESS,
            SENDER,
            RECIPIENT,
            mode,
            true,
        )
    }

    #[test]
    unconstrained fn constrained_delivery_reuses_the_handshake_that_supports_it() {
        let env = TestEnvironment::new();
        env.utility_context(|_| {
            mock_outgoing_handshakes(
                SENDER,
                RECIPIENT,
                BoundedVec::from_array([
                    post_quantum_outgoing_handshake_without_constrained_delivery_support(),
                    outgoing_handshake_with_constrained_delivery_support(),
                ]),
            );

            assert_eq(
                get_preferred_outgoing_handshake_for(OnchainDeliveryMode::onchain_constrained()),
                Option::some(outgoing_handshake_with_constrained_delivery_support()),
            );
        });
    }

    #[test]
    unconstrained fn constrained_delivery_does_not_reuse_a_handshake_that_does_not_support_it() {
        let env = TestEnvironment::new();
        env.utility_context(|_| {
            mock_outgoing_handshakes(
                SENDER,
                RECIPIENT,
                BoundedVec::from_array(
                    [post_quantum_outgoing_handshake_without_constrained_delivery_support()],
                ),
            );

            assert(get_preferred_outgoing_handshake_for(OnchainDeliveryMode::onchain_constrained()).is_none());
        });
    }

    #[test]
    unconstrained fn constrained_delivery_prefers_the_post_quantum_handshake() {
        let env = TestEnvironment::new();
        env.utility_context(|_| {
            mock_outgoing_handshakes(
                SENDER,
                RECIPIENT,
                BoundedVec::from_array([
                    outgoing_handshake_with_constrained_delivery_support(),
                    post_quantum_outgoing_handshake_with_constrained_delivery_support(),
                ]),
            );

            assert_eq(
                get_preferred_outgoing_handshake_for(OnchainDeliveryMode::onchain_constrained()),
                Option::some(
                    post_quantum_outgoing_handshake_with_constrained_delivery_support(),
                ),
            );
        });
    }

    #[test]
    unconstrained fn unconstrained_delivery_prefers_the_post_quantum_handshake() {
        let env = TestEnvironment::new();
        env.utility_context(|_| {
            mock_outgoing_handshakes(
                SENDER,
                RECIPIENT,
                BoundedVec::from_array([
                    outgoing_handshake_with_constrained_delivery_support(),
                    post_quantum_outgoing_handshake_without_constrained_delivery_support(),
                ]),
            );

            assert_eq(
                get_preferred_outgoing_handshake_for(OnchainDeliveryMode::onchain_unconstrained()),
                Option::some(
                    post_quantum_outgoing_handshake_without_constrained_delivery_support(),
                ),
            );
        });
    }

    #[test]
    unconstrained fn unconstrained_delivery_reuses_a_handshake_that_is_not_post_quantum_if_there_is_no_other() {
        let env = TestEnvironment::new();
        env.utility_context(|_| {
            mock_outgoing_handshakes(
                SENDER,
                RECIPIENT,
                BoundedVec::from_array([outgoing_handshake_with_constrained_delivery_support()]),
            );

            assert_eq(
                get_preferred_outgoing_handshake_for(OnchainDeliveryMode::onchain_unconstrained()),
                Option::some(outgoing_handshake_with_constrained_delivery_support()),
            );
        });
    }

    #[test]
    unconstrained fn delivery_requiring_post_quantum_reuses_the_post_quantum_handshake() {
        let env = TestEnvironment::new();
        env.utility_context(|_| {
            mock_outgoing_handshakes(
                SENDER,
                RECIPIENT,
                BoundedVec::from_array([
                    outgoing_handshake_with_constrained_delivery_support(),
                    post_quantum_outgoing_handshake_with_constrained_delivery_support(),
                ]),
            );

            assert_eq(
                get_preferred_post_quantum_outgoing_handshake_for(OnchainDeliveryMode::onchain_constrained()),
                Option::some(
                    post_quantum_outgoing_handshake_with_constrained_delivery_support(),
                ),
            );
            assert_eq(
                get_preferred_post_quantum_outgoing_handshake_for(OnchainDeliveryMode::onchain_unconstrained()),
                Option::some(
                    post_quantum_outgoing_handshake_with_constrained_delivery_support(),
                ),
            );
        });
    }

    #[test]
    unconstrained fn delivery_requiring_post_quantum_does_not_reuse_a_handshake_that_is_not_post_quantum() {
        let env = TestEnvironment::new();
        env.utility_context(|_| {
            mock_outgoing_handshakes(
                SENDER,
                RECIPIENT,
                BoundedVec::from_array([outgoing_handshake_with_constrained_delivery_support()]),
            );

            assert(get_preferred_post_quantum_outgoing_handshake_for(OnchainDeliveryMode::onchain_constrained())
                .is_none());
            assert(get_preferred_post_quantum_outgoing_handshake_for(OnchainDeliveryMode::onchain_unconstrained())
                .is_none());
        });
    }

    #[test]
    unconstrained fn constrained_delivery_requiring_post_quantum_does_not_reuse_a_handshake_meeting_one_requirement() {
        let env = TestEnvironment::new();
        env.utility_context(|_| {
            mock_outgoing_handshakes(
                SENDER,
                RECIPIENT,
                BoundedVec::from_array([
                    post_quantum_outgoing_handshake_without_constrained_delivery_support(),
                    outgoing_handshake_with_constrained_delivery_support(),
                ]),
            );

            assert(get_preferred_post_quantum_outgoing_handshake_for(OnchainDeliveryMode::onchain_constrained())
                .is_none());
        });
    }

    #[test]
    unconstrained fn delivery_reuses_the_newest_of_handshakes_that_are_equally_post_quantum() {
        let env = TestEnvironment::new();
        env.utility_context(|_| {
            mock_outgoing_handshakes(
                SENDER,
                RECIPIENT,
                BoundedVec::from_array([
                    other_outgoing_handshake_with_constrained_delivery_support(),
                    outgoing_handshake_with_constrained_delivery_support(),
                ]),
            );

            assert_eq(
                get_preferred_outgoing_handshake_for(OnchainDeliveryMode::onchain_constrained()),
                Option::some(other_outgoing_handshake_with_constrained_delivery_support()),
            );
            assert_eq(
                get_preferred_outgoing_handshake_for(OnchainDeliveryMode::onchain_unconstrained()),
                Option::some(other_outgoing_handshake_with_constrained_delivery_support()),
            );
        });
    }

    #[test]
    unconstrained fn delivery_reads_later_pages_for_a_post_quantum_handshake() {
        let env = TestEnvironment::new();
        env.utility_context(|_| {
            let total_count = MAX_HANDSHAKES_PER_PAGE + 1;
            mock_outgoing_handshake_page(
                SENDER,
                RECIPIENT,
                0,
                full_page_of_classical_outgoing_handshakes(),
                total_count,
            );
            mock_outgoing_handshake_page(
                SENDER,
                RECIPIENT,
                MAX_HANDSHAKES_PER_PAGE,
                BoundedVec::from_array(
                    [post_quantum_outgoing_handshake_with_constrained_delivery_support()],
                ),
                total_count,
            );

            assert_eq(
                get_preferred_outgoing_handshake_for(OnchainDeliveryMode::onchain_constrained()),
                Option::some(
                    post_quantum_outgoing_handshake_with_constrained_delivery_support(),
                ),
            );
        });
    }

    #[test]
    unconstrained fn delivery_reuses_the_newest_handshake_of_all_pages_if_none_is_post_quantum() {
        let env = TestEnvironment::new();
        env.utility_context(|_| {
            let total_count = MAX_HANDSHAKES_PER_PAGE + 1;
            let first_page = full_page_of_classical_outgoing_handshakes();
            mock_outgoing_handshake_page(SENDER, RECIPIENT, 0, first_page, total_count);
            mock_outgoing_handshake_page(
                SENDER,
                RECIPIENT,
                MAX_HANDSHAKES_PER_PAGE,
                BoundedVec::from_array([outgoing_handshake_with_constrained_delivery_support()]),
                total_count,
            );

            assert_eq(
                get_preferred_outgoing_handshake_for(OnchainDeliveryMode::onchain_constrained()),
                Option::some(first_page.get(0)),
            );
        });
    }

    #[test]
    unconstrained fn no_delivery_reuses_a_handshake_when_there_is_none() {
        let env = TestEnvironment::new();
        env.utility_context(|_| {
            mock_outgoing_handshakes(SENDER, RECIPIENT, BoundedVec::new());

            assert(get_preferred_outgoing_handshake_for(OnchainDeliveryMode::onchain_constrained()).is_none());
            assert(get_preferred_outgoing_handshake_for(OnchainDeliveryMode::onchain_unconstrained()).is_none());
        });
    }

    #[test]
    unconstrained fn get_incoming_handshake_messaging_secrets_returns_secrets_from_single_page() {
        let env = TestEnvironment::new();
        let recipient = AztecAddress::from_field(1);
        let contract_address = AztecAddress { inner: 0xdeadbeef };

        env.utility_context_at(contract_address, |_| {
            let secret_a: Field = 111;
            let secret_b: Field = 222;
            let page = HandshakePage {
                items: BoundedVec::from_array([
                    incoming_handshake_with_constrained_delivery_support(secret_a),
                    incoming_handshake_with_constrained_delivery_support(secret_b),
                ]),
                total_count: 2,
            };
            let _ = OracleMock::mock("aztec_utl_callUtilityFunction").returns(page.serialize());

            let secrets = get_incoming_handshake_messaging_secrets(recipient);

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
    unconstrained fn get_incoming_handshake_messaging_secrets_omits_constrained_delivery_for_a_handshake_that_does_not_support_it() {
        let env = TestEnvironment::new();
        let recipient = AztecAddress::from_field(1);
        let contract_address = AztecAddress { inner: 0xdeadbeef };

        env.utility_context_at(contract_address, |_| {
            let secret: Field = 111;
            let page = HandshakePage {
                items: BoundedVec::from_array([
                    IncomingHandshake {
                        pre_messaging_secret: secret,
                        details: HandshakeDetails::post_quantum_non_interactive(),
                    },
                ]),
                total_count: 1,
            };
            let _ = OracleMock::mock("aztec_utl_callUtilityFunction").returns(page.serialize());

            let secrets = get_incoming_handshake_messaging_secrets(recipient);

            assert_eq(secrets.len(), 1);
            assert_eq(secrets.get(0).secret, handshake_messaging_secret(secret));
            assert(secrets.get(0).mode == OnchainDeliveryMode::onchain_unconstrained());
        });
    }

    #[test]
    unconstrained fn get_incoming_handshake_messaging_secrets_fetches_multiple_pages() {
        let env = TestEnvironment::new();
        let recipient = AztecAddress::from_field(1);
        let contract_address = AztecAddress { inner: 0xdeadbeef };

        env.utility_context_at(contract_address, |_| {
            let page_1 = HandshakePage {
                items: BoundedVec::from_array([
                    incoming_handshake_with_constrained_delivery_support(111),
                    incoming_handshake_with_constrained_delivery_support(222),
                ]),
                total_count: 3,
            };
            let page_2 = HandshakePage {
                items: BoundedVec::from_array([incoming_handshake_with_constrained_delivery_support(333)]),
                total_count: 3,
            };

            let _ = OracleMock::mock("aztec_utl_callUtilityFunction").returns(page_1.serialize()).times(1);
            let _ = OracleMock::mock("aztec_utl_callUtilityFunction").returns(page_2.serialize()).times(1);

            let secrets = get_incoming_handshake_messaging_secrets(recipient);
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
    unconstrained fn get_incoming_handshake_messaging_secrets_returns_empty_when_there_are_no_handshakes() {
        let env = TestEnvironment::new();
        let recipient = AztecAddress::from_field(1);
        let contract_address = AztecAddress { inner: 0xdeadbeef };

        env.utility_context_at(contract_address, |_| {
            let page = HandshakePage::<IncomingHandshake> { items: BoundedVec::new(), total_count: 0 };
            let _ = OracleMock::mock("aztec_utl_callUtilityFunction").returns(page.serialize());

            assert_eq(get_incoming_handshake_messaging_secrets(recipient).len(), 0);
        });
    }
}
