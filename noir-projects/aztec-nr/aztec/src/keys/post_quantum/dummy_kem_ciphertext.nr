use crate::{
    keys::post_quantum::mlkem768::{KemCiphertext, PostQuantumPublicKey},
    oracle::mlkem_encapsulate::mlkem_encapsulate,
};

/// A post-quantum public key that nobody holds the secret key of.
///
/// It is made of the output of SHAKE128 for the string `"AZTEC_NR::DUMMY_POST_QUANTUM_PUBLIC_KEY"`, whose first 32
/// bytes are the key's matrix seed. The bytes that follow hold the key's 768 coefficients, as consecutive 12-bit values
/// among which those that are not valid coefficients (i.e. above 3328) are skipped, which is how ML-KEM itself samples
/// coefficients.
global DUMMY_POST_QUANTUM_PUBLIC_KEY: PostQuantumPublicKey = PostQuantumPublicKey {
    fields: [
        0x75098500e714b4f806d3d1076c61ad603452f34a9ea645676d068605d88a00,
        0xc98e430a438460059c53cb6c033fe1e59486988a1803a0b85c153a786a8082,
        0x17ef50106fc64027ca08c4a568729a2365f605edb85b6b752f14041084294b,
        0xeadbaf9776923a53ac2fe7a1651716f0921815f2448329b13e23b8bd955253,
        0xe10328191ecb38643a4355b08232ffbb5f6745c1450967a7290ce71550a7a3,
        0xb9ac1748a6e4964fe74060883c9976465095c0de558eb101719f9580dffc91,
        0x6e02cb2ab8667587ce91f00e1fba5e674a0e4614908240094b08c7e327b9fa,
        0x7905c480326520ab9cf54fd5799e31ec8a6b9547a539a19fa78e9a6c74d3f7,
        0x90aa60828dca26cb606898487527b2952bc52da52463d747ce12ba904f516f,
        0x9124a5b1a44c75b26aa7fc20af870b3c304ab0f905a1481bc9fbadaa799866,
        0xa8c62cc17af5b067b2486977857c49a7a3884a46f3c2b990cb1c67e2186efc,
        0xa66b39a00eeabfab6012320a33fbe77533a0172a9c82b90abac7a921e954a7,
        0x09b66e5926c92cd543df0bc7b19abd0e858848c98d8f5533c61a2ced997a69,
        0x64a4c25a9b329bc22a3a11eed4298786b9b4f08afe766d5c9b6f5d2a873b9a,
        0xc20f517965920867b1903d16ab6c591244f1647b10584e922767b9260f916e,
        0x4f8a5b5b2b344a3c311a68472ef40f78668ad3f5c77bf3cc8ad758edb03841,
        0x195b9311297d52992711a34e5427870513762cc8ff561b4fca5445b41846f8,
        0x65f303c4deeab20dac45ee82cdfeaa1b1121c29ca1948c545d8e050300635a,
        0xf75a7122e1057169baa3db0e2b3ca23ae31c1148a51dbca3f9b35d4a69bbcd,
        0x47b85ddc4e18742adc81b76362cd267b23ef4879610256f12b2e0fe09ec6ec,
        0x9dc6883af20623170b8bb4022d33ea92c83c9d283027f313bedda991122a11,
        0x6eb4c5e856444483891876c982a70387eb247136504415881cd22cfe983598,
        0x2459e4a7a03b713efed06b31143d005aae464c2355b0387137258eb99bc159,
        0x3a6f4ccc6525c2055b45263840073177fb38560be6c1c9215191cb711c782b,
        0xe9bcb43c070152f833ea189975149e795a899e37167197981fe39ad2437f01,
        0xb878ee53602930a58f817315e4b8413459993c7fbcd6828114c57b7cc67311,
        0x63eb80cb6316c1db94a61b113995c02d5c03a9d0833e6a097f09944e0ba58a,
        0x19a18adb5280b6026696c584d269719850c0a3e88ced8b8087b97f82ea08d3,
        0x0b33f1bb14fd9258f4596c1f2036c16a9505812027265bc4890add673ecf70,
        0x384903208c95055c9b8953a77431e03d74092afac5c005ea51871129f5cb4c,
        0xb9484cdfaa05a5e64f3c613f3b3abaffd56594d92b7a10bb5227bd2cd87006,
        0x9bbcff01859b985ae91b130e02b776305a4c123c08c144d42bc7153508403b,
        0x2a4cca625d93ad2a1bca08e3c6f7d69a102b7e185a3316d0609d199302c0c7,
        0x39740388038e263b7afa0016a8caaed16a10f9d80879f70b0f746943a592ed,
        0x9a9e80d8b3387cb9d163c23d14a5a455a17607727144590b515deac37274d1,
        0xa0ade0448a37422e57c474910c12d398bca9b048594ca1f199bffacd4ad18e,
        0xa52082585b161396bcaa052a575c2299751fe95a8f5d5209e3f30bee3ba497,
        0x376579c27d8b48bdf46f571f53bc52c157a26641a54aa3ee522c7b070e4a88,
        0x0e9d453d421200000000000000000000000000000000000000000000000000,
    ],
};

