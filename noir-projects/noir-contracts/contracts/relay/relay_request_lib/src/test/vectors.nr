// DO NOT EDIT. Generated from yarn-project/relay-lib/fixtures/v1, see the README there.

/// Requests with their commitments.
pub mod requests {
    use crate::{
        payload::{MessageReference, RelayPayload},
        request::RelayDeployment,
        terms::RelayTerms,
        test::{check_request, RequestVector},
    };
    use aztec::protocol::{address::{AztecAddress, EthAddress}, traits::FromField};

    pub fn vanilla() -> RequestVector<32, 0, 0> {
        // noir-fmt:ignore
        RequestVector {
            deployment: RelayDeployment { l1_chain_id: 1, rollup_version: 6, ledger: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000002), vault: EthAddress::from_field(0x0000000000000000000000000000000000000003) },
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 300000, max_args_len: 4096, max_aztec_per_gas: 100000, max_priority_aztec_per_gas: 12000, execution_authority_id: 0, relay_tip: 200, deadline: 1900086400, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::some(RelayPayload { payload_type: 0x00000001, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x00, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x07], messages: [], handler_data: [] }),
            domain: 0x00b31d5ef777455a57f724cc4963ef92417e3eb15640b61412ef3c16b86e2da6,
            a: 0x00000000000000000000000000002ee000000000000186a000001000000493e0,
            b: 0x000000713fc1100000000000000000012c0071410480000000000000000000c8,
            reservation: 30000000500,
            payload_hash: 0x006196ba7d3f27dbcbe58be349dc9f9d36f82d3f5bb06a94ba442dea0f42e346,
            request_id: 0x000f4aed81e16c9423f4c94fcb2ee5259c3edce85019e098503bd215e1d39e24,
            leaf: 0x00454542d5e1309659fbbda883682c737f779aa812322fa36f0634b3d0e9f0ea,
        }
    }

    #[test]
    unconstrained fn reproduces_vanilla() {
        check_request(vanilla());
    }

    pub fn oxide_hash_only() -> RequestVector<64, 1, 0> {
        // noir-fmt:ignore
        RequestVector {
            deployment: RelayDeployment { l1_chain_id: 1, rollup_version: 6, ledger: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000002), vault: EthAddress::from_field(0x0000000000000000000000000000000000000003) },
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 300000, max_args_len: 4096, max_aztec_per_gas: 100000, max_priority_aztec_per_gas: 12000, execution_authority_id: 0, relay_tip: 200, deadline: 1900086400, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::some(RelayPayload { payload_type: 0x00010001, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x03, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40], messages: [MessageReference { hash: 0x0000000000000000000000000000000000000000000000000000000000000009, index: Option::none(), tx_hash: Option::none() }], handler_data: [] }),
            domain: 0x00b31d5ef777455a57f724cc4963ef92417e3eb15640b61412ef3c16b86e2da6,
            a: 0x00000000000000000000000000002ee000000000000186a000001000000493e0,
            b: 0x000000713fc1100000000000000000012c0071410480000000000000000000c8,
            reservation: 30000000500,
            payload_hash: 0x0016b7c495d6fa66b6b44acacd70776fb3cea888688fa9d9d4d5037f59cc2ed2,
            request_id: 0x00ba7855e0b2959cde391502a187619c2130717dbe17208a36735b8f3f9ae0ec,
            leaf: 0x0042c94474b613f9e6d740ef581fd535617e6b75127be38ef96d0a02c7d8b270,
        }
    }

    #[test]
    unconstrained fn reproduces_oxide_hash_only() {
        check_request(oxide_hash_only());
    }

    pub fn l1_resolver() -> RequestVector<32, 0, 20> {
        // noir-fmt:ignore
        RequestVector {
            deployment: RelayDeployment { l1_chain_id: 1, rollup_version: 6, ledger: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000002), vault: EthAddress::from_field(0x0000000000000000000000000000000000000003) },
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 300000, max_args_len: 4096, max_aztec_per_gas: 100000, max_priority_aztec_per_gas: 12000, execution_authority_id: 0, relay_tip: 200, deadline: 1900086400, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::some(RelayPayload { payload_type: 0x00020001, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x02, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x20], messages: [], handler_data: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0a] }),
            domain: 0x00b31d5ef777455a57f724cc4963ef92417e3eb15640b61412ef3c16b86e2da6,
            a: 0x00000000000000000000000000002ee000000000000186a000001000000493e0,
            b: 0x000000713fc1100000000000000000012c0071410480000000000000000000c8,
            reservation: 30000000500,
            payload_hash: 0x003a585a9d5369d095933687af47a9698d7349788cd35bac1bd2dc745bede824,
            request_id: 0x002cc2a0ee9bdac077260cf675b6ed04abcbd2565e6928d81e33e7a41af7553b,
            leaf: 0x001f0dfdffcdc774e96ff73cc706dc9e360823bffd107dc76a43fdd4fb40c496,
        }
    }

    #[test]
    unconstrained fn reproduces_l1_resolver() {
        check_request(l1_resolver());
    }

    pub fn plain_http() -> RequestVector<32, 0, 21> {
        // noir-fmt:ignore
        RequestVector {
            deployment: RelayDeployment { l1_chain_id: 1, rollup_version: 6, ledger: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000002), vault: EthAddress::from_field(0x0000000000000000000000000000000000000003) },
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 300000, max_args_len: 4096, max_aztec_per_gas: 100000, max_priority_aztec_per_gas: 12000, execution_authority_id: 0, relay_tip: 200, deadline: 1900086400, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::some(RelayPayload { payload_type: 0x00030001, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x02, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x20], messages: [], handler_data: [0x68, 0x74, 0x74, 0x70, 0x73, 0x3a, 0x2f, 0x2f, 0x65, 0x78, 0x61, 0x6d, 0x70, 0x6c, 0x65, 0x2e, 0x6f, 0x72, 0x67, 0x2f, 0x71] }),
            domain: 0x00b31d5ef777455a57f724cc4963ef92417e3eb15640b61412ef3c16b86e2da6,
            a: 0x00000000000000000000000000002ee000000000000186a000001000000493e0,
            b: 0x000000713fc1100000000000000000012c0071410480000000000000000000c8,
            reservation: 30000000500,
            payload_hash: 0x00f836e2b2cf3d1325da93089355c0391104642691114bfdd11acabe125d774a,
            request_id: 0x0022d922d168adb6e409a36c3d0dabc70c38f6a973c5b742ed7c078248971c53,
            leaf: 0x005a9b4989f2dcbc1acab7868d9368f5769549ca3f889624ca2ffa151ff4dfe8,
        }
    }

    #[test]
    unconstrained fn reproduces_plain_http() {
        check_request(plain_http());
    }

    pub fn proof_only() -> RequestVector<0, 0, 0> {
        // noir-fmt:ignore
        RequestVector {
            deployment: RelayDeployment { l1_chain_id: 1, rollup_version: 6, ledger: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000002), vault: EthAddress::from_field(0x0000000000000000000000000000000000000003) },
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 0, max_args_len: 0, max_aztec_per_gas: 0, max_priority_aztec_per_gas: 0, execution_authority_id: 0, relay_tip: 0, deadline: 0, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::none(),
            domain: 0x00b31d5ef777455a57f724cc4963ef92417e3eb15640b61412ef3c16b86e2da6,
            a: 0x0000000000000000000000000000000000000000000000000000000000000000,
            b: 0x000000713fc1100000000000000000012c000000000000000000000000000000,
            reservation: 300,
            payload_hash: 0x0000000000000000000000000000000000000000000000000000000000000000,
            request_id: 0x004ac766692ffc34f9c2e9f7651a4601bf7a714485a21e8409943539e022c626,
            leaf: 0x009e3fa9dd6daef04187a35aabc8efef7b7c66b06825c75d8452f32554bbd679,
        }
    }

    #[test]
    unconstrained fn reproduces_proof_only() {
        check_request(proof_only());
    }

    pub fn oxide() -> RequestVector<64, 1, 62> {
        // noir-fmt:ignore
        RequestVector {
            deployment: RelayDeployment { l1_chain_id: 1, rollup_version: 6, ledger: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000002), vault: EthAddress::from_field(0x0000000000000000000000000000000000000003) },
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 300000, max_args_len: 4096, max_aztec_per_gas: 100000, max_priority_aztec_per_gas: 12000, execution_authority_id: 0, relay_tip: 200, deadline: 1900086400, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::some(RelayPayload { payload_type: 0x00010001, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x03, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40], messages: [MessageReference { hash: 0x0000000000000000000000000000000000000000000000000000000000000009, index: Option::none(), tx_hash: Option::none() }], handler_data: [0x68, 0x74, 0x74, 0x70, 0x73, 0x3a, 0x2f, 0x2f, 0x66, 0x6c, 0x65, 0x65, 0x74, 0x2e, 0x65, 0x78, 0x61, 0x6d, 0x70, 0x6c, 0x65, 0x2e, 0x6f, 0x72, 0x67, 0x2f, 0x76, 0x31, 0x2f, 0x66, 0x69, 0x6e, 0x61, 0x6c, 0x69, 0x7a, 0x65, 0x3f, 0x69, 0x6e, 0x73, 0x74, 0x61, 0x6e, 0x63, 0x65, 0x3d, 0x61, 0x25, 0x32, 0x46, 0x62, 0x26, 0x6d, 0x6f, 0x64, 0x65, 0x3d, 0x66, 0x61, 0x73, 0x74] }),
            domain: 0x00b31d5ef777455a57f724cc4963ef92417e3eb15640b61412ef3c16b86e2da6,
            a: 0x00000000000000000000000000002ee000000000000186a000001000000493e0,
            b: 0x000000713fc1100000000000000000012c0071410480000000000000000000c8,
            reservation: 30000000500,
            payload_hash: 0x00f6e07b5f54f3d73d9190e191d4ad19b165dbc5042667acf7a10e9978b3c399,
            request_id: 0x006c62ca5279f388c92a736a9694b7400177c23379a0341f0099f74ebb034ae4,
            leaf: 0x0084ca68c393b5660f8a62bdd0b6c4a01eae40ec97bf1de695752e35412b0c45,
        }
    }

    #[test]
    unconstrained fn reproduces_oxide() {
        check_request(oxide());
    }

    pub fn oxide_other_url() -> RequestVector<64, 1, 62> {
        // noir-fmt:ignore
        RequestVector {
            deployment: RelayDeployment { l1_chain_id: 1, rollup_version: 6, ledger: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000002), vault: EthAddress::from_field(0x0000000000000000000000000000000000000003) },
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 300000, max_args_len: 4096, max_aztec_per_gas: 100000, max_priority_aztec_per_gas: 12000, execution_authority_id: 0, relay_tip: 200, deadline: 1900086400, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::some(RelayPayload { payload_type: 0x00010001, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x03, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40], messages: [MessageReference { hash: 0x0000000000000000000000000000000000000000000000000000000000000009, index: Option::none(), tx_hash: Option::none() }], handler_data: [0x68, 0x74, 0x74, 0x70, 0x73, 0x3a, 0x2f, 0x2f, 0x66, 0x6c, 0x65, 0x65, 0x74, 0x2e, 0x65, 0x78, 0x61, 0x6d, 0x70, 0x6c, 0x65, 0x2e, 0x6f, 0x72, 0x67, 0x2f, 0x76, 0x31, 0x2f, 0x66, 0x69, 0x6e, 0x61, 0x6c, 0x69, 0x7a, 0x65, 0x3f, 0x6d, 0x6f, 0x64, 0x65, 0x3d, 0x66, 0x61, 0x73, 0x74, 0x26, 0x69, 0x6e, 0x73, 0x74, 0x61, 0x6e, 0x63, 0x65, 0x3d, 0x61, 0x25, 0x32, 0x46, 0x62] }),
            domain: 0x00b31d5ef777455a57f724cc4963ef92417e3eb15640b61412ef3c16b86e2da6,
            a: 0x00000000000000000000000000002ee000000000000186a000001000000493e0,
            b: 0x000000713fc1100000000000000000012c0071410480000000000000000000c8,
            reservation: 30000000500,
            payload_hash: 0x00925f766fa64386cec9b84e0072d9b47aa05a659c15ea9176d95fddb07591b6,
            request_id: 0x004610741ee52ee47225b45d21666e5b02b2efe5c97224a139ec15a4ac05424b,
            leaf: 0x0093c6fa0d04e9b322d672ed07e57d54cf0b121b5551c8caa203a421efe988fe,
        }
    }

    #[test]
    unconstrained fn reproduces_oxide_other_url() {
        check_request(oxide_other_url());
    }

    pub fn l1_resolver_with_witness() -> RequestVector<32, 1, 20> {
        // noir-fmt:ignore
        RequestVector {
            deployment: RelayDeployment { l1_chain_id: 1, rollup_version: 6, ledger: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000002), vault: EthAddress::from_field(0x0000000000000000000000000000000000000003) },
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 300000, max_args_len: 512, max_aztec_per_gas: 100000, max_priority_aztec_per_gas: 12000, execution_authority_id: 0, relay_tip: 200, deadline: 1900086400, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::some(RelayPayload { payload_type: 0x00020001, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x03, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x20], messages: [MessageReference { hash: 0x0000000000000000000000000000000000000000000000000000000000000009, index: Option::none(), tx_hash: Option::none() }], handler_data: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0a] }),
            domain: 0x00b31d5ef777455a57f724cc4963ef92417e3eb15640b61412ef3c16b86e2da6,
            a: 0x00000000000000000000000000002ee000000000000186a000000200000493e0,
            b: 0x000000713fc1100000000000000000012c0071410480000000000000000000c8,
            reservation: 30000000500,
            payload_hash: 0x004bf3011fc0965c57b0542524dee027225207ca62dadd1f3df6e48cc8327ca7,
            request_id: 0x004352de66ddf2ea693f74f8e20557c8fa2f45f9e0c525f50181c7cef2d4c47b,
            leaf: 0x007ff97b465432a43ef0a924054e566daf880cfafa9dbb2133bb93774c33586e,
        }
    }

    #[test]
    unconstrained fn reproduces_l1_resolver_with_witness() {
        check_request(l1_resolver_with_witness());
    }

    pub fn other_l1_chain() -> RequestVector<32, 0, 0> {
        // noir-fmt:ignore
        RequestVector {
            deployment: RelayDeployment { l1_chain_id: 11155111, rollup_version: 6, ledger: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000002), vault: EthAddress::from_field(0x0000000000000000000000000000000000000003) },
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 300000, max_args_len: 4096, max_aztec_per_gas: 100000, max_priority_aztec_per_gas: 12000, execution_authority_id: 0, relay_tip: 200, deadline: 1900086400, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::some(RelayPayload { payload_type: 0x00000001, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x00, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x07], messages: [], handler_data: [] }),
            domain: 0x00d56fcd6a627f374ae23191987353463b53bba1dcdfca03769ccedda4fbdae9,
            a: 0x00000000000000000000000000002ee000000000000186a000001000000493e0,
            b: 0x000000713fc1100000000000000000012c0071410480000000000000000000c8,
            reservation: 30000000500,
            payload_hash: 0x006196ba7d3f27dbcbe58be349dc9f9d36f82d3f5bb06a94ba442dea0f42e346,
            request_id: 0x00bc370ace9494c750a76cf8bec99228a8c611d212b8bef92c0c167f1e331acb,
            leaf: 0x004a42227ccdc4ced7f45a43c810304152b50063b3863e9c9829af31e79bf333,
        }
    }

    #[test]
    unconstrained fn reproduces_other_l1_chain() {
        check_request(other_l1_chain());
    }

    pub fn other_rollup_version() -> RequestVector<32, 0, 0> {
        // noir-fmt:ignore
        RequestVector {
            deployment: RelayDeployment { l1_chain_id: 1, rollup_version: 7, ledger: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000002), vault: EthAddress::from_field(0x0000000000000000000000000000000000000003) },
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 300000, max_args_len: 4096, max_aztec_per_gas: 100000, max_priority_aztec_per_gas: 12000, execution_authority_id: 0, relay_tip: 200, deadline: 1900086400, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::some(RelayPayload { payload_type: 0x00000001, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x00, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x07], messages: [], handler_data: [] }),
            domain: 0x0095fc3b23d1681f3939ea631b4eae71b0640757a1266d0eaef0a38b9fc9ae66,
            a: 0x00000000000000000000000000002ee000000000000186a000001000000493e0,
            b: 0x000000713fc1100000000000000000012c0071410480000000000000000000c8,
            reservation: 30000000500,
            payload_hash: 0x006196ba7d3f27dbcbe58be349dc9f9d36f82d3f5bb06a94ba442dea0f42e346,
            request_id: 0x008d46e9547c9e5197e7de9583648a0396a52f87de328b6ad1509f0257c7dcf5,
            leaf: 0x006d08e07de4c30fc47317fbe989d3c79f5b4ea7afc04c95e999b98161fbe9ff,
        }
    }

    #[test]
    unconstrained fn reproduces_other_rollup_version() {
        check_request(other_rollup_version());
    }

    pub fn other_ledger() -> RequestVector<32, 0, 0> {
        // noir-fmt:ignore
        RequestVector {
            deployment: RelayDeployment { l1_chain_id: 1, rollup_version: 6, ledger: AztecAddress::from_field(0x000000000000000000000000000000000000000000000000000000000000000c), vault: EthAddress::from_field(0x0000000000000000000000000000000000000003) },
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 300000, max_args_len: 4096, max_aztec_per_gas: 100000, max_priority_aztec_per_gas: 12000, execution_authority_id: 0, relay_tip: 200, deadline: 1900086400, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::some(RelayPayload { payload_type: 0x00000001, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x00, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x07], messages: [], handler_data: [] }),
            domain: 0x007ec42baa1c1c13510499edba1af1f4c923068b58adc139dc333fd92b30d1ec,
            a: 0x00000000000000000000000000002ee000000000000186a000001000000493e0,
            b: 0x000000713fc1100000000000000000012c0071410480000000000000000000c8,
            reservation: 30000000500,
            payload_hash: 0x006196ba7d3f27dbcbe58be349dc9f9d36f82d3f5bb06a94ba442dea0f42e346,
            request_id: 0x005ad585bdfd57c6fb483f1ffde0bff149b303ba93b09731e8841130458b2c46,
            leaf: 0x00c3ab1beda0bd026e01aff2bcd6a2893d2c8cca1c901ea4ce57da154211cbea,
        }
    }

    #[test]
    unconstrained fn reproduces_other_ledger() {
        check_request(other_ledger());
    }

    pub fn other_vault() -> RequestVector<32, 0, 0> {
        // noir-fmt:ignore
        RequestVector {
            deployment: RelayDeployment { l1_chain_id: 1, rollup_version: 6, ledger: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000002), vault: EthAddress::from_field(0x000000000000000000000000000000000000000d) },
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 300000, max_args_len: 4096, max_aztec_per_gas: 100000, max_priority_aztec_per_gas: 12000, execution_authority_id: 0, relay_tip: 200, deadline: 1900086400, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::some(RelayPayload { payload_type: 0x00000001, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x00, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x07], messages: [], handler_data: [] }),
            domain: 0x007bd73f38040662a79a7a8ef3bb990b421daa223cdf44e058842853299d1ae8,
            a: 0x00000000000000000000000000002ee000000000000186a000001000000493e0,
            b: 0x000000713fc1100000000000000000012c0071410480000000000000000000c8,
            reservation: 30000000500,
            payload_hash: 0x006196ba7d3f27dbcbe58be349dc9f9d36f82d3f5bb06a94ba442dea0f42e346,
            request_id: 0x0073457ae4aa31be71413968874f71cd209d8ae9c5a6962b7f9a26c3b74a6cb9,
            leaf: 0x0000d1aa1abbc2be30adc19d643c6425bc22fe70117945c08a001ffb9006445c,
        }
    }

    #[test]
    unconstrained fn reproduces_other_vault() {
        check_request(other_vault());
    }

    pub fn max_terms() -> RequestVector<32, 1, 21> {
        // noir-fmt:ignore
        RequestVector {
            deployment: RelayDeployment { l1_chain_id: 1, rollup_version: 6, ledger: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000002), vault: EthAddress::from_field(0x0000000000000000000000000000000000000003) },
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 4294967295, max_args_len: 65536, max_aztec_per_gas: 18446744073709551615, max_priority_aztec_per_gas: 18446744073709551615, execution_authority_id: 65535, relay_tip: 1208925819614629174706175, deadline: 1099511627775, latency_tip: 1208925819614629174706175, latency_deadline: 1099511627775 },
            payload: Option::some(RelayPayload { payload_type: 0x00030001, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x0f, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x20], messages: [MessageReference { hash: 0x0000000000000000000000000000000000000000000000000000000000000009, index: Option::none(), tx_hash: Option::none() }], handler_data: [0x68, 0x74, 0x74, 0x70, 0x73, 0x3a, 0x2f, 0x2f, 0x65, 0x78, 0x61, 0x6d, 0x70, 0x6c, 0x65, 0x2e, 0x6f, 0x72, 0x67, 0x2f, 0x71] }),
            domain: 0x00b31d5ef777455a57f724cc4963ef92417e3eb15640b61412ef3c16b86e2da6,
            a: 0x000000000000ffffffffffffffffffffffffffffffffffff00010000ffffffff,
            b: 0x0000ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff,
            reservation: 79230580347456822773888843775,
            payload_hash: 0x002048b5f2e22991c534b1679dec98e82d9e9b85e2bb92b5334570ebec7bd8bd,
            request_id: 0x00a65599fd74b2ee4dccc7b496fb007042daaf23464ffde699ed9b04d3228e9d,
            leaf: 0x00164971de535f42a15ce8d51806ba9bebb9eda30df3fd08c28f48c24c39f836,
        }
    }

    #[test]
    unconstrained fn reproduces_max_terms() {
        check_request(max_terms());
    }

    pub fn reordered_messages() -> RequestVector<32, 2, 0> {
        // noir-fmt:ignore
        RequestVector {
            deployment: RelayDeployment { l1_chain_id: 1, rollup_version: 6, ledger: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000002), vault: EthAddress::from_field(0x0000000000000000000000000000000000000003) },
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 300000, max_args_len: 4096, max_aztec_per_gas: 100000, max_priority_aztec_per_gas: 12000, execution_authority_id: 0, relay_tip: 200, deadline: 1900086400, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::some(RelayPayload { payload_type: 0x00000001, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x01, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x20], messages: [MessageReference { hash: 0x0000000000000000000000000000000000000000000000000000000000000009, index: Option::none(), tx_hash: Option::none() }, MessageReference { hash: 0x000000000000000000000000000000000000000000000000000000000000000a, index: Option::none(), tx_hash: Option::none() }], handler_data: [] }),
            domain: 0x00b31d5ef777455a57f724cc4963ef92417e3eb15640b61412ef3c16b86e2da6,
            a: 0x00000000000000000000000000002ee000000000000186a000001000000493e0,
            b: 0x000000713fc1100000000000000000012c0071410480000000000000000000c8,
            reservation: 30000000500,
            payload_hash: 0x00546335e27954338d170106ffdf45a04c2ffad79f9919b085233a82dfce867a,
            request_id: 0x002df09cccd32e14a2eabfb5652ee618ca288c152b795ad8e7c8e000ed558898,
            leaf: 0x00ba46f0603d3a14374bc22d1140d0ccbd01ea8721df2df7b086146c9f22a0cd,
        }
    }

    #[test]
    unconstrained fn reproduces_reordered_messages() {
        check_request(reordered_messages());
    }

    pub fn reordered_messages_swapped() -> RequestVector<32, 2, 0> {
        // noir-fmt:ignore
        RequestVector {
            deployment: RelayDeployment { l1_chain_id: 1, rollup_version: 6, ledger: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000002), vault: EthAddress::from_field(0x0000000000000000000000000000000000000003) },
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 300000, max_args_len: 4096, max_aztec_per_gas: 100000, max_priority_aztec_per_gas: 12000, execution_authority_id: 0, relay_tip: 200, deadline: 1900086400, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::some(RelayPayload { payload_type: 0x00000001, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x01, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x20], messages: [MessageReference { hash: 0x000000000000000000000000000000000000000000000000000000000000000a, index: Option::none(), tx_hash: Option::none() }, MessageReference { hash: 0x0000000000000000000000000000000000000000000000000000000000000009, index: Option::none(), tx_hash: Option::none() }], handler_data: [] }),
            domain: 0x00b31d5ef777455a57f724cc4963ef92417e3eb15640b61412ef3c16b86e2da6,
            a: 0x00000000000000000000000000002ee000000000000186a000001000000493e0,
            b: 0x000000713fc1100000000000000000012c0071410480000000000000000000c8,
            reservation: 30000000500,
            payload_hash: 0x000b382271aa12724328015f7931c0e1ea8ee1087943a83a302560eac775cf71,
            request_id: 0x00f56ce0adea455734ee8135ecf39a9e788f2e019fbf65ddc7d61864b5d71303,
            leaf: 0x0046fc0ae146838e5e8321fac36407589e98f6613471a8089330b7e1ecf706a8,
        }
    }

    #[test]
    unconstrained fn reproduces_reordered_messages_swapped() {
        check_request(reordered_messages_swapped());
    }

    pub fn finalize_withdrawal() -> RequestVector<160, 1, 0> {
        // noir-fmt:ignore
        RequestVector {
            deployment: RelayDeployment { l1_chain_id: 1, rollup_version: 6, ledger: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000002), vault: EthAddress::from_field(0x0000000000000000000000000000000000000003) },
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 300000, max_args_len: 4096, max_aztec_per_gas: 100000, max_priority_aztec_per_gas: 12000, execution_authority_id: 0, relay_tip: 200, deadline: 1900086400, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::some(RelayPayload { payload_type: 0x00000001, target: EthAddress::from_field(0x0000000000000000000000000000000000000003), selector: 0x809151b0, flags: 0x01, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x05, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xa0], messages: [MessageReference { hash: 0x0040c7475803c401a2c12118991d9b475b5458442f926ef59ff1ec9f0cb07e8b, index: Option::none(), tx_hash: Option::none() }], handler_data: [] }),
            domain: 0x00b31d5ef777455a57f724cc4963ef92417e3eb15640b61412ef3c16b86e2da6,
            a: 0x00000000000000000000000000002ee000000000000186a000001000000493e0,
            b: 0x000000713fc1100000000000000000012c0071410480000000000000000000c8,
            reservation: 30000000500,
            payload_hash: 0x00a758153dc413cfd55fb4e22bf7f2549b516c71518d457d282e821f090f4db4,
            request_id: 0x000d9c9b7359273c1766495cf355b6132fafaa0b220ca9d06d0a5308202c0b98,
            leaf: 0x002c4ade66a209acf7f809e817fd8b3bfebb94c1d7b554c485973f2f1aa98aa0,
        }
    }

    #[test]
    unconstrained fn reproduces_finalize_withdrawal() {
        check_request(finalize_withdrawal());
    }

    pub fn executable_l1_resolver() -> RequestVector<32, 0, 20> {
        // noir-fmt:ignore
        RequestVector {
            deployment: RelayDeployment { l1_chain_id: 1, rollup_version: 6, ledger: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000002), vault: EthAddress::from_field(0x0000000000000000000000000000000000000003) },
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 700000, max_args_len: 4096, max_aztec_per_gas: 100000, max_priority_aztec_per_gas: 12000, execution_authority_id: 0, relay_tip: 200, deadline: 1900086400, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::some(RelayPayload { payload_type: 0x00020001, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x02, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x20], messages: [], handler_data: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0a] }),
            domain: 0x00b31d5ef777455a57f724cc4963ef92417e3eb15640b61412ef3c16b86e2da6,
            a: 0x00000000000000000000000000002ee000000000000186a000001000000aae60,
            b: 0x000000713fc1100000000000000000012c0071410480000000000000000000c8,
            reservation: 70000000500,
            payload_hash: 0x003a585a9d5369d095933687af47a9698d7349788cd35bac1bd2dc745bede824,
            request_id: 0x0091dfa80ba7ca40ed143878863bc0ec549d252eee51c10971cc061957b30c80,
            leaf: 0x0075ddf091ffd820034110a6bfa29281ca996aff5d1c87fbab68602572924cd1,
        }
    }

    #[test]
    unconstrained fn reproduces_executable_l1_resolver() {
        check_request(executable_l1_resolver());
    }

    pub fn executable_plain_http() -> RequestVector<32, 0, 21> {
        // noir-fmt:ignore
        RequestVector {
            deployment: RelayDeployment { l1_chain_id: 1, rollup_version: 6, ledger: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000002), vault: EthAddress::from_field(0x0000000000000000000000000000000000000003) },
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 700000, max_args_len: 4096, max_aztec_per_gas: 100000, max_priority_aztec_per_gas: 12000, execution_authority_id: 0, relay_tip: 200, deadline: 1900086400, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::some(RelayPayload { payload_type: 0x00030001, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x02, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x20], messages: [], handler_data: [0x68, 0x74, 0x74, 0x70, 0x73, 0x3a, 0x2f, 0x2f, 0x65, 0x78, 0x61, 0x6d, 0x70, 0x6c, 0x65, 0x2e, 0x6f, 0x72, 0x67, 0x2f, 0x71] }),
            domain: 0x00b31d5ef777455a57f724cc4963ef92417e3eb15640b61412ef3c16b86e2da6,
            a: 0x00000000000000000000000000002ee000000000000186a000001000000aae60,
            b: 0x000000713fc1100000000000000000012c0071410480000000000000000000c8,
            reservation: 70000000500,
            payload_hash: 0x00f836e2b2cf3d1325da93089355c0391104642691114bfdd11acabe125d774a,
            request_id: 0x0007bb76e1d7edc7f9f58dc825a51aa50fe127a66ae243aa0764fbd9fcb719a7,
            leaf: 0x0068c8c70f22a505149c4caec7abcb1496e419665103fdb08610d89d5d329e6f,
        }
    }

    #[test]
    unconstrained fn reproduces_executable_plain_http() {
        check_request(executable_plain_http());
    }

    pub fn executable_oxide() -> RequestVector<448, 1, 62> {
        // noir-fmt:ignore
        RequestVector {
            deployment: RelayDeployment { l1_chain_id: 31337, rollup_version: 6, ledger: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000002), vault: EthAddress::from_field(0x0000000000000000000000000000000000000003) },
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 1500000, max_args_len: 4096, max_aztec_per_gas: 100000, max_priority_aztec_per_gas: 12000, execution_authority_id: 0, relay_tip: 200, deadline: 1900086400, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::some(RelayPayload { payload_type: 0x00010001, target: EthAddress::from_field(0x92ccb410b8d715cf5ac9f51a67776fc8f55557f6), selector: 0xc46d34c9, flags: 0x03, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0f, 0x1d, 0xe0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xe8, 0xec, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0d, 0xe0, 0xb6, 0xb3, 0xa7, 0x64, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x5c, 0x02, 0xa4, 0x84, 0x52, 0xce, 0xa3, 0xfe, 0x5a, 0xee, 0x58, 0x5b, 0xbd, 0x35, 0x93, 0xbf, 0xd5, 0xcc, 0x4c, 0xc0, 0xc8, 0x25, 0xe5, 0xa7, 0x87, 0x12, 0x94, 0xfa, 0x34, 0xbe, 0xca, 0xa1, 0x00, 0x3e, 0x1f, 0x1a, 0x6f, 0xa1, 0xa6, 0x27, 0xe3, 0x81, 0x5e, 0x89, 0x08, 0x1c, 0xad, 0x5e, 0x97, 0xae, 0xc5, 0xea, 0x28, 0x67, 0x93, 0xb8, 0xb5, 0xab, 0xdd, 0xf7, 0x6f, 0xb6, 0x67, 0x50, 0x64, 0x3b, 0x4d, 0x7b, 0x3e, 0x2e, 0x2d, 0x6e, 0xe8, 0xdd, 0x3b, 0xab, 0x47, 0x85, 0x3c, 0x12, 0x05, 0x93, 0xe3, 0x1e, 0xbb, 0x32, 0xe1, 0x6c, 0x43, 0xf4, 0xeb, 0xcd, 0x04, 0x7f, 0x65, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x20, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x60, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x20, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0a, 0x11, 0xce, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00], messages: [MessageReference { hash: 0x003e21f7ddba9ddb0aaf1576e7c4f8f8417b339628cdafd8b499cfc1ee7e00d8, index: Option::none(), tx_hash: Option::none() }], handler_data: [0x68, 0x74, 0x74, 0x70, 0x73, 0x3a, 0x2f, 0x2f, 0x66, 0x6c, 0x65, 0x65, 0x74, 0x2e, 0x65, 0x78, 0x61, 0x6d, 0x70, 0x6c, 0x65, 0x2e, 0x6f, 0x72, 0x67, 0x2f, 0x76, 0x31, 0x2f, 0x66, 0x69, 0x6e, 0x61, 0x6c, 0x69, 0x7a, 0x65, 0x3f, 0x69, 0x6e, 0x73, 0x74, 0x61, 0x6e, 0x63, 0x65, 0x3d, 0x61, 0x25, 0x32, 0x46, 0x62, 0x26, 0x6d, 0x6f, 0x64, 0x65, 0x3d, 0x66, 0x61, 0x73, 0x74] }),
            domain: 0x004cb86c062e4cd02bc1cf7126a9560c6f581baa1eb45177e549c858b3b080b5,
            a: 0x00000000000000000000000000002ee000000000000186a0000010000016e360,
            b: 0x000000713fc1100000000000000000012c0071410480000000000000000000c8,
            reservation: 150000000500,
            payload_hash: 0x00db29315fb08827284c1bc00802bc530eda272448ca370be52644141e199881,
            request_id: 0x001e6fcdfc39394ab9c3d166dcf0098f54cb93a0ae59344b7b63a85f0ffb61a2,
            leaf: 0x0076660e44e0ab1bde5d8137229654431ac2d11027586b8a24c179c8c66b8119,
        }
    }

    #[test]
    unconstrained fn reproduces_executable_oxide() {
        check_request(executable_oxide());
    }
}

