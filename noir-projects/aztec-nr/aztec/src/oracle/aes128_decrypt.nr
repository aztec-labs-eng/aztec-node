#[oracle(aztec_utl_decryptAes128)]
unconstrained fn aes128_decrypt_oracle<let N: u32>(
    ciphertext: BoundedVec<u8, N>,
    iv: [u8; 16],
    sym_key: [u8; 16],
) -> Option<BoundedVec<u8, N>> {}

/// Attempts to decrypt a ciphertext using AES128.
///
/// Returns `Option::some(plaintext)` on success, or `Option::none()` if decryption fails (e.g. due to malformed
/// ciphertext or invalid PKCS#7 padding). Note that decryption with the wrong key will almost always return `None`
/// because the decrypted garbage data will have invalid PKCS#7 padding.
///
/// Note that we accept ciphertext as a BoundedVec, not as an array. This is because this function is typically used
/// when processing logs and at that point we don't have comptime information about the length of the ciphertext as
/// the log is not specific to any individual note.
// TODO(F-498): review naming consistency
#[deprecated("encrypt with std::aes256 and decrypt with try_aes256_decrypt")]
pub unconstrained fn try_aes128_decrypt<let N: u32>(
    ciphertext: BoundedVec<u8, N>,
    iv: [u8; 16],
    sym_key: [u8; 16],
) -> Option<BoundedVec<u8, N>> {
    aes128_decrypt_oracle(ciphertext, iv, sym_key)
}

mod test {
    use crate::test::helpers::test_environment::TestEnvironment;
    use super::aes128_decrypt_oracle;
    use std::aes128::aes128_encrypt;

    global IV: [u8; 16] = [1; 16];
    global SYM_KEY: [u8; 16] = [2; 16];
    global PLAINTEXT: [u8; 10] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];

    #[test]
    unconstrained fn aes_encrypt_then_decrypt() {
        let env = TestEnvironment::new();

        env.utility_context(|_| {
            let ciphertext = BoundedVec::<u8, 16>::from_array(aes128_encrypt(PLAINTEXT, IV, SYM_KEY));

            assert_eq(aes128_decrypt_oracle(ciphertext, IV, SYM_KEY).unwrap(), BoundedVec::from_array(PLAINTEXT));
        });
    }

    #[test]
    unconstrained fn aes_encrypt_then_decrypt_with_bad_sym_key_is_caught() {
        let env = TestEnvironment::new();

        env.utility_context(|_| {
            let ciphertext = BoundedVec::<u8, 16>::from_array(aes128_encrypt(PLAINTEXT, IV, SYM_KEY));

            let mut bad_sym_key = SYM_KEY;
            bad_sym_key[0] = 0;

            assert(aes128_decrypt_oracle(ciphertext, IV, bad_sym_key).is_none());
        });
    }
}
