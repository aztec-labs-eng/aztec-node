use aztec::protocol::{address::AztecAddress, hash::poseidon2_hash_with_separator, traits::ToField};

/// Domain separator for the handshake secret of an interactive handshake.
global DOM_SEP__INTERACTIVE_HANDSHAKE_SECRET: u32 = 1404978265;

/// Domain separator for the nullifier the registry emits for each handshake secret it stores.
global DOM_SEP__HANDSHAKE_SECRET_NULLIFIER: u32 = 3572382212;

/// Domain separator for the pre messaging secret a contract gets from a handshake secret.
global DOM_SEP__HANDSHAKE_PRE_MESSAGING_SECRET: u32 = 450544693;

/// Computes the handshake secret of an interactive handshake with `recipient`.
///
/// `shared_secret` is the shared secret that `recipient` signed.
pub(crate) fn compute_interactive_handshake_secret(shared_secret: Field, recipient: AztecAddress) -> Field {
    // Including the recipient in the handshake secret preimage allows for validation of a handshake's intended
    // recipient during discovery.
    poseidon2_hash_with_separator(
        [shared_secret, recipient.to_field()],
        DOM_SEP__INTERACTIVE_HANDSHAKE_SECRET,
    )
}

/// Computes the nullifier the registry emits when it stores a handshake with `handshake_secret`.
///
/// Each handshake secret can therefore be stored only once, by either an interactive or a non-interactive handshake.
/// The preimage leaves out the handshake's type because both types share [`compute_handshake_pre_messaging_secret`]:
/// two handshakes with the same secret would share their tags whatever their types.
pub(crate) fn compute_handshake_secret_nullifier(handshake_secret: Field) -> Field {
    // A second handshake with the same secret would have the same tags but (possibly) a different sender-only secret.
    // Its sender could then send constrained messages at indexes the first sender has yet to use: once the recipient
    // found them, it'd stop looking at those indexes, and would miss the first sender's messages there.
    poseidon2_hash_with_separator([handshake_secret], DOM_SEP__HANDSHAKE_SECRET_NULLIFIER)
}

/// Computes a handshake secret's pre messaging secret for a contract (see
/// [`messaging_secret_derivation`](aztec::messages::delivery::messaging_secret_derivation)).
///
/// Hashing in `contract_address` siloes it to the contract, as the
/// [requirements](aztec::messages::delivery::messaging_secret_derivation#requirements) ask. The registry only computes
/// it for its caller.
///
/// `h(DOM_SEP__HANDSHAKE_PRE_MESSAGING_SECRET, handshake_secret, contract_address)`
pub(crate) fn compute_handshake_pre_messaging_secret(handshake_secret: Field, contract_address: AztecAddress) -> Field {
    poseidon2_hash_with_separator(
        [handshake_secret, contract_address.to_field()],
        DOM_SEP__HANDSHAKE_PRE_MESSAGING_SECRET,
    )
}

pub(crate) mod test {
    use super::{
        compute_handshake_pre_messaging_secret, compute_handshake_secret_nullifier,
        compute_interactive_handshake_secret, DOM_SEP__HANDSHAKE_PRE_MESSAGING_SECRET,
        DOM_SEP__HANDSHAKE_SECRET_NULLIFIER, DOM_SEP__INTERACTIVE_HANDSHAKE_SECRET,
    };
    use aztec::protocol::{address::AztecAddress, hash::poseidon2_hash_bytes, traits::FromField};

    // Like the protocol's and aztec-nr's, each domain separator is the value derived from its name.
    #[test]
    fn domain_separators_are_derived_from_their_names() {
        assert_eq(DOM_SEP__INTERACTIVE_HANDSHAKE_SECRET, derived("interactive_handshake_secret"));
        assert_eq(DOM_SEP__HANDSHAKE_SECRET_NULLIFIER, derived("handshake_secret_nullifier"));
        assert_eq(DOM_SEP__HANDSHAKE_PRE_MESSAGING_SECRET, derived("handshake_pre_messaging_secret"));
    }

    /// The domain separator derived from `name`.
    pub(crate) fn derived<let N: u32>(name: str<N>) -> u32 {
        poseidon2_hash_bytes("az_dom_sep__".as_bytes().concat(name.as_bytes())) as u32
    }

    #[test]
    fn interactive_handshake_secret_differs_per_recipient() {
        assert(
            compute_interactive_handshake_secret(7, AztecAddress::from_field(42))
                != compute_interactive_handshake_secret(7, AztecAddress::from_field(43)),
        );
    }

    #[test]
    fn interactive_handshake_secret_differs_per_shared_secret() {
        assert(
            compute_interactive_handshake_secret(7, AztecAddress::from_field(42))
                != compute_interactive_handshake_secret(8, AztecAddress::from_field(42)),
        );
    }

    #[test]
    fn handshake_secret_nullifier_differs_per_handshake_secret() {
        assert(compute_handshake_secret_nullifier(7) != compute_handshake_secret_nullifier(8));
    }

    #[test]
    fn handshake_pre_messaging_secret_differs_per_contract() {
        assert(
            compute_handshake_pre_messaging_secret(7, AztecAddress::from_field(42))
                != compute_handshake_pre_messaging_secret(7, AztecAddress::from_field(43)),
        );
    }

    #[test]
    fn handshake_pre_messaging_secret_differs_per_handshake_secret() {
        assert(
            compute_handshake_pre_messaging_secret(7, AztecAddress::from_field(42))
                != compute_handshake_pre_messaging_secret(8, AztecAddress::from_field(42)),
        );
    }
}
