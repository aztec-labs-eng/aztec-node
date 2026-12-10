use crate::{
    ephemeral::EphemeralArray,
    messages::{delivery::messaging_secret_derivation::MessagingSecretKind, processing::provided_secret::ProvidedSecret},
};

/// Capacity of each kinds list sent to the oracle.
pub(crate) global MAX_MESSAGING_SECRET_KINDS: u32 = 16;

/// The messaging secrets a sync searches logs with.
pub struct SyncSecretsOptions {
    recipient_tsk: bool,
    address_derived: bool,
    registered_arbitrary_secrets: bool,
    legacy_address_derived: bool,
    legacy_registered_arbitrary_secrets: bool,
    legacy_wallet_registered_handshakes: bool,
    pub(crate) provided_secrets: EphemeralArray<ProvidedSecret>,
}

impl SyncSecretsOptions {
    pub unconstrained fn new() -> Self {
        Self {
            recipient_tsk: false,
            address_derived: false,
            registered_arbitrary_secrets: false,
            legacy_address_derived: false,
            legacy_registered_arbitrary_secrets: false,
            legacy_wallet_registered_handshakes: false,
            provided_secrets: EphemeralArray::empty(),
        }
    }

    /// Adds every kind of secret.
    ///
    /// Provided secrets are not a kind: add them with [`Self::with_provided_secrets`].
    pub fn with_all_kinds(self) -> Self {
        self.with_recipient_tsk().with_address_derived().with_registered_arbitrary_secrets()
    }

    /// Adds the secrets derived from the recipient's tagging secret key.
    pub fn with_recipient_tsk(mut self) -> Self {
        self.recipient_tsk = true;
        self
    }

    /// Adds the secrets derived from each registered sender's address.
    pub fn with_address_derived(mut self) -> Self {
        self.address_derived = true;
        self
    }

    /// Adds the arbitrary secrets registered for the recipient.
    pub fn with_registered_arbitrary_secrets(mut self) -> Self {
        self.registered_arbitrary_secrets = true;
        self
    }

    /// Adds the legacy streams of the address-derived secrets.
    ///
    /// These are the secrets derived from each registered sender's address (see
    /// [legacy streams](crate::messages::delivery::messaging_secret_derivation#legacy-streams)).
    #[deprecated("legacy streams only carry messages from contracts compiled against Aztec.nr prior to 6.2")]
    pub fn with_legacy_address_derived(mut self) -> Self {
        self.legacy_address_derived = true;
        self
    }

    /// Adds the legacy streams of the registered arbitrary secrets.
    ///
    /// These are the arbitrary secrets registered for the recipient (see
    /// [legacy streams](crate::messages::delivery::messaging_secret_derivation#legacy-streams)).
    #[deprecated("legacy streams only carry messages from contracts compiled against Aztec.nr prior to 6.2")]
    pub fn with_legacy_registered_arbitrary_secrets(mut self) -> Self {
        self.legacy_registered_arbitrary_secrets = true;
        self
    }

    /// Adds the streams of the wallet registered handshakes.
    ///
    /// These are the handshakes registered in the recipient's wallet by hand, which only have legacy streams (see
    /// [legacy streams](crate::messages::delivery::messaging_secret_derivation#legacy-streams)).
    #[deprecated("legacy streams only carry messages from contracts compiled against Aztec.nr prior to 6.2")]
    pub fn with_legacy_wallet_registered_handshakes(mut self) -> Self {
        self.legacy_wallet_registered_handshakes = true;
        self
    }

    /// Adds secrets the contract obtained by its own means.
    ///
    /// The kinds above select secrets the wallet derives or stores. A contract can also know secrets of its own, which
    /// it provides here. The main case is the handshakes of the handshake registry, which
    /// [`get_handshake_messaging_secrets`](crate::messages::delivery::handshake::get_handshake_messaging_secrets)
    /// returns.
    ///
    /// A second call replaces the first.
    pub fn with_provided_secrets(mut self, provided_secrets: EphemeralArray<ProvidedSecret>) -> Self {
        self.provided_secrets = provided_secrets;
        self
    }