/// Requests from the TypeScript builders, whose payloads the constructors of the library have to create too.
mod built_requests {
    use crate::{
        payload::{EXPOSE_CONTEXT_FLAG, MessageReference, RelayPayload, REQUIRE_PROVEN_FLAG},
        request::RelayDeployment,
        terms::RelayTerms,
        test::{check_built_request, RequestVector},
        withdrawal::RelayWithdrawal,
    };
    use aztec::protocol::{address::{AztecAddress, EthAddress}, traits::FromField};

    fn vanilla() -> RequestVector<64, 0, 0> {
        // noir-fmt:ignore
        RequestVector {
            deployment: RelayDeployment { l1_chain_id: 11155111, rollup_version: 4000000001, ledger: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000001111), vault: EthAddress::from_field(0x0000000000000000000000000000000000002222) },
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000003333),
            salt: 0x0000000000000000000000000000000000000000000000000000000000004444,
            terms: RelayTerms { max_total_gas_limit: 396240, execution_authority_id: 0, max_args_len: 8192, max_aztec_per_gas: 1000000007, max_priority_aztec_per_gas: 1000003, relay_tip: 12345678901234567, deadline: 1900003600, latency_tip: 7654321, latency_deadline: 1900001800 },
            payload: Option::some(RelayPayload { payload_type: 0x1, target: EthAddress::from_field(0x0000000000000000000000000000000000005678), selector: 0xb7535bc8, flags: 0x0, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x12, 0x34, 0x56, 0x78, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00], messages: [], handler_data: [] }),
            domain: 0x005e7c02974de30ad758c6f99b677f673291cf4e033e815cfd8a911c1260945f,
            a: 340283387768039244725509200392385823099980752,
            b: 3053185176580561189712223961154312923106226686754382614504267561257863,
            reservation: 12741918911662568,
            payload_hash: 0x00da3d5feb2183954cf88eb2c52bdb0babbc0392585e539b1a63d29dc73d65fb,
            request_id: 0x00069df3c80a10fbebfd448cb00fa36c192786dcb049be7854c6723f1ad4f428,
            leaf: 0x00be03105e5369a899d11457ca1e373350f2956d5fe7ec827b9a5819224d523e,
        }
    }

    #[test]
    unconstrained fn creates_vanilla() {
        // noir-fmt:ignore
        let payload = RelayPayload::vanilla(EthAddress::from_field(0x0000000000000000000000000000000000005678), 0xb7535bc8, (0x0000000000000000000000000000000000000000000000000000001234567890 as Field).to_be_bytes::<32>().concat((1267650600228229401496703205376 as Field).to_be_bytes::<32>()));
        check_built_request(payload, vanilla());
    }

    fn proven_call_with_context() -> RequestVector<64, 0, 0> {
        // noir-fmt:ignore
        RequestVector {
            deployment: RelayDeployment { l1_chain_id: 11155111, rollup_version: 4000000001, ledger: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000001111), vault: EthAddress::from_field(0x0000000000000000000000000000000000002222) },
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000003333),
            salt: 0x0000000000000000000000000000000000000000000000000000000000004444,
            terms: RelayTerms { max_total_gas_limit: 464454, execution_authority_id: 0, max_args_len: 8192, max_aztec_per_gas: 1000000007, max_priority_aztec_per_gas: 1000003, relay_tip: 12345678901234567, deadline: 1900003600, latency_tip: 7654321, latency_deadline: 1900001800 },
            payload: Option::some(RelayPayload { payload_type: 0x1, target: EthAddress::from_field(0x0000000000000000000000000000000000005678), selector: 0xb7535bc8, flags: 0xc, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x12, 0x34, 0x56, 0x78, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00], messages: [], handler_data: [] }),
            domain: 0x005e7c02974de30ad758c6f99b677f673291cf4e033e815cfd8a911c1260945f,
            a: 340283387768039244725509200392385823100048966,
            b: 3053185176580561189712223961154312923106226686754382614504267561257863,
            reservation: 12810132912140066,
            payload_hash: 0x00805596404fa3e7355d9ef2994d02583285a3542348af86f21066303df75d3f,
            request_id: 0x007eab7da784d1a76c23f7e11acf8bdba140f68645b5c6003d087f4c00a21b7c,
            leaf: 0x009dfceacd84f463934ff44878c619b64ca3b8d76773d69ab51b7ebf4cf7209c,
        }
    }

    #[test]
    unconstrained fn creates_proven_call_with_context() {
        // noir-fmt:ignore
        let payload = { let mut payload = RelayPayload::vanilla(EthAddress::from_field(0x0000000000000000000000000000000000005678), 0xb7535bc8, (0x0000000000000000000000000000000000000000000000000000001234567890 as Field).to_be_bytes::<32>().concat((1267650600228229401496703205376 as Field).to_be_bytes::<32>())); payload.flags |= REQUIRE_PROVEN_FLAG | EXPOSE_CONTEXT_FLAG; payload };
        check_built_request(payload, proven_call_with_context());
    }

    fn exit() -> RequestVector<64, 1, 0> {
        // noir-fmt:ignore
        RequestVector {
            deployment: RelayDeployment { l1_chain_id: 11155111, rollup_version: 4000000001, ledger: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000001111), vault: EthAddress::from_field(0x0000000000000000000000000000000000002222) },
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000003333),
            salt: 0x0000000000000000000000000000000000000000000000000000000000004444,
            terms: RelayTerms { max_total_gas_limit: 415762, execution_authority_id: 0, max_args_len: 8192, max_aztec_per_gas: 1000000007, max_priority_aztec_per_gas: 1000003, relay_tip: 12345678901234567, deadline: 1900003600, latency_tip: 7654321, latency_deadline: 1900001800 },
            payload: Option::some(RelayPayload { payload_type: 0x1, target: EthAddress::from_field(0x0000000000000000000000000000000000005678), selector: 0x72c6b158, flags: 0x1, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x12, 0x34, 0x56, 0x78, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40], messages: [MessageReference { hash: 0x009b0f403a7d6a0c3a365538aca8218bcc1dc5aec4ad5043ceceb0c93629ce2c, index: Option::none(), tx_hash: Option::none() }], handler_data: [] }),
            domain: 0x005e7c02974de30ad758c6f99b677f673291cf4e033e815cfd8a911c1260945f,
            a: 340283387768039244725509200392385823100000274,
            b: 3053185176580561189712223961154312923106226686754382614504267561257863,
            reservation: 12761440911799222,
            payload_hash: 0x004e318f09b8234a54b7955c1b51a85b56c0d7a866e8391f2598dd16fad13dd0,
            request_id: 0x00650d856998eddd3f438dabb02df75a417fe575d16b30c1cf636f12fedc3662,
            leaf: 0x00c9946f1ead5d03152a6e3ac27fc3bddad2f037d6215e54d7d82a59adb80924,
        }
    }

    #[test]
    unconstrained fn creates_exit() {
        // noir-fmt:ignore
        let payload = RelayPayload::exit(EthAddress::from_field(0x0000000000000000000000000000000000005678), 0x72c6b158, (0x0000000000000000000000000000000000000000000000000000001234567890 as Field).to_be_bytes::<32>(), [MessageReference::from_message(AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000004321), EthAddress::from_field(0x0000000000000000000000000000000000005678), 0x000000000000000000000000000000000000000000000000000000000000004d, 4000000001, 11155111)]);
        check_built_request(payload, exit());
    }

    fn exit_of_an_earlier_transaction() -> RequestVector<64, 2, 0> {
        // noir-fmt:ignore
        RequestVector {
            deployment: RelayDeployment { l1_chain_id: 11155111, rollup_version: 4000000001, ledger: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000001111), vault: EthAddress::from_field(0x0000000000000000000000000000000000002222) },
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000003333),
            salt: 0x0000000000000000000000000000000000000000000000000000000000004444,
            terms: RelayTerms { max_total_gas_limit: 434756, execution_authority_id: 0, max_args_len: 8192, max_aztec_per_gas: 1000000007, max_priority_aztec_per_gas: 1000003, relay_tip: 12345678901234567, deadline: 1900003600, latency_tip: 7654321, latency_deadline: 1900001800 },
            payload: Option::some(RelayPayload { payload_type: 0x1, target: EthAddress::from_field(0x0000000000000000000000000000000000005678), selector: 0x72c6b158, flags: 0x1, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x12, 0x34, 0x56, 0x78, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40], messages: [MessageReference { hash: 0x009b0f403a7d6a0c3a365538aca8218bcc1dc5aec4ad5043ceceb0c93629ce2c, index: Option::some(3), tx_hash: Option::some(0x0000000000000000000000000000000000000000000000000000000000abcdef) }, MessageReference { hash: 0x0076021e97a14b654286cc954ce8fccbd815571cbf9e466233f8e504beb081b4, index: Option::none(), tx_hash: Option::none() }], handler_data: [] }),
            domain: 0x005e7c02974de30ad758c6f99b677f673291cf4e033e815cfd8a911c1260945f,
            a: 340283387768039244725509200392385823100019268,
            b: 3053185176580561189712223961154312923106226686754382614504267561257863,
            reservation: 12780434911932180,
            payload_hash: 0x008a7e5b229f25b5cc608b797cfaaa8036951f46be8ea5f3441d999e0aafe11e,
            request_id: 0x00ea2ffeaf866b1ed9cf04f7bed403de7bb783b6d9b42e4260bdd2dcdadd2082,
            leaf: 0x00d2fb4ffe95c98a4ded172353e4ccb51352f44ccab3d410532ffef790817433,
        }
    }

    #[test]
    unconstrained fn creates_exit_of_an_earlier_transaction() {
        // noir-fmt:ignore
        let payload = RelayPayload::exit(EthAddress::from_field(0x0000000000000000000000000000000000005678), 0x72c6b158, (0x0000000000000000000000000000000000000000000000000000001234567890 as Field).to_be_bytes::<32>(), [MessageReference::from_message(AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000004321), EthAddress::from_field(0x0000000000000000000000000000000000005678), 0x000000000000000000000000000000000000000000000000000000000000004d, 4000000001, 11155111).in_tx(0x0000000000000000000000000000000000000000000000000000000000abcdef).at_index(3), MessageReference::from_message(AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000004321), EthAddress::from_field(0x0000000000000000000000000000000000005678), 0x000000000000000000000000000000000000000000000000000000000000004e, 4000000001, 11155111)]);
        check_built_request(payload, exit_of_an_earlier_transaction());
    }

    fn call_with_a_resolver() -> RequestVector<64, 0, 20> {
        // noir-fmt:ignore
        RequestVector {
            deployment: RelayDeployment { l1_chain_id: 11155111, rollup_version: 4000000001, ledger: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000001111), vault: EthAddress::from_field(0x0000000000000000000000000000000000002222) },
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000003333),
            salt: 0x0000000000000000000000000000000000000000000000000000000000004444,
            terms: RelayTerms { max_total_gas_limit: 780360, execution_authority_id: 0, max_args_len: 8192, max_aztec_per_gas: 1000000007, max_priority_aztec_per_gas: 1000003, relay_tip: 12345678901234567, deadline: 1900003600, latency_tip: 7654321, latency_deadline: 1900001800 },
            payload: Option::some(RelayPayload { payload_type: 0x20001, target: EthAddress::from_field(0x0000000000000000000000000000000000005678), selector: 0x47b0045b, flags: 0x2, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x12, 0x34, 0x56, 0x78, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40], messages: [], handler_data: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x9a, 0xbc] }),
            domain: 0x005e7c02974de30ad758c6f99b677f673291cf4e033e815cfd8a911c1260945f,
            a: 340283387768039244725509200392385823100364872,
            b: 3053185176580561189712223961154312923106226686754382614504267561257863,
            reservation: 13126038914351408,
            payload_hash: 0x003a92dbe3ab6a55016279b0b17cc0068a489ce99e9244457de759dda3cd29a2,
            request_id: 0x001d208e488dbc249c96ed1c8ee44b22928f72cc28f0357dcc3cd2efaff6d6f6,
            leaf: 0x00de98c3670e4b35766dc77c7a7ac396fbb045e8ac1bb4fe3c523b4674d4a35d,
        }
    }

    #[test]
    unconstrained fn creates_call_with_a_resolver() {
        // noir-fmt:ignore
        let payload = RelayPayload::with_resolver(EthAddress::from_field(0x0000000000000000000000000000000000005678), 0x47b0045b, (0x0000000000000000000000000000000000000000000000000000001234567890 as Field).to_be_bytes::<32>(), [], EthAddress::from_field(0x0000000000000000000000000000000000009abc));
        check_built_request(payload, call_with_a_resolver());
    }

    fn call_with_a_server() -> RequestVector<64, 0, 37> {
        // noir-fmt:ignore
        RequestVector {
            deployment: RelayDeployment { l1_chain_id: 11155111, rollup_version: 4000000001, ledger: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000001111), vault: EthAddress::from_field(0x0000000000000000000000000000000000002222) },
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000003333),
            salt: 0x0000000000000000000000000000000000000000000000000000000000004444,
            terms: RelayTerms { max_total_gas_limit: 780360, execution_authority_id: 0, max_args_len: 8192, max_aztec_per_gas: 1000000007, max_priority_aztec_per_gas: 1000003, relay_tip: 12345678901234567, deadline: 1900003600, latency_tip: 7654321, latency_deadline: 1900001800 },
            payload: Option::some(RelayPayload { payload_type: 0x30001, target: EthAddress::from_field(0x0000000000000000000000000000000000005678), selector: 0x47b0045b, flags: 0x2, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x12, 0x34, 0x56, 0x78, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40], messages: [], handler_data: [0x68, 0x74, 0x74, 0x70, 0x73, 0x3a, 0x2f, 0x2f, 0x61, 0x6e, 0x73, 0x77, 0x65, 0x72, 0x73, 0x2e, 0x65, 0x78, 0x61, 0x6d, 0x70, 0x6c, 0x65, 0x2f, 0x76, 0x31, 0x3f, 0x6b, 0x69, 0x6e, 0x64, 0x3d, 0x71, 0x75, 0x6f, 0x74, 0x65] }),
            domain: 0x005e7c02974de30ad758c6f99b677f673291cf4e033e815cfd8a911c1260945f,
            a: 340283387768039244725509200392385823100364872,
            b: 3053185176580561189712223961154312923106226686754382614504267561257863,
            reservation: 13126038914351408,
            payload_hash: 0x00cb8f61e1318464910c06c10e74557f18f613b00fc6f289bc5b1dd481ca9626,
            request_id: 0x00fe64df876f046e9b611fe9547815f22ec3b8c05964bb049b5fc6cb4dd10fa8,
            leaf: 0x0022c980a058b4d9d0546b58c09e42d82757c0dfee71ec1f1f2cbaa76cc3daee,
        }
    }

    #[test]
    unconstrained fn creates_call_with_a_server() {
        // noir-fmt:ignore
        let payload = RelayPayload::with_server(EthAddress::from_field(0x0000000000000000000000000000000000005678), 0x47b0045b, (0x0000000000000000000000000000000000000000000000000000001234567890 as Field).to_be_bytes::<32>(), [], "https://answers.example/v1?kind=quote".as_bytes());
        check_built_request(payload, call_with_a_server());
    }

    fn exit_with_a_server() -> RequestVector<64, 1, 37> {
        // noir-fmt:ignore
        RequestVector {
            deployment: RelayDeployment { l1_chain_id: 11155111, rollup_version: 4000000001, ledger: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000001111), vault: EthAddress::from_field(0x0000000000000000000000000000000000002222) },
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000003333),
            salt: 0x0000000000000000000000000000000000000000000000000000000000004444,
            terms: RelayTerms { max_total_gas_limit: 763976, execution_authority_id: 0, max_args_len: 8192, max_aztec_per_gas: 1000000007, max_priority_aztec_per_gas: 1000003, relay_tip: 12345678901234567, deadline: 1900003600, latency_tip: 7654321, latency_deadline: 1900001800 },
            payload: Option::some(RelayPayload { payload_type: 0x30001, target: EthAddress::from_field(0x0000000000000000000000000000000000005678), selector: 0x529d8288, flags: 0x3, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x12, 0x34, 0x56, 0x78, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40], messages: [MessageReference { hash: 0x009b0f403a7d6a0c3a365538aca8218bcc1dc5aec4ad5043ceceb0c93629ce2c, index: Option::none(), tx_hash: Option::none() }], handler_data: [0x68, 0x74, 0x74, 0x70, 0x73, 0x3a, 0x2f, 0x2f, 0x61, 0x6e, 0x73, 0x77, 0x65, 0x72, 0x73, 0x2e, 0x65, 0x78, 0x61, 0x6d, 0x70, 0x6c, 0x65, 0x2f, 0x76, 0x31, 0x3f, 0x6b, 0x69, 0x6e, 0x64, 0x3d, 0x71, 0x75, 0x6f, 0x74, 0x65] }),
            domain: 0x005e7c02974de30ad758c6f99b677f673291cf4e033e815cfd8a911c1260945f,
            a: 340283387768039244725509200392385823100348488,
            b: 3053185176580561189712223961154312923106226686754382614504267561257863,
            reservation: 13109654914236720,
            payload_hash: 0x0010d6b52e187ac9a7c40151c799d4c44bfd1a222c44c3e81932e39d7872d9d8,
            request_id: 0x0075d6e4cdeba7693e7d446cb3adf27a889e22d0a27006024935f6573e8ed470,
            leaf: 0x00e2a715d04d7531734b1a14eb45ec71dfdeee902484dfa84b8fec83405e42b2,
        }
    }

    #[test]
    unconstrained fn creates_exit_with_a_server() {
        // noir-fmt:ignore
        let payload = RelayPayload::with_server(EthAddress::from_field(0x0000000000000000000000000000000000005678), 0x529d8288, (0x0000000000000000000000000000000000000000000000000000001234567890 as Field).to_be_bytes::<32>(), [MessageReference::from_message(AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000004321), EthAddress::from_field(0x0000000000000000000000000000000000005678), 0x000000000000000000000000000000000000000000000000000000000000004d, 4000000001, 11155111)], "https://answers.example/v1?kind=quote".as_bytes());
        check_built_request(payload, exit_with_a_server());
    }

    fn finalize_withdrawal() -> RequestVector<160, 1, 0> {
        // noir-fmt:ignore
        RequestVector {
            deployment: RelayDeployment { l1_chain_id: 11155111, rollup_version: 4000000001, ledger: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000001111), vault: EthAddress::from_field(0x0000000000000000000000000000000000002222) },
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000003333),
            salt: 0x0000000000000000000000000000000000000000000000000000000000004444,
            terms: RelayTerms { max_total_gas_limit: 417392, execution_authority_id: 0, max_args_len: 8192, max_aztec_per_gas: 1000000007, max_priority_aztec_per_gas: 1000003, relay_tip: 12345678901234567, deadline: 1900003600, latency_tip: 7654321, latency_deadline: 1900001800 },
            payload: Option::some(RelayPayload { payload_type: 0x1, target: EthAddress::from_field(0x0000000000000000000000000000000000002222), selector: 0x809151b0, flags: 0x1, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x33, 0x33, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x63, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x45, 0x63, 0x91, 0x82, 0x44, 0xf4, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xbe, 0xef, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xa0], messages: [MessageReference { hash: 0x0038a566c639bfd423a3af289f13087c5c76828d4a990572c0c9e69232ea7e0d, index: Option::none(), tx_hash: Option::none() }], handler_data: [] }),
            domain: 0x005e7c02974de30ad758c6f99b677f673291cf4e033e815cfd8a911c1260945f,
            a: 340283387768039244725509200392385823100001904,
            b: 3053185176580561189712223961154312923106226686754382614504267561257863,
            reservation: 12763070911810632,
            payload_hash: 0x00a8d76cbd74caf6f17c6663b239b14624a5c1ff824b3051760d4b7e2d0dfb3f,
            request_id: 0x00444e9bc29de31e8f0262846b93766d9b345dc94b9d7e452ad2a2c61cf1d51e,
            leaf: 0x00b006e7556cb712b0d3eed74f76b734b738b3716e6a38bb784dace911127563,
        }
    }

    #[test]
    unconstrained fn creates_finalize_withdrawal() {
        // noir-fmt:ignore
        let payload = RelayWithdrawal { app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000003333), salt: 0x0000000000000000000000000000000000000000000000000000000000000063, amount: 5000000000000000001, recipient: EthAddress::from_field(0x000000000000000000000000000000000000beef) }.finalization_payload(RelayDeployment { l1_chain_id: 11155111, rollup_version: 4000000001, ledger: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000001111), vault: EthAddress::from_field(0x0000000000000000000000000000000000002222) });
        check_built_request(payload, finalize_withdrawal());
    }
}