/// Returns a [`KemCiphertext`] that no account can recover a secret from.
///
/// Nobody can tell it apart from one encapsulated to a legitimate [`PostQuantumPublicKey`]. Every call returns a
/// different one.
pub(crate) unconstrained fn dummy_kem_ciphertext() -> KemCiphertext {
    // Random bytes would not do: a KEM ciphertext's bytes are not uniformly distributed, so it can be told apart from
    // them. Neither would encapsulating to a key that someone holds the secret key of, as they can use it to check
    // whether a ciphertext was encapsulated to the key.
    mlkem_encapsulate(DUMMY_POST_QUANTUM_PUBLIC_KEY).expect(f"the dummy post-quantum public key is valid").ciphertext
}

mod test {
    use crate::keys::post_quantum::mlkem768::POST_QUANTUM_PUBLIC_KEY_SIZE_IN_FIELDS;
    use crate::test::helpers::test_environment::TestEnvironment;
    use crate::utils::{array, conversion::bytes_as_fields::encode_bytes_as_fields};
    use super::{dummy_kem_ciphertext, DUMMY_POST_QUANTUM_PUBLIC_KEY};
    use std::hash::keccakf1600;

    global MATRIX_SEED_SIZE_IN_BYTES: u32 = 32;
    global COEFFICIENT_COUNT: u32 = 768;
    /// Two 12-bit coefficients take three bytes.
    global COEFFICIENTS_SIZE_IN_BYTES: u32 = COEFFICIENT_COUNT / 2 * 3;
    global ML_KEM_MODULUS: u32 = 3329;

    global SHAKE128_RATE_IN_BYTES: u32 = 168;
    /// Enough for the matrix seed and all coefficients, as 81% of 12-bit values are below the modulus.
    global SHAKE128_OUTPUT_SIZE_IN_BYTES: u32 = 2048;

    /// Computes the first `N` bytes of the SHAKE128 output for `input`, which must be shorter than the rate.
    unconstrained fn shake128<let M: u32, let N: u32>(input: [u8; M]) -> [u8; N] {
        let mut block: [u8; SHAKE128_RATE_IN_BYTES] = [0; SHAKE128_RATE_IN_BYTES];
        for i in 0..M {
            block[i] = input[i];
        }
        block[M] ^= 0x1f;
        block[SHAKE128_RATE_IN_BYTES - 1] ^= 0x80;

        // The bytes of each 64-bit lane are in little-endian order.
        let mut state: [u64; 25] = [0; 25];
        for i in 0..SHAKE128_RATE_IN_BYTES {
            state[i / 8] += (block[i] as u64) << ((8 * (i % 8)) as u64);
        }

        let mut output: [u8; N] = [0; N];
        for i in 0..N {
            let offset = i % SHAKE128_RATE_IN_BYTES;
            if offset == 0 {
                state = keccakf1600(state);
            }
            output[i] = (state[offset / 8] >> ((8 * (offset % 8)) as u64)) as u8;
        }
        output
    }

