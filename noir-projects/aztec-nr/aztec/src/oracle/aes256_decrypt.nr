use crate::utils::{
    array,
    conversion::bytes_as_fields::{BytesAsFields, decode_bytes_from_fields, encode_bytes_as_fields},
};

#[oracle(aztec_utl_decryptAes256)]
unconstrained fn aes256_decrypt_oracle<let N: u32>(
    ciphertext: BytesAsFields<N>,
    offset: u32,
    iv: [u8; 16],
    sym_key: [u8; 32],
) -> Option<BytesAsFields<N>> {}

/// Attempts to decrypt a ciphertext using AES256.
///
/// Returns `Option::some(plaintext)` on success, or `Option::none()` if decryption fails (e.g. due to malformed
/// ciphertext or invalid PKCS#7 padding). Note that decryption with the wrong key will almost always return `None`
/// because the decrypted garbage data will have invalid PKCS#7 padding.
///
/// Note that we accept ciphertext as a BoundedVec, not as an array. This is because this function is typically used
/// when processing logs and at that point we don't have comptime information about the length of the ciphertext as
/// the log is not specific to any individual note.
///
/// If the ciphertext is encoded into fields, consider using [`try_aes256_decrypt_from_fields`] which is much faster in
/// those scenarios.
// TODO(F-498): review naming consistency
pub unconstrained fn try_aes256_decrypt<let N: u32>(
    ciphertext: BoundedVec<u8, N>,
    iv: [u8; 16],
    sym_key: [u8; 32],
) -> Option<BoundedVec<u8, N>> {
    // The oracle is optimized for the scenario in which bytes are encoded 31 to a field, the way messages carry them,
    // so that decrypting a message needn't decode its bytes: that would take the contract several steps per byte, while
    // the PXE does it for a fraction of the cost.
    //
    // A ciphertext of plain bytes gets no such saving: we have to call `encode_bytes_as_fields` and decode the
    // plaintext after.
    let mut padded_ciphertext = BoundedVec::<u8, (N + 30) / 31 * 31>::new();
    padded_ciphertext.extend_from_bounded_vec(ciphertext);

    let encoded_ciphertext =
        BytesAsFields { fields: encode_bytes_as_fields(padded_ciphertext.storage()), num_bytes: ciphertext.len() };
    try_aes256_decrypt_from_fields(encoded_ciphertext, 0, iv, sym_key).map(|plaintext| {
        let plaintext_fields = BoundedVec::from_parts(plaintext.fields, plaintext.fields.len());
        let plaintext_bytes = decode_bytes_from_fields(plaintext_fields);
        BoundedVec::from_parts(
            array::subarray(plaintext_bytes.storage(), 0),
            plaintext.num_bytes,
        )
    })
}

/// Attempts to decrypt part of a ciphertext encoded in fields.
///
/// Variant of [`try_aes256_decrypt`] for a ciphertext encoded 31 bytes to a field, as [`encode_bytes_as_fields`]
/// encodes them. It decrypts its bytes from `offset` on, and returns the plaintext encoded the same way.
///
/// Fails if `offset` is larger than the ciphertext's length, if its fields encode fewer bytes than its length, or if
/// any of its fields does not fit in 31 bytes.
pub(crate) unconstrained fn try_aes256_decrypt_from_fields<let N: u32>(
    ciphertext: BytesAsFields<N>,
    offset: u32,
    iv: [u8; 16],
    sym_key: [u8; 32],
) -> Option<BytesAsFields<N>> {
    aes256_decrypt_oracle(ciphertext, offset, iv, sym_key)
}

mod test {
    use crate::test::helpers::test_environment::TestEnvironment;
    use crate::utils::{
        array::subarray::subarray,
        conversion::bytes_as_fields::{BytesAsFields, decode_bytes_from_fields, encode_bytes_as_fields},
    };
    use super::{try_aes256_decrypt, try_aes256_decrypt_from_fields};
    use std::aes256::aes256_encrypt;

    global IV: [u8; 16] = [1; 16];
    global SYM_KEY: [u8; 32] = [2; 32];
    global PLAINTEXT: [u8; 10] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
    global LONG_PLAINTEXT_SIZE_IN_BYTES: u32 = 40;
    // More than the 31 bytes that one field encodes
    global LONG_CIPHERTEXT_SIZE_IN_BYTES: u32 = 48;
    global LONG_PLAINTEXT: [u8; LONG_PLAINTEXT_SIZE_IN_BYTES] = [3; LONG_PLAINTEXT_SIZE_IN_BYTES];