/// Withdrawals with their commitments.
pub mod withdrawals {
    use crate::{request::RelayDeployment, test::{check_withdrawal, WithdrawalVector}, withdrawal::RelayWithdrawal};
    use aztec::protocol::{address::{AztecAddress, EthAddress}, traits::FromField};

    pub fn withdrawal() -> WithdrawalVector {
        // noir-fmt:ignore
        WithdrawalVector {
            deployment: RelayDeployment { l1_chain_id: 1, rollup_version: 6, ledger: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000002), vault: EthAddress::from_field(0x0000000000000000000000000000000000000003) },
            withdrawal: RelayWithdrawal { app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004), salt: 0x0000000000000000000000000000000000000000000000000000000000000005, amount: 6, recipient: EthAddress::from_field(0x0000000000000000000000000000000000000007) },
            domain: 0x0047280941610504b173abec851dd36c45ed60d2aed71651ef5cbb92b62568d1,
            withdrawal_id: 0x00f0c29441c1b72f923a58040f07fac51edd0f2e8e3613aa8bd743091e05bd8a,
            leaf: 0x0040c7475803c401a2c12118991d9b475b5458442f926ef59ff1ec9f0cb07e8b,
        }
    }

    #[test]
    unconstrained fn reproduces_withdrawal() {
        check_withdrawal(withdrawal());
    }

    pub fn largest_withdrawal() -> WithdrawalVector {
        // noir-fmt:ignore
        WithdrawalVector {
            deployment: RelayDeployment { l1_chain_id: 11155111, rollup_version: 4294967295, ledger: AztecAddress::from_field(0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000000), vault: EthAddress::from_field(0xffffffffffffffffffffffffffffffffffffffff) },
            withdrawal: RelayWithdrawal { app: AztecAddress::from_field(0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000000), salt: 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000000, amount: 340282366920938463463374607431768211455, recipient: EthAddress::from_field(0xfffffffffffffffffffffffffffffffffffffffe) },
            domain: 0x00f480818f6234fec34b5e3c31f0ed8390e85b2055bc0886fbd4d4f09a649c0d,
            withdrawal_id: 0x007ca0fa6ae76f1ed6727aafb5c87e3ac96f3a8123b04fc92e431383c98054cb,
            leaf: 0x00e5a7cbee45cb1c831263229c3b28242514b17d688b22a8f6640056289183c4,
        }
    }

    #[test]
    unconstrained fn reproduces_largest_withdrawal() {
        check_withdrawal(largest_withdrawal());
    }
}