    #[test]
    unconstrained fn shake128_matches_a_known_output() {
        let output: [u8; 200] = shake128("abc".as_bytes());

        let first_bytes: [u8; 32] = array::subarray(output, 0);
        assert_eq(
            first_bytes,
            [
                0x58, 0x81, 0x09, 0x2d, 0xd8, 0x18, 0xbf, 0x5c, 0xf8, 0xa3, 0xdd, 0xb7, 0x93, 0xfb, 0xcb, 0xa7, 0x40,
                0x97, 0xd5, 0xc5, 0x26, 0xa6, 0xd3, 0x5f, 0x97, 0xb8, 0x33, 0x51, 0x94, 0x0f, 0x2c, 0xc8,
            ],
        );

        // The bytes past the rate come from a second permutation.
        let bytes_past_rate: [u8; 32] = array::subarray(output, SHAKE128_RATE_IN_BYTES);
        assert_eq(
            bytes_past_rate,
            [
                0x6a, 0xa0, 0x1b, 0x3f, 0x5a, 0xf0, 0x57, 0x80, 0x5f, 0x97, 0x3f, 0xf8, 0xec, 0xb8, 0xb2, 0x26, 0xac,
                0x32, 0xad, 0xa6, 0xf0, 0x1c, 0x1f, 0xcd, 0x48, 0x18, 0xcb, 0x00, 0x6a, 0xa5, 0xb4, 0xcd,
            ],
        );
    }

    // A key that is not derived like this one could be one whose secret key someone knows.
    #[test]
    unconstrained fn dummy_post_quantum_public_key_is_sampled_from_the_hash_of_a_string() {
        let hash: [u8; SHAKE128_OUTPUT_SIZE_IN_BYTES] = shake128("AZTEC_NR::DUMMY_POST_QUANTUM_PUBLIC_KEY".as_bytes());

        let mut coefficients: BoundedVec<u32, COEFFICIENT_COUNT> = BoundedVec::new();
        let mut offset = MATRIX_SEED_SIZE_IN_BYTES;
        while coefficients.len() < COEFFICIENT_COUNT {
            let pair = (hash[offset] as u32) + ((hash[offset + 1] as u32) << 8) + ((hash[offset + 2] as u32) << 16);
            for value in [pair & 0xfff, pair >> 12] {
                if (value < ML_KEM_MODULUS) & (coefficients.len() < COEFFICIENT_COUNT) {
                    coefficients.push(value);
                }
            }
            offset += 3;
        }

        // The key's bytes are its coefficients followed by its matrix seed, padded with zeros to fill all fields.
        let mut bytes: [u8; POST_QUANTUM_PUBLIC_KEY_SIZE_IN_FIELDS * 31] =
            [0; POST_QUANTUM_PUBLIC_KEY_SIZE_IN_FIELDS * 31];
        for i in 0..COEFFICIENT_COUNT / 2 {
            let pair = coefficients.get(2 * i) + (coefficients.get(2 * i + 1) << 12);
            bytes[3 * i] = pair as u8;
            bytes[3 * i + 1] = (pair >> 8) as u8;
            bytes[3 * i + 2] = (pair >> 16) as u8;
        }
        for i in 0..MATRIX_SEED_SIZE_IN_BYTES {
            bytes[COEFFICIENTS_SIZE_IN_BYTES + i] = hash[i];
        }

        assert_eq(DUMMY_POST_QUANTUM_PUBLIC_KEY.fields, encode_bytes_as_fields(bytes));
    }

    #[test]
    unconstrained fn dummy_kem_ciphertexts_differ() {
        let env = TestEnvironment::new();

        env.utility_context(|_| assert(dummy_kem_ciphertext() != dummy_kem_ciphertext()));
    }
}