    #[test]
    unconstrained fn aes_encrypt_then_decrypt() {
        let env = TestEnvironment::new();

        env.utility_context(|_| {
            let ciphertext = BoundedVec::<u8, 16>::from_array(aes256_encrypt(PLAINTEXT, IV, SYM_KEY));

            assert_eq(try_aes256_decrypt(ciphertext, IV, SYM_KEY).unwrap(), BoundedVec::from_array(PLAINTEXT));
        });
    }

    #[test]
    unconstrained fn aes_encrypt_then_decrypt_with_bad_sym_key_is_caught() {
        let env = TestEnvironment::new();

        env.utility_context(|_| {
            let ciphertext = BoundedVec::<u8, 16>::from_array(aes256_encrypt(PLAINTEXT, IV, SYM_KEY));

            let mut bad_sym_key = SYM_KEY;
            bad_sym_key[31] = 0;

            assert(try_aes256_decrypt(ciphertext, IV, bad_sym_key).is_none());
        });
    }

    #[test]
    unconstrained fn decrypts_a_ciphertext_that_spans_several_fields() {
        let env = TestEnvironment::new();

        env.utility_context(|_| {
            let ciphertext = aes256_encrypt(LONG_PLAINTEXT, IV, SYM_KEY);

            // Capacities that are and aren't a multiple of the 31 bytes that each field encodes
            let exact = try_aes256_decrypt(
                BoundedVec::<_, LONG_CIPHERTEXT_SIZE_IN_BYTES>::from_array(ciphertext),
                IV,
                SYM_KEY,
            )
                .unwrap();
            assert_eq(exact, BoundedVec::from_array(LONG_PLAINTEXT));
            let multiple_of_31 =
                try_aes256_decrypt(BoundedVec::<_, 2 * 31>::from_array(ciphertext), IV, SYM_KEY).unwrap();
            assert_eq(multiple_of_31, BoundedVec::from_array(LONG_PLAINTEXT));
        });
    }

    #[test]
    unconstrained fn decrypts_from_fields_the_bytes_between_the_offset_and_the_length() {
        let env = TestEnvironment::new();

        env.utility_context(|_| {
            let ciphertext: [u8; LONG_CIPHERTEXT_SIZE_IN_BYTES] = aes256_encrypt(LONG_PLAINTEXT, IV, SYM_KEY);
            // The ciphertext sits between other bytes, which fill the three fields that encode them all
            let before = [4; 16];
            let after = [5; 3 * 31 - 16 - LONG_CIPHERTEXT_SIZE_IN_BYTES];
            let encoded = encode_bytes_as_fields(before.concat(ciphertext).concat(after));

            let ciphertext_end = before.len() + ciphertext.len();
            let plaintext = try_aes256_decrypt_from_fields(
                BytesAsFields { fields: encoded, num_bytes: ciphertext_end },
                before.len(),
                IV,
                SYM_KEY,
            )
                .unwrap();

            assert_eq(plaintext.num_bytes, LONG_PLAINTEXT.len());
            let plaintext_bytes = decode_bytes_from_fields(BoundedVec::<_, 3>::from_array(plaintext.fields));
            assert_eq(plaintext_bytes.storage(), LONG_PLAINTEXT.concat([0; 3 * 31 - LONG_PLAINTEXT_SIZE_IN_BYTES]));
        });
    }

    #[test]
    unconstrained fn decrypts_from_fields_a_range_that_starts_at_the_first_byte() {
        let env = TestEnvironment::new();

        env.utility_context(|_| {
            let ciphertext: [u8; 16] = aes256_encrypt(PLAINTEXT, IV, SYM_KEY);
            // Bytes after the range, which fill the field that encodes them all
            let after = [5; 31 - 16];
            let encoded = encode_bytes_as_fields(ciphertext.concat(after));

            let plaintext = try_aes256_decrypt_from_fields(
                BytesAsFields { fields: encoded, num_bytes: ciphertext.len() },
                0,
                IV,
                SYM_KEY,
            )
                .unwrap();

            assert_eq(plaintext.num_bytes, PLAINTEXT.len());
            let plaintext_bytes = decode_bytes_from_fields(BoundedVec::<_, 1>::from_array(plaintext.fields));
            assert_eq(subarray(plaintext_bytes.storage(), 0), PLAINTEXT);
        });
    }