/// Requests with the arguments of the public call that debits the app.
pub mod debit_calls {
    use crate::{payload::{MessageReference, RelayPayload}, terms::RelayTerms, test::{check_debit, DebitVector}};
    use aztec::protocol::{address::{AztecAddress, EthAddress}, traits::FromField};

    pub fn vanilla() -> DebitVector<32, 0, 0, 4> {
        // noir-fmt:ignore
        DebitVector {
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 300000, max_args_len: 4096, max_aztec_per_gas: 100000, max_priority_aztec_per_gas: 12000, execution_authority_id: 0, relay_tip: 200, deadline: 1900086400, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::some(RelayPayload { payload_type: 0x00000001, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x00, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x07], messages: [], handler_data: [] }),
            prefix: [0x0000000000000000000000000000000000000000000000000000000000000004, 0x00000000000000000000000000000000000000000000000000000006fc23adf4, 0x0000000000000000000000000000000000000000000000000000000000000005, 0x006196ba7d3f27dbcbe58be349dc9f9d36f82d3f5bb06a94ba442dea0f42e346, 0x00000000000000000000000000002ee000000000000186a000001000000493e0, 0x000000713fc1100000000000000000012c0071410480000000000000000000c8],
            payload_fields: [0x0000000001000000000000000000000000000000000000000811223344000000, 0x0020000000000000000000000000000000000000000000000000000000000000, 0x0000000007000000000000000000000000000000000000000000000000000000, 0x0000000000000000000000000000000000000000000000000000000000000000],
        }
    }

    #[test]
    unconstrained fn reproduces_vanilla() {
        check_debit(vanilla());
    }

    pub fn oxide() -> DebitVector<64, 1, 62, 8> {
        // noir-fmt:ignore
        DebitVector {
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 300000, max_args_len: 4096, max_aztec_per_gas: 100000, max_priority_aztec_per_gas: 12000, execution_authority_id: 0, relay_tip: 200, deadline: 1900086400, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::some(RelayPayload { payload_type: 0x00010001, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x03, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40], messages: [MessageReference { hash: 0x0000000000000000000000000000000000000000000000000000000000000009, index: Option::none(), tx_hash: Option::none() }], handler_data: [0x68, 0x74, 0x74, 0x70, 0x73, 0x3a, 0x2f, 0x2f, 0x66, 0x6c, 0x65, 0x65, 0x74, 0x2e, 0x65, 0x78, 0x61, 0x6d, 0x70, 0x6c, 0x65, 0x2e, 0x6f, 0x72, 0x67, 0x2f, 0x76, 0x31, 0x2f, 0x66, 0x69, 0x6e, 0x61, 0x6c, 0x69, 0x7a, 0x65, 0x3f, 0x69, 0x6e, 0x73, 0x74, 0x61, 0x6e, 0x63, 0x65, 0x3d, 0x61, 0x25, 0x32, 0x46, 0x62, 0x26, 0x6d, 0x6f, 0x64, 0x65, 0x3d, 0x66, 0x61, 0x73, 0x74] }),
            prefix: [0x0000000000000000000000000000000000000000000000000000000000000004, 0x00000000000000000000000000000000000000000000000000000006fc23adf4, 0x0000000000000000000000000000000000000000000000000000000000000005, 0x00f6e07b5f54f3d73d9190e191d4ad19b165dbc5042667acf7a10e9978b3c399, 0x00000000000000000000000000002ee000000000000186a000001000000493e0, 0x000000713fc1100000000000000000012c0071410480000000000000000000c8],
            payload_fields: [0x0000010001000000000000000000000000000000000000000811223344030100, 0x0040003e00000000000000000000000000000000000000000000000000000000, 0x0000000007000000000000000000000000000000000000000000000000000000, 0x00000000004068747470733a2f2f666c6565742e6578616d706c652e6f72672f, 0x0076312f66696e616c697a653f696e7374616e63653d6125324662266d6f6465, 0x003d666173740000000000000000000000000000000000000000000000000000, 0x0000000000000000000000000000000000000000000000000000000000000009, 0x0000000000000000000000000000000000000000000000000000000000000000],
        }
    }

    #[test]
    unconstrained fn reproduces_oxide() {
        check_debit(oxide());
    }

    pub fn l1_resolver() -> DebitVector<32, 0, 20, 4> {
        // noir-fmt:ignore
        DebitVector {
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 300000, max_args_len: 4096, max_aztec_per_gas: 100000, max_priority_aztec_per_gas: 12000, execution_authority_id: 0, relay_tip: 200, deadline: 1900086400, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::some(RelayPayload { payload_type: 0x00020001, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x02, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x20], messages: [], handler_data: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0a] }),
            prefix: [0x0000000000000000000000000000000000000000000000000000000000000004, 0x00000000000000000000000000000000000000000000000000000006fc23adf4, 0x0000000000000000000000000000000000000000000000000000000000000005, 0x003a585a9d5369d095933687af47a9698d7349788cd35bac1bd2dc745bede824, 0x00000000000000000000000000002ee000000000000186a000001000000493e0, 0x000000713fc1100000000000000000012c0071410480000000000000000000c8],
            payload_fields: [0x0000020001000000000000000000000000000000000000000811223344020000, 0x0020001400000000000000000000000000000000000000000000000000000000, 0x0000000020000000000000000000000000000000000000000a00000000000000, 0x0000000000000000000000000000000000000000000000000000000000000000],
        }
    }

    #[test]
    unconstrained fn reproduces_l1_resolver() {
        check_debit(l1_resolver());
    }

    pub fn plain_http() -> DebitVector<32, 0, 21, 4> {
        // noir-fmt:ignore
        DebitVector {
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 300000, max_args_len: 4096, max_aztec_per_gas: 100000, max_priority_aztec_per_gas: 12000, execution_authority_id: 0, relay_tip: 200, deadline: 1900086400, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::some(RelayPayload { payload_type: 0x00030001, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x02, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x20], messages: [], handler_data: [0x68, 0x74, 0x74, 0x70, 0x73, 0x3a, 0x2f, 0x2f, 0x65, 0x78, 0x61, 0x6d, 0x70, 0x6c, 0x65, 0x2e, 0x6f, 0x72, 0x67, 0x2f, 0x71] }),
            prefix: [0x0000000000000000000000000000000000000000000000000000000000000004, 0x00000000000000000000000000000000000000000000000000000006fc23adf4, 0x0000000000000000000000000000000000000000000000000000000000000005, 0x00f836e2b2cf3d1325da93089355c0391104642691114bfdd11acabe125d774a, 0x00000000000000000000000000002ee000000000000186a000001000000493e0, 0x000000713fc1100000000000000000012c0071410480000000000000000000c8],
            payload_fields: [0x0000030001000000000000000000000000000000000000000811223344020000, 0x0020001500000000000000000000000000000000000000000000000000000000, 0x000000002068747470733a2f2f6578616d706c652e6f72672f71000000000000, 0x0000000000000000000000000000000000000000000000000000000000000000],
        }
    }

    #[test]
    unconstrained fn reproduces_plain_http() {
        check_debit(plain_http());
    }

    pub fn proof_only() -> DebitVector<0, 0, 0, 0> {
        // noir-fmt:ignore
        DebitVector {
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 0, max_args_len: 0, max_aztec_per_gas: 0, max_priority_aztec_per_gas: 0, execution_authority_id: 0, relay_tip: 0, deadline: 0, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::none(),
            prefix: [0x0000000000000000000000000000000000000000000000000000000000000004, 0x000000000000000000000000000000000000000000000000000000000000012c, 0x0000000000000000000000000000000000000000000000000000000000000005, 0x0000000000000000000000000000000000000000000000000000000000000000, 0x0000000000000000000000000000000000000000000000000000000000000000, 0x000000713fc1100000000000000000012c000000000000000000000000000000],
            payload_fields: [],
        }
    }

    #[test]
    unconstrained fn reproduces_proof_only() {
        check_debit(proof_only());
    }

    pub fn empty_args() -> DebitVector<0, 0, 0, 4> {
        // noir-fmt:ignore
        DebitVector {
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 300000, max_args_len: 4096, max_aztec_per_gas: 100000, max_priority_aztec_per_gas: 12000, execution_authority_id: 0, relay_tip: 200, deadline: 1900086400, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::some(RelayPayload { payload_type: 0x00000001, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x00, fixed_args: [], messages: [], handler_data: [] }),
            prefix: [0x0000000000000000000000000000000000000000000000000000000000000004, 0x00000000000000000000000000000000000000000000000000000006fc23adf4, 0x0000000000000000000000000000000000000000000000000000000000000005, 0x00e256e231bcbdb4c448fd3a7d5c0ab9979b7fe31f619c34292a0aa0831c1755, 0x00000000000000000000000000002ee000000000000186a000001000000493e0, 0x000000713fc1100000000000000000012c0071410480000000000000000000c8],
            payload_fields: [0x0000000001000000000000000000000000000000000000000811223344000000, 0x0000000000000000000000000000000000000000000000000000000000000000, 0x0000000000000000000000000000000000000000000000000000000000000000, 0x0000000000000000000000000000000000000000000000000000000000000000],
        }
    }

    #[test]
    unconstrained fn reproduces_empty_args() {
        check_debit(empty_args());
    }

    pub fn trailing_zeros() -> DebitVector<32, 0, 0, 4> {
        // noir-fmt:ignore
        DebitVector {
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 300000, max_args_len: 4096, max_aztec_per_gas: 100000, max_priority_aztec_per_gas: 12000, execution_authority_id: 0, relay_tip: 200, deadline: 1900086400, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::some(RelayPayload { payload_type: 0x00000001, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x00, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00], messages: [], handler_data: [] }),
            prefix: [0x0000000000000000000000000000000000000000000000000000000000000004, 0x00000000000000000000000000000000000000000000000000000006fc23adf4, 0x0000000000000000000000000000000000000000000000000000000000000005, 0x003ac6a6ad80df21e061b51eab9a8ef7002c27e3dd34805a01da3eaa9a4b3528, 0x00000000000000000000000000002ee000000000000186a000001000000493e0, 0x000000713fc1100000000000000000012c0071410480000000000000000000c8],
            payload_fields: [0x0000000001000000000000000000000000000000000000000811223344000000, 0x0020000000000000000000000000000000000000000000000000000000000000, 0x0000000000000000000000000000000000000000000000000000000000000000, 0x0000000000000000000000000000000000000000000000000000000000000000],
        }
    }

    #[test]
    unconstrained fn reproduces_trailing_zeros() {
        check_debit(trailing_zeros());
    }

    pub fn local_reference() -> DebitVector<32, 1, 0, 4> {
        // noir-fmt:ignore
        DebitVector {
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 300000, max_args_len: 4096, max_aztec_per_gas: 100000, max_priority_aztec_per_gas: 12000, execution_authority_id: 0, relay_tip: 200, deadline: 1900086400, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::some(RelayPayload { payload_type: 0x00000001, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x01, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x20], messages: [MessageReference { hash: 0x0000000000000000000000000000000000000000000000000000000000000009, index: Option::none(), tx_hash: Option::none() }], handler_data: [] }),
            prefix: [0x0000000000000000000000000000000000000000000000000000000000000004, 0x00000000000000000000000000000000000000000000000000000006fc23adf4, 0x0000000000000000000000000000000000000000000000000000000000000005, 0x002cca9a70c10fd6fd90be892516a2f7f8c9f38c1f9ed47a33e2f24cfe04a180, 0x00000000000000000000000000002ee000000000000186a000001000000493e0, 0x000000713fc1100000000000000000012c0071410480000000000000000000c8],
            payload_fields: [0x0000000001000000000000000000000000000000000000000811223344010100, 0x0020000000000000000000000000000000000000000000000000000000000000, 0x0000000020000000000000000000000000000000000000000000000000000000, 0x0000000000000000000000000000000000000000000000000000000000000009],
        }
    }

    #[test]
    unconstrained fn reproduces_local_reference() {
        check_debit(local_reference());
    }

    pub fn indexed_reference() -> DebitVector<32, 1, 0, 4> {
        // noir-fmt:ignore
        DebitVector {
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 300000, max_args_len: 4096, max_aztec_per_gas: 100000, max_priority_aztec_per_gas: 12000, execution_authority_id: 0, relay_tip: 200, deadline: 1900086400, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::some(RelayPayload { payload_type: 0x00000001, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x01, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x20], messages: [MessageReference { hash: 0x0000000000000000000000000000000000000000000000000000000000000009, index: Option::some(7), tx_hash: Option::none() }], handler_data: [] }),
            prefix: [0x0000000000000000000000000000000000000000000000000000000000000004, 0x00000000000000000000000000000000000000000000000000000006fc23adf4, 0x0000000000000000000000000000000000000000000000000000000000000005, 0x002cca9a70c10fd6fd90be892516a2f7f8c9f38c1f9ed47a33e2f24cfe04a180, 0x00000000000000000000000000002ee000000000000186a000001000000493e0, 0x000000713fc1100000000000000000012c0071410480000000000000000000c8],
            payload_fields: [0x0000000001000000000000000000000000000000000000000811223344010100, 0x0020000000000000000000000000000000000000000000000000000000000000, 0x0000000020000000000000000000000000000000000000000000000000000000, 0x0800000000000000000000000000000000000000000000000000000000000009],
        }
    }

    #[test]
    unconstrained fn reproduces_indexed_reference() {
        check_debit(indexed_reference());
    }

    pub fn explicit_reference() -> DebitVector<32, 1, 0, 8> {
        // noir-fmt:ignore
        DebitVector {
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 300000, max_args_len: 4096, max_aztec_per_gas: 100000, max_priority_aztec_per_gas: 12000, execution_authority_id: 0, relay_tip: 200, deadline: 1900086400, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::some(RelayPayload { payload_type: 0x00000001, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x01, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x20], messages: [MessageReference { hash: 0x0000000000000000000000000000000000000000000000000000000000000009, index: Option::none(), tx_hash: Option::some(0x00000000000000000000000000000000000000000000000000000000000003e8) }], handler_data: [] }),
            prefix: [0x0000000000000000000000000000000000000000000000000000000000000004, 0x00000000000000000000000000000000000000000000000000000006fc23adf4, 0x0000000000000000000000000000000000000000000000000000000000000005, 0x002cca9a70c10fd6fd90be892516a2f7f8c9f38c1f9ed47a33e2f24cfe04a180, 0x00000000000000000000000000002ee000000000000186a000001000000493e0, 0x000000713fc1100000000000000000012c0071410480000000000000000000c8],
            payload_fields: [0x0000000001000000000000000000000000000000000000000811223344010100, 0x0020000000000000000000000000000000000000000000000000000000000000, 0x0000000020000000000000000000000000000000000000000000000000000000, 0x1000000000000000000000000000000000000000000000000000000000000009, 0x00000000000000000000000000000000000000000000000000000000000003e8, 0x0000000000000000000000000000000000000000000000000000000000000000, 0x0000000000000000000000000000000000000000000000000000000000000000, 0x0000000000000000000000000000000000000000000000000000000000000000],
        }
    }

    #[test]
    unconstrained fn reproduces_explicit_reference() {
        check_debit(explicit_reference());
    }

    pub fn explicit_indexed_reference() -> DebitVector<32, 1, 0, 8> {
        // noir-fmt:ignore
        DebitVector {
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 300000, max_args_len: 4096, max_aztec_per_gas: 100000, max_priority_aztec_per_gas: 12000, execution_authority_id: 0, relay_tip: 200, deadline: 1900086400, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::some(RelayPayload { payload_type: 0x00000001, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x01, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x20], messages: [MessageReference { hash: 0x0000000000000000000000000000000000000000000000000000000000000009, index: Option::some(0), tx_hash: Option::some(0x00000000000000000000000000000000000000000000000000000000000003e8) }], handler_data: [] }),
            prefix: [0x0000000000000000000000000000000000000000000000000000000000000004, 0x00000000000000000000000000000000000000000000000000000006fc23adf4, 0x0000000000000000000000000000000000000000000000000000000000000005, 0x002cca9a70c10fd6fd90be892516a2f7f8c9f38c1f9ed47a33e2f24cfe04a180, 0x00000000000000000000000000002ee000000000000186a000001000000493e0, 0x000000713fc1100000000000000000012c0071410480000000000000000000c8],
            payload_fields: [0x0000000001000000000000000000000000000000000000000811223344010100, 0x0020000000000000000000000000000000000000000000000000000000000000, 0x0000000020000000000000000000000000000000000000000000000000000000, 0x1100000000000000000000000000000000000000000000000000000000000009, 0x00000000000000000000000000000000000000000000000000000000000003e8, 0x0000000000000000000000000000000000000000000000000000000000000000, 0x0000000000000000000000000000000000000000000000000000000000000000, 0x0000000000000000000000000000000000000000000000000000000000000000],
        }
    }

    #[test]
    unconstrained fn reproduces_explicit_indexed_reference() {
        check_debit(explicit_indexed_reference());
    }

    pub fn eight_references() -> DebitVector<32, 8, 0, 32> {
        // noir-fmt:ignore
        DebitVector {
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            salt: 0x0000000000000000000000000000000000000000000000000000000000000005,
            terms: RelayTerms { max_total_gas_limit: 300000, max_args_len: 4096, max_aztec_per_gas: 100000, max_priority_aztec_per_gas: 12000, execution_authority_id: 0, relay_tip: 200, deadline: 1900086400, latency_tip: 300, latency_deadline: 1900003600 },
            payload: Option::some(RelayPayload { payload_type: 0x00000001, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x01, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x20], messages: [MessageReference { hash: 0x0000000000000000000000000000000000000000000000000000000000000009, index: Option::some(0), tx_hash: Option::some(0x00000000000000000000000000000000000000000000000000000000000003e8) }, MessageReference { hash: 0x000000000000000000000000000000000000000000000000000000000000000a, index: Option::some(1), tx_hash: Option::some(0x00000000000000000000000000000000000000000000000000000000000003e8) }, MessageReference { hash: 0x000000000000000000000000000000000000000000000000000000000000000b, index: Option::some(2), tx_hash: Option::some(0x00000000000000000000000000000000000000000000000000000000000003e8) }, MessageReference { hash: 0x000000000000000000000000000000000000000000000000000000000000000c, index: Option::some(3), tx_hash: Option::some(0x00000000000000000000000000000000000000000000000000000000000003e8) }, MessageReference { hash: 0x000000000000000000000000000000000000000000000000000000000000000d, index: Option::some(4), tx_hash: Option::some(0x00000000000000000000000000000000000000000000000000000000000003e8) }, MessageReference { hash: 0x000000000000000000000000000000000000000000000000000000000000000e, index: Option::some(5), tx_hash: Option::some(0x00000000000000000000000000000000000000000000000000000000000003e8) }, MessageReference { hash: 0x000000000000000000000000000000000000000000000000000000000000000f, index: Option::some(6), tx_hash: Option::some(0x00000000000000000000000000000000000000000000000000000000000003e8) }, MessageReference { hash: 0x0000000000000000000000000000000000000000000000000000000000000010, index: Option::some(7), tx_hash: Option::some(0x00000000000000000000000000000000000000000000000000000000000003e8) }], handler_data: [] }),
            prefix: [0x0000000000000000000000000000000000000000000000000000000000000004, 0x00000000000000000000000000000000000000000000000000000006fc23adf4, 0x0000000000000000000000000000000000000000000000000000000000000005, 0x00f05453507ce4fa4e1844d306f220a4fa4ba345ac0e62de9e9eda1c5038c92e, 0x00000000000000000000000000002ee000000000000186a000001000000493e0, 0x000000713fc1100000000000000000012c0071410480000000000000000000c8],
            payload_fields: [0x0000000001000000000000000000000000000000000000000811223344010800, 0x0020000000000000000000000000000000000000000000000000000000000000, 0x0000000020000000000000000000000000000000000000000000000000000000, 0x1100000000000000000000000000000000000000000000000000000000000009, 0x00000000000000000000000000000000000000000000000000000000000003e8, 0x120000000000000000000000000000000000000000000000000000000000000a, 0x00000000000000000000000000000000000000000000000000000000000003e8, 0x130000000000000000000000000000000000000000000000000000000000000b, 0x00000000000000000000000000000000000000000000000000000000000003e8, 0x140000000000000000000000000000000000000000000000000000000000000c, 0x00000000000000000000000000000000000000000000000000000000000003e8, 0x150000000000000000000000000000000000000000000000000000000000000d, 0x00000000000000000000000000000000000000000000000000000000000003e8, 0x160000000000000000000000000000000000000000000000000000000000000e, 0x00000000000000000000000000000000000000000000000000000000000003e8, 0x170000000000000000000000000000000000000000000000000000000000000f, 0x00000000000000000000000000000000000000000000000000000000000003e8, 0x1800000000000000000000000000000000000000000000000000000000000010, 0x00000000000000000000000000000000000000000000000000000000000003e8, 0x0000000000000000000000000000000000000000000000000000000000000000, 0x0000000000000000000000000000000000000000000000000000000000000000, 0x0000000000000000000000000000000000000000000000000000000000000000, 0x0000000000000000000000000000000000000000000000000000000000000000, 0x0000000000000000000000000000000000000000000000000000000000000000, 0x0000000000000000000000000000000000000000000000000000000000000000, 0x0000000000000000000000000000000000000000000000000000000000000000, 0x0000000000000000000000000000000000000000000000000000000000000000, 0x0000000000000000000000000000000000000000000000000000000000000000, 0x0000000000000000000000000000000000000000000000000000000000000000, 0x0000000000000000000000000000000000000000000000000000000000000000, 0x0000000000000000000000000000000000000000000000000000000000000000, 0x0000000000000000000000000000000000000000000000000000000000000000],
        }
    }

    #[test]
    unconstrained fn reproduces_eight_references() {
        check_debit(eight_references());
    }
}

