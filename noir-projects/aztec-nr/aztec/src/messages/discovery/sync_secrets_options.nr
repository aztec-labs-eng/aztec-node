use crate::{
    ephemeral::EphemeralArray, messages::processing::provided_secret::ProvidedSecret, protocol::traits::Serialize,
};

/// Capacity of the kinds list sent to the oracle.
pub(crate) global MAX_MESSAGING_SECRET_KINDS: u32 = 16;

/// The messaging secrets a sync searches logs with.
pub struct SyncSecretsOptions {
    recipient_tsk: bool,
    address_derived: bool,
    registered_arbitrary_secrets: bool,
    wallet_registered_handshakes: bool,
    pub(crate) provided_secrets: EphemeralArray<ProvidedSecret>,
}

impl SyncSecretsOptions {
    pub unconstrained fn new() -> Self {
        Self {
            recipient_tsk: false,
            address_derived: false,
            registered_arbitrary_secrets: false,
            wallet_registered_handshakes: false,
            provided_secrets: EphemeralArray::empty(),
        }
    }

    /// Adds every kind of secret.
    ///
    /// Provided secrets are not a kind: add them with [`Self::with_provided_secrets`].
    pub fn with_all_kinds(self) -> Self {
        self
            .with_recipient_tsk()
            .with_address_derived()
            .with_registered_arbitrary_secrets()
            .with_wallet_registered_handshakes()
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

    /// Adds the handshakes the recipient registered in their wallet by hand.
    ///
    /// The handshakes that
    /// [`get_handshake_messaging_secrets`](crate::messages::delivery::handshake::get_handshake_messaging_secrets)
    /// returns are not a kind: add them with [`Self::with_provided_secrets`].
    pub fn with_wallet_registered_handshakes(mut self) -> Self {
        self.wallet_registered_handshakes = true;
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
            kinds.push(MessagingSecretKind::registered_arbitrary_secret());
        }
        if self.wallet_registered_handshakes {
            kinds.push(MessagingSecretKind::wallet_registered_handshake());
        }
        kinds
    }
}

#[derive(Eq, Serialize)]
pub(crate) struct MessagingSecretKind {
    inner: u8,
}

impl MessagingSecretKind {
    fn recipient_tsk() -> Self {
        Self { inner: 1 }
    }

    fn address_derived() -> Self {
        Self { inner: 2 }
    }

    fn registered_arbitrary_secret() -> Self {
        Self { inner: 3 }
    }

    fn wallet_registered_handshake() -> Self {
        Self { inner: 4 }
    }
}

mod test {
    use super::{MessagingSecretKind, SyncSecretsOptions};

    #[test]
    unconstrained fn new_selects_no_kind() {
        assert_eq(SyncSecretsOptions::new().secret_kinds().len(), 0);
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
            BoundedVec::from_array([MessagingSecretKind::registered_arbitrary_secret()]),
        );
        assert_eq(
            SyncSecretsOptions::new().with_wallet_registered_handshakes().secret_kinds(),
            BoundedVec::from_array([MessagingSecretKind::wallet_registered_handshake()]),
        );
    }

    #[test]
    unconstrained fn with_all_kinds_selects_every_kind() {
        assert_eq(
            SyncSecretsOptions::new().with_all_kinds().secret_kinds(),
            BoundedVec::from_array([
                MessagingSecretKind::recipient_tsk(),
                MessagingSecretKind::address_derived(),
                MessagingSecretKind::registered_arbitrary_secret(),
                MessagingSecretKind::wallet_registered_handshake(),
            ]),
        );
    }
}