    /// The selected kinds of secret that are derived or stored outside the contract.
    pub(crate) fn secret_kinds(self) -> BoundedVec<MessagingSecretKind, MAX_MESSAGING_SECRET_KINDS> {
        let mut kinds = BoundedVec::new();
        if self.recipient_tsk {
            kinds.push(MessagingSecretKind::recipient_tsk());
        }
        if self.address_derived {
            kinds.push(MessagingSecretKind::address_derived());
        }
        if self.registered_arbitrary_secrets {
            kinds.push(MessagingSecretKind::arbitrary_secret());
        }
        kinds
    }

    /// The kinds of secret whose legacy streams are selected.
    pub(crate) fn legacy_secret_kinds(self) -> BoundedVec<MessagingSecretKind, MAX_MESSAGING_SECRET_KINDS> {
        let mut kinds = BoundedVec::new();
        if self.legacy_address_derived {
            kinds.push(MessagingSecretKind::address_derived());
        }
        if self.legacy_registered_arbitrary_secrets {
            kinds.push(MessagingSecretKind::arbitrary_secret());
        }
        if self.legacy_wallet_registered_handshakes {
            kinds.push(MessagingSecretKind::wallet_registered_handshake());
        }
        kinds
    }
}

mod test {
    use crate::messages::delivery::messaging_secret_derivation::MessagingSecretKind;
    use super::SyncSecretsOptions;

    #[test]
    unconstrained fn new_selects_no_kind() {
        let options = SyncSecretsOptions::new();
        assert_eq(options.secret_kinds().len(), 0);
        assert_eq(options.legacy_secret_kinds().len(), 0);
    }

    #[test]
    unconstrained fn each_method_selects_only_its_kind() {
        assert_eq(
            SyncSecretsOptions::new().with_recipient_tsk().secret_kinds(),
            BoundedVec::from_array([MessagingSecretKind::recipient_tsk()]),
        );
        assert_eq(
            SyncSecretsOptions::new().with_address_derived().secret_kinds(),
            BoundedVec::from_array([MessagingSecretKind::address_derived()]),
        );
        assert_eq(
            SyncSecretsOptions::new().with_registered_arbitrary_secrets().secret_kinds(),
            BoundedVec::from_array([MessagingSecretKind::arbitrary_secret()]),
        );
    }

    #[test]
    unconstrained fn with_all_kinds_selects_every_kind() {
        let options = SyncSecretsOptions::new().with_all_kinds();
        assert_eq(
            options.secret_kinds(),
            BoundedVec::from_array([
                MessagingSecretKind::recipient_tsk(),
                MessagingSecretKind::address_derived(),
                MessagingSecretKind::arbitrary_secret(),
            ]),
        );
        assert_eq(options.legacy_secret_kinds().len(), 0);
    }

    // Calling the deprecated legacy methods would warn, which the aztec-nr build denies, so these set their fields.
    #[test]
    unconstrained fn each_legacy_selection_selects_only_its_legacy_kind() {
        let mut address_derived = SyncSecretsOptions::new();
        address_derived.legacy_address_derived = true;
        assert_eq(
            address_derived.legacy_secret_kinds(),
            BoundedVec::from_array([MessagingSecretKind::address_derived()]),
        );
        assert_eq(address_derived.secret_kinds().len(), 0);

        let mut arbitrary_secrets = SyncSecretsOptions::new();
        arbitrary_secrets.legacy_registered_arbitrary_secrets = true;
        assert_eq(
            arbitrary_secrets.legacy_secret_kinds(),
            BoundedVec::from_array([MessagingSecretKind::arbitrary_secret()]),
        );

        let mut wallet_registered_handshakes = SyncSecretsOptions::new();
        wallet_registered_handshakes.legacy_wallet_registered_handshakes = true;
        assert_eq(
            wallet_registered_handshakes.legacy_secret_kinds(),
            BoundedVec::from_array([MessagingSecretKind::wallet_registered_handshake()]),
        );
    }
}