/// Messages that credit an app. The library does not use them: they are for the tests of the ledger.
pub mod credits {
    use crate::test::CreditVector;
    use aztec::protocol::{address::AztecAddress, traits::FromField};

    pub global SECRET: Field = 0x0000000000000000000000000000000000000000000000000000000000000000;
    pub global SECRET_HASH: Field = 0x1f8eff65d91ed781c2e7a28a2ff99b7f7506b7293121b5ffcf3cd339c84d2250;

    pub fn credit() -> CreditVector {
        // noir-fmt:ignore
        CreditVector {
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            amount: 6,
            content: 0x0058625f54bc9971cc72490295fd4680f8925bef75c6528ebf6fe9d670cb3c76,
        }
    }

    pub fn max_credit() -> CreditVector {
        // noir-fmt:ignore
        CreditVector {
            app: AztecAddress::from_field(0x0000000000000000000000000000000000000000000000000000000000000004),
            amount: 340282366920938463463374607431768211455,
            content: 0x00ce950a63ba76fc7db1d8916caf61f0642e767fbe6fbd81809055e4ca63a542,
        }
    }

    pub fn all() -> [CreditVector; 2] {
        [credit(), max_credit()]
    }
}

/// Payloads at the limits of each bucket.
mod bucket_boundaries {
    use crate::test::check_boundary;

