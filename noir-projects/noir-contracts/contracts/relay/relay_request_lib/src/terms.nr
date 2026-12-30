use aztec::protocol::traits::{Deserialize, Serialize};

/// Hard limit on the encoded arguments of the target call, in bytes and without its selector.
pub global MAX_TARGET_ARGS_LEN: u32 = 65_536;

global TIP_BITS: u32 = 80;
global DEADLINE_BITS: u32 = 40;

global TWO_POW_80: u128 = 1 << 80;
global TWO_POW_40: u64 = 1 << 40;

/// What an app pays for a relay request, and until when.
///
/// Prices and tips are in AZTEC base units, and deadlines are inclusive Unix timestamps in seconds. The ledger enforces
/// the limits below when it issues a request, while [`pack`](RelayTerms::pack) only checks that the values fit.
#[derive(Deserialize, Eq, Serialize)]
pub struct RelayTerms {
    /// Gas units that cover the target call and the most that the executor can spend around it. For the initial
    /// executor, the latter is [`max_overhead_gas`](crate::gas::max_overhead_gas).
    pub max_total_gas_limit: u32,
    /// Limit on the encoded arguments of the target call, in bytes, including those that the relayer appends.
    pub max_args_len: u32,
    /// Most that the relayer is reimbursed per unit of gas.
    pub max_aztec_per_gas: u64,
    /// Most that the relayer is reimbursed per unit of gas for its priority fee.
    pub max_priority_aztec_per_gas: u64,
    /// Selects the L1 executor. Zero is the initial one. An ID that is not registered on L1 cannot execute the
    /// request, whose funds are locked until the deadline.
    pub execution_authority_id: u16,
    /// Paid to the relayer for a successful execution. At most 80 bits.
    pub relay_tip: u128,
    /// Last second at which the request can execute, at most 7 days after the anchor block. At most 40 bits.
    pub deadline: u64,
    /// Paid to the first prover that covers the request in time. Zero for no reward. At most 80 bits.
    pub latency_tip: u128,
    /// Last second at which a proof earns the latency tip, at most 24 hours after the anchor block. Zero if and only
    /// if there is no latency tip. At most 40 bits.
    pub latency_deadline: u64,
}

impl RelayTerms {
    /// Returns the terms of a request that only rewards a fast proof.
    pub fn proof_only(latency_tip: u128, latency_deadline: u64) -> Self {
        Self {
            max_total_gas_limit: 0,
            max_args_len: 0,
            max_aztec_per_gas: 0,
            max_priority_aztec_per_gas: 0,
            execution_authority_id: 0,
            relay_tip: 0,
            deadline: 0,
            latency_tip,
            latency_deadline,
        }
    }

    /// Returns the most that the request can cost, which is what the ledger takes from the balance of the app.
    pub fn reservation(self) -> u128 {
        self.max_total_gas_limit as u128 * self.max_aztec_per_gas as u128 + self.relay_tip + self.latency_tip
    }

    /// Packs the terms into words A and B, rejecting the ones that exceed their width.
    ///
    /// From the least significant bit, A has the total gas limit (32 bits), the arguments limit (32), the total (64)
    /// and priority (64) price caps and the execution authority ID (16). B has the relay tip (80), the deadline (40),
    /// the latency tip (80) and the latency deadline (40).
    pub fn pack(self) -> (Field, Field) {
        (self.relay_tip as Field).assert_max_bit_size::<TIP_BITS>();
        (self.deadline as Field).assert_max_bit_size::<DEADLINE_BITS>();
        (self.latency_tip as Field).assert_max_bit_size::<TIP_BITS>();
        (self.latency_deadline as Field).assert_max_bit_size::<DEADLINE_BITS>();

        let a = self.max_total_gas_limit as Field
            + self.max_args_len as Field * 0x100000000
            + self.max_aztec_per_gas as Field * 0x10000000000000000
            + self.max_priority_aztec_per_gas as Field * 0x100000000000000000000000000000000
            + self.execution_authority_id as Field * 0x1000000000000000000000000000000000000000000000000;
        let b = self.relay_tip as Field
            + self.deadline as Field * 0x100000000000000000000
            + self.latency_tip as Field * 0x1000000000000000000000000000000
            + self.latency_deadline as Field * 0x100000000000000000000000000000000000000000000000000;
        (a, b)
    }

    /// Unpacks words A and B, rejecting them if any unused high bit is set.
    pub fn unpack(a: Field, b: Field) -> Self {
        let (a_low, a_high) = split_word(a);
        let (b_low, b_high) = split_word(b);
        let terms = Self {
            max_total_gas_limit: a_low as u32,
            max_args_len: (a_low >> 32) as u32,
            max_aztec_per_gas: (a_low >> 64) as u64,
            max_priority_aztec_per_gas: a_high as u64,
            execution_authority_id: (a_high >> 64) as u16,
            relay_tip: b_low % TWO_POW_80,
            deadline: (b_low >> 80) as u64 % TWO_POW_40,
            // Straddles both halves: its lowest 8 bits are the highest of the lower one.
            latency_tip: (b_low >> 120) + (b_high % (1 << 72)) * 256,
            latency_deadline: (b_high >> 72) as u64 % TWO_POW_40,
        };
        assert_eq(terms.pack(), (a, b), "Unused bits are set in the relay terms");
        terms
    }
}

/// Splits a word into its lowest and highest 128 bits.
fn split_word(word: Field) -> (u128, u128) {
    let low = word as u128;
    let high = (word - low as Field) / 0x100000000000000000000000000000000;
    (low, high as u128)
}
