use crate::handshake_secret::compute_handshake_pre_messaging_secret;
use aztec::{
    macros::notes::note,
    messages::delivery::handshake::{AppSiloedHandshakeSecrets, HandshakeDetails},
    protocol::{
        address::AztecAddress,
        constants::DOM_SEP__CONSTRAINED_MSG_SENDER_SECRET,
        hash::poseidon2_hash_with_separator,
        traits::{Deserialize, Packable, Serialize, ToField},
    },
};

/// A record of a handshake established by the note's owner (the sender).
///
/// Stored in [`crate::HandshakeRegistry`]'s `handshakes` state. The registry only hands out the app-siloed forms of its
/// secrets.
#[derive(Deserialize, Eq, Packable, Serialize)]
#[note]
pub struct HandshakeNote {
    /// The handshake's secret, which the recipient can also derive.
    handshake_secret: Field,
    /// The random secret the [sender-only secret][AppSiloedHandshakeSecrets::sender_only] derives from, generated when
    /// the handshake is stored and never shared with the recipient.
    sender_secret: Field,
    details: HandshakeDetails,
}

impl HandshakeNote {
    pub(crate) fn new(handshake_secret: Field, sender_secret: Field, details: HandshakeDetails) -> Self {
        Self { handshake_secret, sender_secret, details }
    }

    pub(crate) fn details(self) -> HandshakeDetails {
        self.details
    }

    /// Returns the [app-siloed handshake secrets][AppSiloedHandshakeSecrets] for `caller`, so that each contract gets
    /// different values for the same note.
    pub(crate) fn app_siloed_secrets_for(self, caller: AztecAddress) -> AppSiloedHandshakeSecrets {
        AppSiloedHandshakeSecrets {
            pre_messaging_secret: compute_handshake_pre_messaging_secret(self.handshake_secret, caller),
            sender_only: poseidon2_hash_with_separator(
                [self.sender_secret, caller.to_field()],
                DOM_SEP__CONSTRAINED_MSG_SENDER_SECRET,
            ),
        }
    }
}