    #[test]
    unconstrained fn reproduces_args_90_messages_0_txs_0() {
        check_boundary::<90, 0, 4>(
            0,
            4,
            0x00ca064a898dd076fd619779dcb4d42fda78fa97edd18cb03c039ac8b860757a,
        );
    }

    #[test]
    unconstrained fn reproduces_args_91_messages_0_txs_0() {
        check_boundary::<91, 0, 8>(
            0,
            5,
            0x0000daeefb5131149546070524f0346d7c371798e88be649e194faeb8dd7494d,
        );
    }

    #[test]
    unconstrained fn reproduces_args_214_messages_0_txs_0() {
        check_boundary::<214, 0, 8>(
            0,
            8,
            0x00aa7fc96c2f0b51051800683ce7dcfd3975ca9c2f77f60b616a04214107f212,
        );
    }

    #[test]
    unconstrained fn reproduces_args_215_messages_0_txs_0() {
        check_boundary::<215, 0, 16>(
            0,
            9,
            0x0063992c1dbcc44533f610774586e91ede18b297479fe6a7b4e07af34ef1a2f8,
        );
    }

    #[test]
    unconstrained fn reproduces_args_462_messages_0_txs_0() {
        check_boundary::<462, 0, 16>(
            0,
            16,
            0x00d8841a5faa5cb2c3ca00d4e278f4e93d30b5e7f1d767ce05563be11ab556ef,
        );
    }