    #[test]
    unconstrained fn decrypts_from_fields_a_range_that_starts_at_a_field_boundary() {
        let env = TestEnvironment::new();

        env.utility_context(|_| {
            let ciphertext: [u8; LONG_CIPHERTEXT_SIZE_IN_BYTES] = aes256_encrypt(LONG_PLAINTEXT, IV, SYM_KEY);
            let before = [4; 31];
            let after = [5; 3 * 31 - 31 - LONG_CIPHERTEXT_SIZE_IN_BYTES];
            let encoded = encode_bytes_as_fields(before.concat(ciphertext).concat(after));

            let plaintext = try_aes256_decrypt_from_fields(
                BytesAsFields { fields: encoded, num_bytes: before.len() + ciphertext.len() },
                before.len(),
                IV,
                SYM_KEY,
            )
                .unwrap();

            assert_eq(plaintext.num_bytes, LONG_PLAINTEXT.len());
            let plaintext_bytes = decode_bytes_from_fields(BoundedVec::<_, 3>::from_array(plaintext.fields));
            assert_eq(subarray(plaintext_bytes.storage(), 0), LONG_PLAINTEXT);
        });
    }

    #[test]
    unconstrained fn decrypts_from_fields_a_range_that_ends_at_the_last_byte_of_the_fields() {
        let env = TestEnvironment::new();

        env.utility_context(|_| {
            let ciphertext: [u8; LONG_CIPHERTEXT_SIZE_IN_BYTES] = aes256_encrypt(LONG_PLAINTEXT, IV, SYM_KEY);
            let before = [4; 2 * 31 - LONG_CIPHERTEXT_SIZE_IN_BYTES];
            let encoded = encode_bytes_as_fields(before.concat(ciphertext));

            let plaintext = try_aes256_decrypt_from_fields(
                BytesAsFields { fields: encoded, num_bytes: 2 * 31 },
                before.len(),
                IV,
                SYM_KEY,
            )
                .unwrap();

            assert_eq(plaintext.num_bytes, LONG_PLAINTEXT.len());
            let plaintext_bytes = decode_bytes_from_fields(BoundedVec::<_, 2>::from_array(plaintext.fields));
            assert_eq(subarray(plaintext_bytes.storage(), 0), LONG_PLAINTEXT);
        });
    }

    #[test]
    unconstrained fn decrypting_from_fields_an_empty_range_returns_none() {
        let env = TestEnvironment::new();

        env.utility_context(|_| {
            let ciphertext: [u8; LONG_CIPHERTEXT_SIZE_IN_BYTES] = aes256_encrypt(LONG_PLAINTEXT, IV, SYM_KEY);
            let encoded = encode_bytes_as_fields(
                ciphertext.concat([0; 2 * 31 - LONG_CIPHERTEXT_SIZE_IN_BYTES]),
            );
            let encoded_ciphertext = BytesAsFields { fields: encoded, num_bytes: ciphertext.len() };

            assert(try_aes256_decrypt_from_fields(encoded_ciphertext, ciphertext.len(), IV, SYM_KEY).is_none());
        });
    }

    #[test(should_fail_with = "Cannot decrypt from byte 17 of a ciphertext of 16 byte(s)")]
    unconstrained fn decrypting_from_fields_fails_if_the_offset_is_past_the_length() {
        let env = TestEnvironment::new();
        env.utility_context(|_| {
            let _ = try_aes256_decrypt_from_fields(
                BytesAsFields { fields: [0; 2], num_bytes: 16 },
                17,
                IV,
                SYM_KEY,
            );
        });
    }

    #[test(should_fail_with = "length 63 exceeds the 62 byte(s) that 2 field(s) encode")]
    unconstrained fn decrypting_from_fields_fails_if_the_fields_encode_fewer_bytes_than_the_length() {
        let env = TestEnvironment::new();
        env.utility_context(|_| {
            let _ = try_aes256_decrypt_from_fields(
                BytesAsFields { fields: [0; 2], num_bytes: 63 },
                0,
                IV,
                SYM_KEY,
            );
        });
    }

    #[test(should_fail_with = "field 1 does not fit in 31 bytes")]
    unconstrained fn decrypting_from_fields_fails_if_a_field_does_not_fit_in_31_bytes() {
        let env = TestEnvironment::new();
        env.utility_context(|_| {
            let ciphertext = BytesAsFields { fields: [0, 2.pow_32(248)], num_bytes: 48 };
            let _ = try_aes256_decrypt_from_fields(ciphertext, 0, IV, SYM_KEY);
        });
    }
}
