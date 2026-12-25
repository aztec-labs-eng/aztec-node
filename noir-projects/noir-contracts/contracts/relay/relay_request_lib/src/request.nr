use aztec::protocol::{address::{AztecAddress, EthAddress}, hash::sha256_to_field, traits::ToField};

global DOMAIN_TAG: str<14> = "AZTEC_RELAY_V1";
global WITHDRAWAL_DOMAIN_TAG: str<25> = "AZTEC_RELAY_WITHDRAWAL_V1";

/// The ledger and vault pair that a request or withdrawal belongs to.
#[derive(Eq)]
pub struct RelayDeployment {
    pub l1_chain_id: Field,
    pub rollup_version: Field,
    /// The L2 contract that holds the balances of the apps.
    pub ledger: AztecAddress,
    /// The L1 contract that settles requests and pays withdrawals.
    pub vault: EthAddress,
}

impl RelayDeployment {
    /// Computes the domain separator of the requests of this deployment.
    pub fn domain(self) -> Field {
        self.tagged_domain(DOMAIN_TAG)
    }

    /// Computes the domain separator of the withdrawals of this deployment.
    pub fn withdrawal_domain(self) -> Field {
        self.tagged_domain(WITHDRAWAL_DOMAIN_TAG)
    }

    fn tagged_domain<let N: u32>(self, tag: str<N>) -> Field {
        self.vault.validate();
        let tag = tag.as_bytes();
        let mut tag_word = [0; 32];
        for i in 0..tag.len() {
            tag_word[i] = tag[i];
        }
        let words = [self.l1_chain_id, self.rollup_version, self.ledger.to_field(), self.vault.to_field()];
        sha256_to_field(tag_word.concat(words_to_bytes(words)))
    }
}

/// The five values that identify and price a relay request.
#[derive(Eq)]
pub struct RelayRequest {
    /// The contract that pays for the request.
    pub app: AztecAddress,
    /// Chosen by the app to tell its requests apart.
    pub salt: Field,
    /// Commitment to the payload, or zero for a request that only rewards a fast proof.
    pub payload_hash: Field,
    /// First word of the packed [`RelayTerms`](crate::terms::RelayTerms).
    pub a: Field,
    /// Second word of the packed [`RelayTerms`](crate::terms::RelayTerms).
    pub b: Field,
}

impl RelayRequest {
    /// Computes the ID of the request, which is also the content of the message that the ledger sends to the vault.
    ///
    /// It does not check that the values are valid. The ledger does so before it issues a request.
    pub fn id(self, deployment: RelayDeployment) -> Field {
        sha256_words(
            [deployment.domain(), self.app.to_field(), self.salt, self.payload_hash, self.a, self.b],
        )
    }
}

/// Hashes fields as 32-byte big-endian words.
pub(crate) fn sha256_words<let N: u32>(words: [Field; N]) -> Field {
    sha256_to_field(words_to_bytes(words))
}

fn words_to_bytes<let N: u32>(words: [Field; N]) -> [u8; N * 32] {
    let mut bytes = [0; N * 32];
    for i in 0..N {
        let word: [u8; 32] = words[i].to_be_bytes();
        for j in 0..32 {
            bytes[i * 32 + j] = word[j];
        }
    }
    bytes
}