    #[test]
    unconstrained fn reproduces_args_463_messages_0_txs_0() {
        check_boundary::<463, 0, 32>(
            0,
            17,
            0x0029d2370c584af388f7de63f72a798d80d70540048d856121afeb0971697efd,
        );
    }

    #[test]
    unconstrained fn reproduces_args_958_messages_0_txs_0() {
        check_boundary::<958, 0, 32>(
            0,
            32,
            0x0026da4e66ddb35d87a1007f88cdf8aa89830d671c41d5b213366ad447b0eb4d,
        );
    }

    #[test]
    unconstrained fn reproduces_args_959_messages_0_txs_0() {
        check_boundary::<959, 0, 64>(
            0,
            33,
            0x00c772c773e7d4bf7a160623bc6cd6522e2c1e2524ae30c2a1fc3d5ade9e359d,
        );
    }

    #[test]
    unconstrained fn reproduces_args_1950_messages_0_txs_0() {
        check_boundary::<1950, 0, 64>(
            0,
            64,
            0x00636a58a7df7a23c531fdb271086a3adaae121a0a426b9eb224218eca2fd656,
        );
    }

    #[test]
    unconstrained fn reproduces_args_1951_messages_0_txs_0() {
        check_boundary::<1951, 0, 128>(
            0,
            65,
            0x002af1cb009a315a002f76db1717efca322a7e0359ff61cc248650284749edb5,
        );
    }

    #[test]
    unconstrained fn reproduces_args_3934_messages_0_txs_0() {
        check_boundary::<3934, 0, 128>(
            0,
            128,
            0x00a09ee968240a6eb821a8a926521cceef686bb10e8a2bae0ae4fa6981affe2f,
        );
    }

    #[test]
    unconstrained fn reproduces_args_3935_messages_0_txs_0() {
        check_boundary::<3935, 0, 256>(
            0,
            129,
            0x00d591f8d4ccddf4156b99276563e602c5fe6d9e6f20a15c397a54864299a524,
        );
    }

    #[test]
    unconstrained fn reproduces_args_7902_messages_0_txs_0() {
        check_boundary::<7902, 0, 256>(
            0,
            256,
            0x00c35d6f7539f95cbcb2d212ca1fee97a16662eabcad73a7baba890210c6aa69,
        );
    }

    #[test]
    unconstrained fn reproduces_args_7903_messages_0_txs_0() {
        check_boundary::<7903, 0, 512>(
            0,
            257,
            0x008d655db5e95d4a93baa5dd187e7313d5e3dfed0c50d84325a52169f8722287,
        );
    }

    #[test]
    unconstrained fn reproduces_args_15838_messages_0_txs_0() {
        check_boundary::<15838, 0, 512>(
            0,
            512,
            0x002f32538cbb11d99c20299c495393e28145022b60c7190fe0f8c54f336666d0,
        );
    }

    #[test]
    unconstrained fn reproduces_args_15839_messages_0_txs_0() {
        check_boundary::<15839, 0, 1024>(
            0,
            513,
            0x00104149a63c8ff37857a167f68bb0a449620a29684de2132cec4c53742142e7,
        );
    }

    #[test]
    unconstrained fn reproduces_args_31710_messages_0_txs_0() {
        check_boundary::<31710, 0, 1024>(
            0,
            1024,
            0x00ad7eef2bda22314522d7c8b0ffedf2c74b2ae2679ccf66e65432822ee0da93,
        );
    }

    #[test]
    unconstrained fn reproduces_args_31711_messages_0_txs_0() {
        check_boundary::<31711, 0, 2048>(
            0,
            1025,
            0x0002f467facde1de5b09e3c5167f363fb402f0e02610c5c8421e0c75790c3f10,
        );
    }

    #[test]
    unconstrained fn reproduces_args_63454_messages_0_txs_0() {
        check_boundary::<63454, 0, 2048>(
            0,
            2048,
            0x00a8657b070d7f981c96b4189255d4b5773067a3a873335da35fb1692acf2e11,
        );
    }

    #[test]
    unconstrained fn reproduces_args_62958_messages_8_txs_8() {
        check_boundary::<62958, 8, 2048>(
            8,
            2048,
            0x004b6e446882b035f728622ff4bb79b45f3b7e9b8eb778a7f1d78e0f14e051a3,
        );
    }
}

/// Terms and payloads that the library rejects.
mod invalid_cases {
    use crate::{payload::{MessageReference, RelayPayload}, terms::RelayTerms};
    use aztec::protocol::{address::EthAddress, traits::FromField};

    #[test(should_fail_with = "Unused bits are set in the relay terms")]
    fn rejects_word_a_unused_bit() {
        // noir-fmt:ignore
        let _ = RelayTerms::unpack(0x00000000000100000000000000002ee000000000000186a000001000000493e0, 0x000000713fc1100000000000000000012c0071410480000000000000000000c8);
    }

    #[test(should_fail_with = "Unused bits are set in the relay terms")]
    fn rejects_word_b_unused_bit() {
        // noir-fmt:ignore
        let _ = RelayTerms::unpack(0x00000000000000000000000000002ee000000000000186a000001000000493e0, 0x000100713fc1100000000000000000012c0071410480000000000000000000c8);
    }

    #[test(should_fail_with = "Payload type cannot be zero")]
    fn rejects_dispatch_type_zero() {
        // noir-fmt:ignore
        let _ = RelayPayload { payload_type: 0x00000000, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x00, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x07], messages: [], handler_data: [] }.encode::<16>();
    }

    #[test(should_fail_with = "Too many messages")]
    fn rejects_nine_messages_at_dispatch() {
        // noir-fmt:ignore
        let _ = RelayPayload { payload_type: 0x00000001, target: EthAddress::from_field(0x0000000000000000000000000000000000000008), selector: 0x11223344, flags: 0x01, fixed_args: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x20], messages: [MessageReference { hash: 0x0000000000000000000000000000000000000000000000000000000000000001, index: Option::none(), tx_hash: Option::none() }, MessageReference { hash: 0x0000000000000000000000000000000000000000000000000000000000000002, index: Option::none(), tx_hash: Option::none() }, MessageReference { hash: 0x0000000000000000000000000000000000000000000000000000000000000003, index: Option::none(), tx_hash: Option::none() }, MessageReference { hash: 0x0000000000000000000000000000000000000000000000000000000000000004, index: Option::none(), tx_hash: Option::none() }, MessageReference { hash: 0x0000000000000000000000000000000000000000000000000000000000000005, index: Option::none(), tx_hash: Option::none() }, MessageReference { hash: 0x0000000000000000000000000000000000000000000000000000000000000006, index: Option::none(), tx_hash: Option::none() }, MessageReference { hash: 0x0000000000000000000000000000000000000000000000000000000000000007, index: Option::none(), tx_hash: Option::none() }, MessageReference { hash: 0x0000000000000000000000000000000000000000000000000000000000000008, index: Option::none(), tx_hash: Option::none() }, MessageReference { hash: 0x0000000000000000000000000000000000000000000000000000000000000009, index: Option::none(), tx_hash: Option::none() }], handler_data: [] }.encode::<16>();
    }
}

/// Overhead of the executor for the parameters of a request.
mod gas {
    use crate::{gas::{coefficients, max_overhead_gas}, test::check_quote};

    #[test]
    unconstrained fn has_the_shared_coefficients() {
        assert_eq(coefficients::UNMEASURED_GAS, 115200);
        assert_eq(coefficients::METERED_BASE_GAS, 49000);
        assert_eq(coefficients::EXPOSE_CONTEXT_GAS, 1800);
        assert_eq(coefficients::PER_MESSAGE_GAS, 3700);
        assert_eq(coefficients::PER_CALLDATA_WORD_GAS, 16);
        assert_eq(coefficients::PER_TARGET_ARGS_WORD_GAS, 8);
        assert_eq(coefficients::REQUEST_PROOF_GAS, 51000);
        assert_eq(coefficients::BASE_MEMORY_WORDS, 96);
    }

    #[test]
    unconstrained fn quotes_flags_0() {
        let params = (4096, 160, 0x00, 0);
        check_quote(params, (160, 740), 197869);
    }

    #[test]
    unconstrained fn quotes_flags_1() {
        let params = (4096, 160, 0x01, 1);
        check_quote(params, (1280, 1668), 217392);
    }

    #[test]
    unconstrained fn quotes_flags_2() {
        let params = (4096, 160, 0x02, 0);
        check_quote(params, (4096, 4644), 318216);
    }

    #[test]
    unconstrained fn quotes_flags_3() {
        let params = (4096, 160, 0x03, 1);
        check_quote(params, (4096, 4388), 301832);
    }

    #[test]
    unconstrained fn quotes_flags_4() {
        let params = (4096, 160, 0x04, 0);
        check_quote(params, (160, 740), 199669);
    }

    #[test]
    unconstrained fn quotes_flags_5() {
        let params = (4096, 160, 0x05, 1);
        check_quote(params, (1280, 1668), 219192);
    }

    #[test]
    unconstrained fn quotes_flags_6() {
        let params = (4096, 160, 0x06, 0);
        check_quote(params, (4096, 4644), 318216);
    }

    #[test]
    unconstrained fn quotes_flags_7() {
        let params = (4096, 160, 0x07, 1);
        check_quote(params, (4096, 4388), 301832);
    }

    #[test]
    unconstrained fn quotes_flags_8() {
        let params = (4096, 160, 0x08, 0);
        check_quote(params, (160, 1668), 264284);
    }

    #[test]
    unconstrained fn quotes_flags_9() {
        let params = (4096, 160, 0x09, 1);
        check_quote(params, (1280, 2596), 283814);
    }

    #[test]
    unconstrained fn quotes_flags_a() {
        let params = (4096, 160, 0x0a, 0);
        check_quote(params, (4096, 5572), 377608);
    }

    #[test]
    unconstrained fn quotes_flags_b() {
        let params = (4096, 160, 0x0b, 1);
        check_quote(params, (4096, 5316), 361224);
    }

    #[test]
    unconstrained fn quotes_flags_c() {
        let params = (4096, 160, 0x0c, 0);
        check_quote(params, (160, 1668), 266084);
    }

    #[test]
    unconstrained fn quotes_flags_d() {
        let params = (4096, 160, 0x0d, 1);
        check_quote(params, (1280, 2596), 285614);
    }

    #[test]
    unconstrained fn quotes_flags_e() {
        let params = (4096, 160, 0x0e, 0);
        check_quote(params, (4096, 5572), 377608);
    }

    #[test]
    unconstrained fn quotes_flags_f() {
        let params = (4096, 160, 0x0f, 1);
        check_quote(params, (4096, 5316), 361224);
    }

    #[test]
    unconstrained fn quotes_eight_messages_flags_1() {
        let params = (16384, 160, 0x01, 8);
        check_quote(params, (8896, 8036), 535304);
    }

    #[test]
    unconstrained fn quotes_eight_messages_flags_3() {
        let params = (16384, 160, 0x03, 8);
        check_quote(params, (16384, 15428), 1008392);
    }

    #[test]
    unconstrained fn quotes_eight_messages_flags_9() {
        let params = (16384, 160, 0x09, 8);
        check_quote(params, (8896, 8964), 594696);
    }

    #[test]
    unconstrained fn quotes_eight_messages_flags_f() {
        let params = (16384, 160, 0x0f, 8);
        check_quote(params, (16384, 16356), 1067784);
    }

    #[test]
    unconstrained fn quotes_two_messages() {
        let params = (4096, 160, 0x01, 2);
        check_quote(params, (2368, 2564), 236388);
    }

    #[test]
    unconstrained fn quotes_three_messages() {
        let params = (4096, 160, 0x01, 3);
        check_quote(params, (3456, 3492), 255930);
    }

    #[test]
    unconstrained fn quotes_no_arguments() {
        let params = (0, 0, 0x00, 0);
        check_quote(params, (0, 580), 195154);
    }

    #[test]
    unconstrained fn quotes_resolved_empty_only() {
        let params = (32, 0, 0x02, 0);
        check_quote(params, (32, 580), 195166);
    }

    #[test]
    unconstrained fn quotes_fixed_not_padded() {
        let params = (4096, 161, 0x02, 0);
        check_quote(params, (4065, 4644), 318216);
    }

    #[test]
    unconstrained fn quotes_shortest_path_only() {
        let params = (544, 160, 0x01, 1);
        check_quote(params, (544, 932), 204896);
    }

    #[test]
    unconstrained fn quotes_one_byte_below_a_sibling() {
        let params = (575, 160, 0x01, 1);
        check_quote(params, (544, 932), 204896);
    }

    #[test]
    unconstrained fn quotes_one_more_sibling() {
        let params = (576, 160, 0x01, 1);
        check_quote(params, (576, 964), 205440);
    }

    #[test]
    unconstrained fn quotes_longest_path_exact() {
        let params = (1280, 160, 0x01, 1);
        check_quote(params, (1280, 1668), 217392);
    }

    #[test]
    unconstrained fn quotes_one_byte_below_the_longest_path() {
        let params = (1279, 160, 0x01, 1);
        check_quote(params, (1248, 1636), 216849);
    }

    #[test]
    unconstrained fn quotes_eight_shortest_paths_only() {
        let params = (2848, 0, 0x01, 8);
        check_quote(params, (2848, 1988), 249192);
    }

    #[test]
    unconstrained fn quotes_tuple_minimum() {
        let params = (640, 160, 0x03, 1);
        check_quote(params, (640, 932), 204931);
    }

    #[test]
    unconstrained fn quotes_largest_static() {
        let params = (65536, 65536, 0x00, 0);
        check_quote(params, (65536, 66116), 4252424);
    }

    #[test]
    unconstrained fn quotes_largest_resolved() {
        let params = (65536, 0, 0x02, 0);
        check_quote(params, (65536, 66084), 4250376);
    }

    #[test]
    unconstrained fn quotes_largest_tuple() {
        let params = (65536, 0, 0x0f, 8);
        check_quote(params, (65536, 65508), 4213512);
    }

    #[test(should_fail_with = "Too many messages")]
    unconstrained fn rejects_nine_messages() {
        let _ = max_overhead_gas(65536, 0, 0x01, 9);
    }

    #[test(should_fail_with = "Too many messages")]
    unconstrained fn rejects_most_messages_in_a_descriptor() {
        let _ = max_overhead_gas(65536, 0, 0x01, 255);
    }

    #[test(should_fail_with = "Unsupported flags")]
    unconstrained fn rejects_lowest_unknown_flag() {
        let _ = max_overhead_gas(4096, 160, 0x10, 0);
    }

    #[test(should_fail_with = "Unsupported flags")]
    unconstrained fn rejects_every_flag_bit() {
        let _ = max_overhead_gas(4096, 160, 0xff, 1);
    }

    #[test(should_fail_with = "The witnesses flag does not match the number of messages")]
    unconstrained fn rejects_witnesses_flag_without_messages() {
        let _ = max_overhead_gas(4096, 160, 0x01, 0);
    }

    #[test(should_fail_with = "The witnesses flag does not match the number of messages")]
    unconstrained fn rejects_messages_without_witnesses_flag() {
        let _ = max_overhead_gas(4096, 160, 0x0a, 1);
    }

    #[test(should_fail_with = "The arguments limit is too high")]
    unconstrained fn rejects_limit_above_the_maximum() {
        let _ = max_overhead_gas(65537, 160, 0x00, 0);
    }

    #[test(should_fail_with = "The arguments limit is too high")]
    unconstrained fn rejects_largest_limit() {
        let _ = max_overhead_gas(4294967295, 160, 0x02, 0);
    }

    #[test(should_fail_with = "The arguments do not fit in their limit")]
    unconstrained fn rejects_fixed_args_above_the_limit() {
        let _ = max_overhead_gas(159, 160, 0x00, 0);
    }

    #[test(should_fail_with = "The arguments do not fit in their limit")]
    unconstrained fn rejects_fixed_args_far_above_the_limit() {
        let _ = max_overhead_gas(65536, 65537, 0x00, 0);
    }

    #[test(should_fail_with = "The arguments do not fit in their limit")]
    unconstrained fn rejects_largest_fixed_args() {
        let _ = max_overhead_gas(65536, 4294967295, 0x02, 0);
    }

    #[test(should_fail_with = "The arguments do not fit in their limit")]
    unconstrained fn rejects_no_room_for_the_shortest_path() {
        let _ = max_overhead_gas(543, 160, 0x01, 1);
    }

    #[test(should_fail_with = "The arguments do not fit in their limit")]
    unconstrained fn rejects_no_room_for_empty_resolved_args() {
        let _ = max_overhead_gas(191, 160, 0x02, 0);
    }

    #[test(should_fail_with = "The arguments do not fit in their limit")]
    unconstrained fn rejects_no_room_for_the_tuple() {
        let _ = max_overhead_gas(639, 160, 0x03, 1);
    }

    #[test(should_fail_with = "The arguments do not fit in their limit")]
    unconstrained fn rejects_no_room_for_eight_paths() {
        let _ = max_overhead_gas(2847, 0, 0x01, 8);
    }
}
