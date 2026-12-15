use crate::protocol::{
    address::AztecAddress, hash::poseidon2_hash_with_separator, public_keys::AddressPoint, traits::ToField,
};

use crate::{
    keys::{
        ecdh_shared_secret::{compute_app_siloed_shared_secret_from_point, derive_ecdh_shared_secret},
        ephemeral::generate_positive_ephemeral_key_pair,
    },
    logging::aztecnr_warn_log_format,
    messages::{
        encoding::{
            HEADER_CIPHERTEXT_SIZE_IN_BYTES, MESSAGE_CIPHERTEXT_LEN, MESSAGE_PLAINTEXT_LEN,
            MESSAGE_PLAINTEXT_SIZE_IN_BYTES, SALT_OR_EPH_PK_X_SIZE_IN_FIELDS,
        },
        logs::arithmetic_generics_utils::{
            get_arr_of_size__message_bytes__from_PT, get_arr_of_size__message_bytes_padding__from_PT,
        },
    },
    oracle::{aes128_decrypt::try_aes128_decrypt, random::random, shared_secret::get_shared_secret},
    utils::{
        array,
        conversion::{
            bytes_as_fields::{decode_bytes_from_fields, encode_bytes_as_fields},
            fields_as_bytes::{encode_fields_as_bytes, try_decode_fields_from_bytes},
        },
        point::point_from_x_coord_and_sign,
    },
};

use std::aes128::aes128_encrypt;

// These two domain separators have legacy names because changing those would result in changing their values (due to
// how we test uniqueness), so we keep them for compatibility. They are used with every encryption secret, ECDH-based or
// not.
// Without backwards compatibility they would be named `DOM_SEP__ENCRYPTION_SECRET_SUBKEY` and
// `DOM_SEP__ENCRYPTION_SECRET_FIELD_MASK`.
// TODO(F-961): rename to `DOM_SEP__ENCRYPTION_SECRET_SUBKEY` and `DOM_SEP__ENCRYPTION_SECRET_FIELD_MASK`.
/// Domain separator for deriving AES subkeys from an encryption secret.
pub(crate) global DOM_SEP__ECDH_SUBKEY: u32 = 4277646631;
/// Domain separator for deriving field masks from an encryption secret.
pub(crate) global DOM_SEP__ECDH_FIELD_MASK: u32 = 190532684;

/// Derives an indexed subkey from an encryption secret, used for AES key/IV derivation.
///
/// `s_i = h(DOM_SEP__ECDH_SUBKEY + i, encryption_secret)`
fn derive_encryption_secret_subkey(encryption_secret: Field, index: u32) -> Field {
    poseidon2_hash_with_separator([encryption_secret], DOM_SEP__ECDH_SUBKEY + index)
}

/// Derives an indexed field mask from an encryption secret, used for masking ciphertext fields.
///
/// `m_i = h(DOM_SEP__ECDH_FIELD_MASK + i, encryption_secret)`
fn derive_encryption_secret_field_mask(encryption_secret: Field, index: u32) -> Field {
    poseidon2_hash_with_separator([encryption_secret], DOM_SEP__ECDH_FIELD_MASK + index)
}

/// Computes N close-to-uniformly-random 256 bits from a given encryption secret.
///
/// NEVER re-use the same iv and sym_key. DO NOT call this function more than once with the same encryption_secret.
///
/// This function is only known to be safe if encryption_secret is derived either from combining a random ephemeral key
/// with an address point and a contract address, or from a messaging secret and a fresh salt. See big comment within
/// the body of the function.
fn extract_many_close_to_uniformly_random_256_bits_using_poseidon2<let N: u32>(
    encryption_secret: Field,
) -> [[u8; 32]; N] {
    /*
     * Unsafe because of https://eprint.iacr.org/2010/264.pdf Page 13, Lemma 2 (and the two paragraphs below it).
    *
    * If you call this function, you need to be careful and aware of how the arg `encryption_secret` has been derived.
    *
    * The paper says that the way you derive aes keys and IVs should be fine with poseidon2 (modelled as a RO),
    * as long as you _don't_ use Poseidon2 as a PRG to generate the two exponents x & y which multiply to the
    * shared secret S:
    *
    * S = [x*y]*G.
    *
    * (Otherwise, you would have to "key" poseidon2, i.e. generate a uniformly string K which can be public and
    * compute Hash(x) as poseidon(K,x)).
    * In that lemma, k would be 2*254=508, and m would be the number of points on the grumpkin curve (which is
    * close to r according to the Hasse bound).
    *
    * Our shared secret S is [esk * address_sk] * G, and the question is: Can we compute hash(S) using poseidon2
    * instead of sha256?
    *
    * Well, esk is random and not generated with poseidon2, so that's good.
    * What about address_sk?
    * Well, address_sk = poseidon2(stuff) + ivsk, so there was some discussion about whether address_sk is
    * independent of poseidon2. Given that ivsk is random and independent of poseidon2, the address_sk is also
    * independent of poseidon2.
    *
    * Tl;dr: we believe it's safe to hash S = [esk * address_sk] * G using poseidon2, in order to derive a
    * symmetric key.
    *
    * The salted derivation (`compute_encryption_secret_from_messaging_secret`) instead hashes a messaging
    * secret together with a fresh public salt. A messaging secret is not a group element but a Poseidon2 output, whose
    * preimage holds secret key material of one of these kinds:
    * - a shared secret point like S above (address-derived and handshake secrets), covered by the argument above
    * - a point the sender and recipient agreed on themselves, which they must pick at random
    * - the recipient's master tagging secret key, which is derived with sha512 rather than poseidon2
    * - a hybrid shared secret, which hashes a shared secret point like S above together with a KEM shared secret, and
    *   the latter is not derived with poseidon2
    * None of these feed exponents generated by poseidon2 into the hash, so the lemma's concern does not arise.
    * Modelling poseidon2 as a RO, the messaging secret is close to uniform, and hashing it with a fresh salt yields an
    * independent encryption secret for every message.
    *
    * If you're calling this function for a differently-derived `encryption_secret`, be careful.
    */

    /* The output of this function needs to be 32 random bytes.
     * A single field won't give us 32 bytes of entropy. So we compute two "random" fields, by poseidon-hashing
    * with two different indices. We then extract the last 16 (big endian) bytes of each "random" field.
    * Note: we use to_be_bytes because it's slightly more efficient. But we have to be careful not to take bytes
    * from the "big end", because the "big" byte is not uniformly random over the byte: it only has < 6 bits of
    * randomness, because it's the big end of a 254-bit field element.
    */

    let mut all_bytes: [[u8; 32]; N] = std::mem::zeroed();
    std::static_assert(N < 256, "N too large");
    for k in 0..N {
        let rand1: Field = derive_encryption_secret_subkey(encryption_secret, 2 * k);
        let rand2: Field = derive_encryption_secret_subkey(encryption_secret, 2 * k + 1);

        let rand1_bytes: [u8; 32] = rand1.to_be_bytes();
        let rand2_bytes: [u8; 32] = rand2.to_be_bytes();

        let mut bytes: [u8; 32] = [0; 32];
        for i in 0..16 {
            // We take bytes from the "little end" of the be-bytes arrays:
            let j = 32 - i - 1;
            bytes[i] = rand1_bytes[j];
            bytes[16 + i] = rand2_bytes[j];
        }

        all_bytes[k] = bytes;
    }

    all_bytes
}

fn derive_aes_symmetric_key_and_iv_from_uniformly_random_256_bits<let N: u32>(
    many_random_256_bits: [[u8; 32]; N],
) -> [([u8; 16], [u8; 16]); N] {
    // Many (sym_key, iv) pairs:
    let mut many_pairs: [([u8; 16], [u8; 16]); N] = std::mem::zeroed();
    for k in 0..N {
        let random_256_bits = many_random_256_bits[k];
        let mut sym_key = [0; 16];
        let mut iv = [0; 16];
        for i in 0..16 {
            sym_key[i] = random_256_bits[i];
            iv[i] = random_256_bits[i + 16];
        }
        many_pairs[k] = (sym_key, iv);
    }

    many_pairs
}

/// Derives `N` AES (key, IV) pairs from an encryption secret.
pub fn derive_aes_symmetric_key_and_iv_from_encryption_secret<let N: u32>(
    encryption_secret: Field,
) -> [([u8; 16], [u8; 16]); N] {
    let many_random_256_bits: [[u8; 32]; N] =
        extract_many_close_to_uniformly_random_256_bits_using_poseidon2(encryption_secret);

    derive_aes_symmetric_key_and_iv_from_uniformly_random_256_bits(many_random_256_bits)
}

#[deprecated("use derive_aes_symmetric_key_and_iv_from_encryption_secret")]
pub fn derive_aes_symmetric_key_and_iv_from_shared_secret<let N: u32>(
    encryption_secret: Field,
) -> [([u8; 16], [u8; 16]); N] {
    derive_aes_symmetric_key_and_iv_from_encryption_secret(encryption_secret)
}

/// Encrypts a plaintext message to `recipient` via ECDH.
///
/// The returned message ciphertext can be passed to [`decrypt_with_ecdh_secret`] in order to obtain the original
/// `plaintext`.
///
/// ## Privacy
///
/// Knowledge of the returned ciphertext provides no information to third parties - `recipient`'s encryption keys
/// (specifically their ivsk and pre-address) are required in order to decrypt, and the fixed-length output described
/// below hides the plaintext's length.
///
/// These properties make it secure to distribute the ciphertext publicly, e.g. on blockchain logs (assuming the
/// encryption function is itself secure).
///
/// ## Overview
///
/// The plaintext is an array of up to `MESSAGE_PLAINTEXT_LEN` (12) fields. The output is always exactly
/// `MESSAGE_CIPHERTEXT_LEN` (15) fields, regardless of plaintext size. All output fields except the
/// ephemeral public key are uniformly random `Field` values to any observer without knowledge of the
/// shared secret, making all encrypted messages indistinguishable by size or content.
///
/// ## PKCS#7 Padding
///
/// AES operates on 16-byte blocks, so the plaintext must be padded to a multiple of 16. PKCS#7 padding always
/// adds at least 1 byte (so the receiver can always detect and strip it), which means:
/// - 1 B plaintext  -> 15 B padding -> 16 B total
/// - 15 B plaintext ->  1 B padding -> 16 B total
/// - 16 B plaintext -> 16 B padding -> 32 B total (full extra block)
///
/// In general: if the plaintext is already a multiple of 16, a full 16-byte padding block is appended.
///
/// ## Encryption Steps
///
/// **1. Body encryption.** The plaintext fields are serialized to bytes (32 bytes per field) and AES-128-CBC
/// encrypted. Since 32 is a multiple of 16, PKCS#7 always adds a full 16-byte padding block (see above):
///
/// ```text
/// +---------------------------------------------+
/// |                   body ct                    |
/// |            PlaintextLen*32 + 16 B            |
/// +-------------------------------+--------------+
/// | encrypted plaintext fields    | PKCS#7 (16B) |
/// | (serialized at 32 B each)     |              |
/// +-------------------------------+--------------+
/// ```
///
/// **2. Header encryption.** The byte length of `body_ct` is stored as a 2-byte big-endian integer. This 2-byte
/// header plaintext is then AES-encrypted; PKCS#7 pads the remaining 14 bytes to fill one 16-byte AES block,
/// producing a 16-byte header ciphertext:
///
/// ```text
/// +---------------------------+
/// |         header ct         |
/// |            16 B           |
/// +--------+------------------+
/// | body ct| PKCS#7 (14B)     |
/// | length |                  |
/// | (2 B)  |                  |
/// +--------+------------------+
/// ```
///
/// ## Wire Format
///
/// Messages are transmitted as fields, not bytes. A field is ~254 bits and can safely store 31 whole bytes, so
/// we need to pack our byte data into 31-byte chunks. This packing drives the wire format.
///
/// **Step 1 -- Assemble bytes.** The ciphertexts are laid out in a byte array, padded with zero bytes to a
/// multiple of 31 so it divides evenly into fields:
///
/// ```text
/// +------------+-------------------------+---------+
/// | header ct  |        body ct          | byte pad|
/// |   16 B     | PlaintextLen*32 + 16 B  | (zeros) |
/// +------------+-------------------------+---------+
/// |<-------- padded to a multiple of 31 B -------->|
/// ```
///
/// **Step 2 -- Pack and mask.** The byte array is split into 31-byte chunks, each stored in one field. A
/// Poseidon2-derived mask (see `derive_encryption_secret_field_mask`) is added to each so that the resulting
/// fields appear as uniformly random `Field` values to any observer without knowledge of the encryption secret,
/// hiding the fact that the underlying ciphertext consists of 128-bit AES blocks.
///
/// **Step 3 -- Assemble ciphertext.** The ephemeral public key x-coordinate is prepended and random field padding
/// is appended to fill to 15 fields:
///
/// ```text
/// +----------+-------------------------+-------------------+
/// | eph_pk.x |  masked message fields   | random field pad  |
/// |          | (packed 31 B per field)  |  (fills to 15)    |
/// +----------+-------------------------+-------------------+
/// |<---------- MESSAGE_CIPHERTEXT_LEN = 15 fields -------->|
/// ```
///
/// ## Key Derivation
///
/// The raw ECDH shared secret point is first app-siloed by hashing with the contract address (see
/// [`compute_app_siloed_shared_secret_from_point`]), and the result is used as the message's encryption secret. Two
/// (key, IV) pairs are then derived from the encryption secret via indexed Poseidon2 hashing: one pair for the body
/// ciphertext and one for the header ciphertext.
pub fn encrypt_with_ecdh_secret<let PlaintextLen: u32>(
    plaintext: [Field; PlaintextLen],
    recipient: AztecAddress,
    contract_address: AztecAddress,
) -> [Field; MESSAGE_CIPHERTEXT_LEN] {
    // TODO(F-1021): create the ephemeral key and the app-siloed secret in one call, like the hybrid shared secret.
    // Derive ECDH shared secret with recipient using a fresh ephemeral keypair.
    let (eph_sk, eph_pk) = generate_positive_ephemeral_key_pair();

    let raw_shared_secret = derive_ecdh_shared_secret(
        eph_sk,
        recipient
            .to_address_point()
            .unwrap_or_else(|| {
                aztecnr_warn_log_format!(
                    "Attempted to encrypt message for an invalid recipient ({0})",
                )(
                    [recipient.to_field()],
                );

                // Safety: if the recipient is an invalid address, then it is not possible to encrypt a message for
                // them because we cannot establish a shared secret. This is never expected to occur during normal
                // operation. However, it is technically possible for us to receive an invalid address, and we must
                // therefore handle it. We could simply fail, but that'd introduce a potential security issue in
                // which an attacker forces a contract to encrypt a message for an invalid address, resulting in an
                // impossible transaction - this is sometimes called a 'king of the hill' attack. We choose instead
                // to not fail and encrypt the plaintext regardless using the shared secret that results from a
                // random valid address. The sender is free to choose this address and hence shared secret, but
                // this has no security implications as they already know not only the full plaintext but also the
                // ephemeral private key anyway.
                unsafe {
                    random_address_point()
                }
            })
            .inner,
    );

    let app_siloed_shared_secret = compute_app_siloed_shared_secret_from_point(raw_shared_secret, contract_address);

    // It is safe to use the app-siloed shared secret as the encryption secret because it was derived from an ECDH
    // shared secret using a fresh ephemeral key and an AztecAddress (the recipient). See the block comment in
    // `extract_many_close_to_uniformly_random_256_bits_using_poseidon2` for more info.
    encrypt_with_encryption_secret(plaintext, app_siloed_shared_secret, eph_pk.x)
}

/// Decrypts a message ciphertext into its original plaintext.
///
/// Typically invoked with ciphertext obtained from calling [`encrypt_with_ecdh_secret`] with `recipient`.
///
/// Note that this function is unconstrained: decryption typically happens when processing messages in utility
/// functions.
///
/// Not all ciphertexts are valid - among other things, the ephemeral public key included in it may not correspond
/// to a point on the curve. In all such cases, [`Option::none`] is returned instead.
pub unconstrained fn decrypt_with_ecdh_secret(
    ciphertext: BoundedVec<Field, MESSAGE_CIPHERTEXT_LEN>,
    recipient: AztecAddress,
    contract_address: AztecAddress,
) -> Option<BoundedVec<Field, MESSAGE_PLAINTEXT_LEN>> {
    split_first_field(ciphertext).and_then(|(eph_pk_x, masked_fields)| {
        // With the x-coordinate of the ephemeral public key we can reconstruct the point as we know that the
        // y-coordinate must be positive. This may fail however, as not all x-coordinates are on the curve. In
        // that case, we simply return `Option::none`. Secret derivation may also fail when the PXE does not
        // hold the recipient's keys (e.g. when syncing the scope of an address we don't control), in which
        // case the message is undecryptable and equally skipped.
        point_from_x_coord_and_sign(eph_pk_x, true)
            .and_then(|eph_pk| get_shared_secret(recipient, eph_pk, contract_address))
            .and_then(|app_siloed_shared_secret| {
                decrypt_with_encryption_secret(masked_fields, app_siloed_shared_secret)
            })
    })
}

/// Encrypts a plaintext message with a messaging secret shared with the recipient.
///
/// Anyone who knows `messaging_secret` can decrypt the result with [`decrypt_with_messaging_secret`]. The ciphertext
/// has the same format and length as those of [`encrypt_with_ecdh_secret`], with a fresh random salt in place of the
/// ephemeral public key, so the two are indistinguishable to observers.
pub fn encrypt_with_messaging_secret<let PlaintextLen: u32>(
    plaintext: [Field; PlaintextLen],
    messaging_secret: Field,
) -> [Field; MESSAGE_CIPHERTEXT_LEN] {
    // Safety: the salt is not constrained. The recipient derives the key from whichever salt the message carries,
    // so a bad salt cannot make the message undecryptable: a reused or non-random one only weakens the privacy of
    // the message, which the sender could reveal anyway. A random address point's x-coordinate is distributed
    // like an ephemeral public key's, so the salt does not set this message apart from ECDH-encrypted ones.
    let salt = unsafe { random_address_point().inner.x };

    // It is safe to use the messaging secret hashed with a fresh salt as the encryption secret, as the salt makes it
    // unique to this message. See the block comment in
    // `extract_many_close_to_uniformly_random_256_bits_using_poseidon2` for more info.
    let encryption_secret = compute_encryption_secret_from_messaging_secret(messaging_secret, salt);
    encrypt_with_encryption_secret(plaintext, encryption_secret, salt)
}

/// Decrypts a message ciphertext produced by [`encrypt_with_messaging_secret`].
///
/// Returns [`Option::none`] if decryption fails, as it does (except with negligible probability) for ciphertexts
/// not encrypted with `messaging_secret`, including those produced by [`encrypt_with_ecdh_secret`].
pub(crate) unconstrained fn decrypt_with_messaging_secret(
    ciphertext: BoundedVec<Field, MESSAGE_CIPHERTEXT_LEN>,
    messaging_secret: Field,
) -> Option<BoundedVec<Field, MESSAGE_PLAINTEXT_LEN>> {
    split_first_field(ciphertext).and_then(|(salt, masked_fields)| {
        decrypt_with_encryption_secret(
            masked_fields,
            compute_encryption_secret_from_messaging_secret(messaging_secret, salt),
        )
    })
}

/// Domain separator for deriving a message's encryption secret from a messaging secret and a salt.
pub(crate) global DOM_SEP__SALTED_MESSAGING_SECRET: u32 = 1976500292;

/// Computes a message's encryption secret from a messaging secret.
///
/// The salt is the message's. Messaging secrets are already app-siloed, so no contract address is involved.
fn compute_encryption_secret_from_messaging_secret(messaging_secret: Field, salt: Field) -> Field {
    poseidon2_hash_with_separator([messaging_secret, salt], DOM_SEP__SALTED_MESSAGING_SECRET)
}

/// Encrypts `plaintext` under `encryption_secret`.
///
/// The message's AES keys, IVs and field masks are derived from `encryption_secret`.
///
/// Produces the wire format documented on [`encrypt_with_ecdh_secret`].
///
/// `first_field` is the public value the recipient re-derives `encryption_secret` from, and is written unmasked as
/// the first ciphertext field. `encryption_secret` must be fresh for every message, and derived as
/// `extract_many_close_to_uniformly_random_256_bits_using_poseidon2` requires.
fn encrypt_with_encryption_secret<let PlaintextLen: u32>(
    plaintext: [Field; PlaintextLen],
    encryption_secret: Field,
    first_field: Field,
) -> [Field; MESSAGE_CIPHERTEXT_LEN] {
    std::static_assert(
        PlaintextLen <= MESSAGE_PLAINTEXT_LEN,
        "Plaintext length exceeds MESSAGE_PLAINTEXT_LEN",
    );

    // AES 128 operates on bytes, not fields, so we need to convert the fields to bytes. (This process is then
    // reversed when processing the message in `process_message_ciphertext`)
    let plaintext_bytes = encode_fields_as_bytes(plaintext);

    let pairs = derive_aes_symmetric_key_and_iv_from_encryption_secret::<2>(encryption_secret);
    let (body_sym_key, body_iv) = pairs[0];
    let (header_sym_key, header_iv) = pairs[1];

    let ciphertext_bytes = aes128_encrypt(plaintext_bytes, body_iv, body_sym_key);

    // Each plaintext field is 32 bytes (a multiple of the 16-byte AES block
    // size), so PKCS#7 always appends a full 16-byte padding block:
    //   |ciphertext| = PlaintextLen*32 + 16 = 16 * (1 + PlaintextLen*32 / 16)
    std::static_assert(
        ciphertext_bytes.len() == 16 * (1 + (PlaintextLen * 32) / 16),
        "unexpected ciphertext length",
    );

    // Encrypt a 2-byte header containing the body ciphertext length.
    let header_plaintext = encode_header(ciphertext_bytes.len());

    // Note: the aes128_encrypt builtin fn automatically appends bytes to the input, according to pkcs#7; hence why
    // the output `header_ciphertext_bytes` is 16 bytes larger than the input in this case.
    let header_ciphertext_bytes = aes128_encrypt(header_plaintext, header_iv, header_sym_key);
    // Verify expected header ciphertext size at compile time.
    std::static_assert(
        header_ciphertext_bytes.len() == HEADER_CIPHERTEXT_SIZE_IN_BYTES,
        "unexpected ciphertext header length",
    );

    // Assemble the message byte array:
    //  [header_ct (16B)] [body_ct] [padding to mult of 31]
    let message_bytes_padding_to_mult_31 = get_arr_of_size__message_bytes_padding__from_PT::<PlaintextLen * 32>();

    let mut message_bytes = get_arr_of_size__message_bytes__from_PT::<PlaintextLen * 32>();

    std::static_assert(
        message_bytes.len() % 31 == 0,
        "Unexpected error: message_bytes.len() should be divisible by 31, by construction.",
    );

    let mut offset = 0;
    for i in 0..header_ciphertext_bytes.len() {
        message_bytes[offset + i] = header_ciphertext_bytes[i];
    }
    offset += header_ciphertext_bytes.len();

    for i in 0..ciphertext_bytes.len() {
        message_bytes[offset + i] = ciphertext_bytes[i];
    }
    offset += ciphertext_bytes.len();

    for i in 0..message_bytes_padding_to_mult_31.len() {
        message_bytes[offset + i] = message_bytes_padding_to_mult_31[i];
    }
    offset += message_bytes_padding_to_mult_31.len();

    // Ideally we would be able to have a static assert where we check that the offset would be such that we've
    // written to the entire log_bytes array, but we cannot since Noir does not treat the offset as a comptime
    // value (despite the values that it goes through being known at each stage). We instead check that the
    // computation used to obtain the offset computes the expected value (which we _can_ do in a static check), and
    // then add a cheap runtime check to also validate that the offset matches this.
    std::static_assert(
        header_ciphertext_bytes.len() + ciphertext_bytes.len() + message_bytes_padding_to_mult_31.len()
            == message_bytes.len(),
        "unexpected message length",
    );
    assert(offset == message_bytes.len(), "unexpected encrypted message length");

    // Pack message bytes into fields (31 bytes per field) and prepend the first field.
    let message_bytes_as_fields = encode_bytes_as_fields(message_bytes);

    let mut ciphertext: [Field; MESSAGE_CIPHERTEXT_LEN] = [0; MESSAGE_CIPHERTEXT_LEN];

    ciphertext[0] = first_field;

    // Mask each content field with a Poseidon2-derived value, so that they appear as uniformly random `Field`
    // values
    let mut offset = 1;
    for i in 0..message_bytes_as_fields.len() {
        let mask = derive_encryption_secret_field_mask(encryption_secret, i as u32);
        ciphertext[offset + i] = message_bytes_as_fields[i] + mask;
    }
    offset += message_bytes_as_fields.len();

    // Pad with random fields so that padding is indistinguishable from masked data fields.
    for i in offset..MESSAGE_CIPHERTEXT_LEN {
        // Safety: we assume that the sender wants for the message to be private - a malicious one could simply
        // reveal its contents publicly. It is therefore fine to trust the sender to provide random padding.
        ciphertext[i] = unsafe { random() };
    }

    ciphertext
}

/// Splits a ciphertext into its first field and masked fields.
///
/// Returns `None` if the ciphertext is empty.
unconstrained fn split_first_field(
    ciphertext: BoundedVec<Field, MESSAGE_CIPHERTEXT_LEN>,
) -> Option<(Field, BoundedVec<Field, MESSAGE_CIPHERTEXT_LEN - SALT_OR_EPH_PK_X_SIZE_IN_FIELDS>)> {
    if ciphertext.len() > 0 {
        Option::some(
            (ciphertext.get(0), array::subbvec(ciphertext, SALT_OR_EPH_PK_X_SIZE_IN_FIELDS)),
        )
    } else {
        Option::none()
    }
}

/// Decrypts a message's masked fields under `encryption_secret`.
///
/// Returns `None` if decryption fails, as it does (except with negligible probability) when `encryption_secret` is
/// not the secret the message was encrypted under.
unconstrained fn decrypt_with_encryption_secret(
    masked_fields: BoundedVec<Field, MESSAGE_CIPHERTEXT_LEN - SALT_OR_EPH_PK_X_SIZE_IN_FIELDS>,
    encryption_secret: Field,
) -> Option<BoundedVec<Field, MESSAGE_PLAINTEXT_LEN>> {
    let unmasked_fields = masked_fields.mapi(|i, field| {
        let unmasked = unmask_field(encryption_secret, i, field);
        // If we failed to unmask the field, we are dealing with the random padding. We'll ignore it later, so we can
        // simply set it to 0
        unmasked.unwrap_or(0)
    });
    let ciphertext_without_first_field = decode_bytes_from_fields(unmasked_fields);

    // Derive symmetric keys:
    let pairs = derive_aes_symmetric_key_and_iv_from_encryption_secret::<2>(encryption_secret);
    let (body_sym_key, body_iv) = pairs[0];
    let (header_sym_key, header_iv) = pairs[1];

    // Extract the header ciphertext
    let header_start = 0;
    let header_ciphertext: [u8; HEADER_CIPHERTEXT_SIZE_IN_BYTES] =
        array::subarray(ciphertext_without_first_field.storage(), header_start);
    // We need to convert the array to a BoundedVec because the oracle expects a BoundedVec as it's designed to work
    // with messages with unknown length at compile time. This would not be necessary here as the header ciphertext
    // length is fixed. But we do it anyway to not have to have duplicate oracles.
    let header_ciphertext_bvec = BoundedVec::<u8, HEADER_CIPHERTEXT_SIZE_IN_BYTES>::from_array(header_ciphertext);

    try_aes128_decrypt(header_ciphertext_bvec, header_iv, header_sym_key)
    // Extract ciphertext length from header (2 bytes, big-endian)
    .and_then(|header_plaintext| extract_ciphertext_length(header_plaintext))
        .filter(|ciphertext_length| ciphertext_length <= MESSAGE_PLAINTEXT_SIZE_IN_BYTES)
        .map(|ciphertext_length| {
            // Extract and decrypt main ciphertext
            let ciphertext_start = header_start + HEADER_CIPHERTEXT_SIZE_IN_BYTES;
            let ciphertext_with_padding: [u8; MESSAGE_PLAINTEXT_SIZE_IN_BYTES] =
                array::subarray(ciphertext_without_first_field.storage(), ciphertext_start);
            BoundedVec::from_parts(ciphertext_with_padding, ciphertext_length)
        })
        // Decrypt main ciphertext and return it
        .and_then(|ciphertext| try_aes128_decrypt(ciphertext, body_iv, body_sym_key))
        // Convert bytes back to fields (32 bytes per field). Returns None if the actual bytes are not valid.
        .and_then(|plaintext_bytes| try_decode_fields_from_bytes(plaintext_bytes))
}

/// The length of the header plaintext, which holds the body ciphertext length.
global HEADER_PLAINTEXT_SIZE_IN_BYTES: u32 = 2;

/// Encodes the body ciphertext length into a 2-byte big-endian header.
fn encode_header(ciphertext_length: u32) -> [u8; HEADER_PLAINTEXT_SIZE_IN_BYTES] {
    [(ciphertext_length >> 8) as u8, ciphertext_length as u8]
}

/// Extracts the body ciphertext length from a decrypted header as a 2-byte big-endian integer.
///
/// Returns `Option::none()` unless the header is exactly [`HEADER_PLAINTEXT_SIZE_IN_BYTES`] long.
unconstrained fn extract_ciphertext_length<let N: u32>(header: BoundedVec<u8, N>) -> Option<u32> {
    // A header decrypted with the wrong key is a pseudorandom block, which only has this exact length after padding
    // removal if it ends in the 14 bytes of PKCS#7 padding a 2-byte header gets. A wrong key is therefore rejected
    // with probability 1 - 2^-112, which makes it safe to try decrypting a message with several keys and keep the
    // first result (e.g. try with the messaging secret, and if that fails then try with an ECDH-derived secret).
    if header.len() == HEADER_PLAINTEXT_SIZE_IN_BYTES {
        Option::some(((header.get(0) as u32) << 8) | (header.get(1) as u32))
    } else {
        Option::none()
    }
}

/// 2^248: upper bound for values that fit in 31 bytes
global TWO_POW_248: Field = 2.pow_32(248);

/// Removes the Poseidon2-derived mask from a ciphertext field. Returns the unmasked value if it fits in 31 bytes
/// (a content field), or `None` if it doesn't (random padding). Unconstrained to prevent accidental use in
/// constrained context.
unconstrained fn unmask_field(encryption_secret: Field, index: u32, masked: Field) -> Option<Field> {
    let unmasked = masked - derive_encryption_secret_field_mask(encryption_secret, index);
    if unmasked.lt(TWO_POW_248) {
        Option::some(unmasked)
    } else {
        Option::none()
    }
}

/// Produces a random valid address point, i.e. one that is on the curve. This is equivalent to calling
/// [`AztecAddress::to_address_point`] on a random valid address.
unconstrained fn random_address_point() -> AddressPoint {
    let mut result = std::mem::zeroed();

    loop {
        // We simply produce random x coordinates until we find one that is on the curve. About half of the x
        // coordinates fulfill this condition, so this should only take a few iterations at most.
        let x_coord = random();
        let point = point_from_x_coord_and_sign(x_coord, true);
        if point.is_some() {
            result = AddressPoint { inner: point.unwrap() };
            break;
        }
    }

    result
}

mod test {
    use crate::{
        ephemeral::EphemeralArray,
        keys::ecdh_shared_secret::{compute_app_siloed_shared_secret_from_point, derive_ecdh_shared_secret},
        messages::encoding::{
            AES128_PKCS7_EXPANSION_IN_BYTES, HEADER_CIPHERTEXT_SIZE_IN_BYTES, MESSAGE_PLAINTEXT_LEN,
            MESSAGE_PLAINTEXT_SIZE_IN_BYTES,
        },
        test::helpers::test_environment::TestEnvironment,
        utils::point::point_from_x_coord_and_sign,
    };
    use crate::protocol::{address::AztecAddress, traits::FromField};
    use super::{
        decrypt_with_ecdh_secret, decrypt_with_messaging_secret, encode_header, encrypt_with_ecdh_secret,
        encrypt_with_messaging_secret, random_address_point,
    };
    use std::{embedded_curve_ops::EmbeddedCurveScalar, test::OracleMock};

    #[test]
    unconstrained fn encrypt_decrypt_with_ecdh_secret_deterministic() {
        let env = TestEnvironment::new();

        // Message decryption requires oracles that are only available during private execution
        env.private_context(|context| {
            let contract_address = context.this_address();
            let plaintext = [1, 2, 3];

            let recipient = AztecAddress::from_field(
                0x25afb798ea6d0b8c1618e50fdeafa463059415013d3b7c75d46abf5e242be70c,
            );

            // Mock random values for deterministic test
            let eph_sk = 0x1358d15019d4639393d62b97e1588c095957ce74a1c32d6ec7d62fe6705d9538;
            let _ = OracleMock::mock("aztec_misc_getRandomField").returns(eph_sk).times(1);

            let randomness = 0x0101010101010101010101010101010101010101010101010101010101010101;
            let _ = OracleMock::mock("aztec_misc_getRandomField").returns(randomness).times(1000000);

            // Encrypt the message
            let encrypted_message = BoundedVec::from_array(encrypt_with_ecdh_secret(
                plaintext,
                recipient,
                contract_address,
            ));

            // Compute the same app-siloed shared secret that the oracle would return
            let raw_shared_secret = derive_ecdh_shared_secret(
                EmbeddedCurveScalar::from_field(eph_sk),
                recipient.to_address_point().unwrap().inner,
            );
            let app_siloed_shared_secret =
                compute_app_siloed_shared_secret_from_point(raw_shared_secret, contract_address);

            // The shared secrets oracle is batched: it returns a slot pointing at an EphemeralArray populated with the
            // per-key results. Set up that array with the single expected secret and mock the oracle to return its
            // slot.
            let response_slot: Field = 99;
            let response_array: EphemeralArray<Field> = EphemeralArray::at(response_slot);
            response_array.push(app_siloed_shared_secret);
            let _ = OracleMock::mock("aztec_utl_getSharedSecrets").returns(response_slot);

            // Decrypt the message
            let decrypted = decrypt_with_ecdh_secret(encrypted_message, recipient, contract_address).unwrap();

            // The decryption function spits out a BoundedVec because it's designed to work with messages with unknown
            // length at compile time. For this reason we need to convert the original input to a BoundedVec.
            let plaintext_bvec = BoundedVec::<Field, MESSAGE_PLAINTEXT_LEN>::from_array(plaintext);

            // Verify decryption matches original plaintext
            assert_eq(decrypted, plaintext_bvec, "Decrypted bytes should match original plaintext");
        });
    }

    #[test]
    unconstrained fn encrypt_decrypt_with_ecdh_secret_random() {
        // Same as `encrypt_decrypt_with_ecdh_secret_deterministic`, except we don't mock any of the oracles and rely on
        // `TestEnvironment` instead.
        let mut env = TestEnvironment::new();

        let recipient = env.create_light_account();

        env.private_context(|context| {
            let contract_address = context.this_address();
            let plaintext = [1, 2, 3];
            let ciphertext = encrypt_with_ecdh_secret(plaintext, recipient, contract_address);

            assert_eq(
                decrypt_with_ecdh_secret(
                    BoundedVec::from_array(ciphertext),
                    recipient,
                    contract_address,
                )
                    .unwrap(),
                BoundedVec::from_array(plaintext),
            );
        });
    }

    #[test]
    unconstrained fn encrypt_to_invalid_address() {
        // x = 3 is a non-residue for this curve, resulting in an invalid address
        let invalid_address = AztecAddress { inner: 3 };
        let contract_address = AztecAddress { inner: 42 };

        let _ = encrypt_with_ecdh_secret([1, 2, 3, 4], invalid_address, contract_address);
    }

    // Documents the PKCS#7 padding behavior that `encrypt_with_encryption_secret` relies on (see its static_assert).
    #[test]
    fn pkcs7_padding_always_adds_at_least_one_byte() {
        let key = [0 as u8; 16];
        let iv = [0 as u8; 16];

        // 1 byte input + 15 bytes padding = 16 bytes
        assert_eq(std::aes128::aes128_encrypt([0; 1], iv, key).len(), 16);

        // 15 bytes input + 1 byte padding = 16 bytes
        assert_eq(std::aes128::aes128_encrypt([0; 15], iv, key).len(), 16);

        // 16 bytes input (block-aligned) + full 16-byte padding block = 32 bytes
        assert_eq(std::aes128::aes128_encrypt([0; 16], iv, key).len(), 32);
    }

    #[test]
    unconstrained fn encrypt_decrypt_max_size_plaintext() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();

        env.private_context(|context| {
            let contract_address = context.this_address();
            let mut plaintext = [0; MESSAGE_PLAINTEXT_LEN];
            for i in 0..MESSAGE_PLAINTEXT_LEN {
                plaintext[i] = i as Field;
            }
            let ciphertext = encrypt_with_ecdh_secret(plaintext, recipient, contract_address);

            assert_eq(
                decrypt_with_ecdh_secret(
                    BoundedVec::from_array(ciphertext),
                    recipient,
                    contract_address,
                )
                    .unwrap(),
                BoundedVec::from_array(plaintext),
            );
        });
    }

    #[test(should_fail_with = "Plaintext length exceeds MESSAGE_PLAINTEXT_LEN")]
    unconstrained fn encrypt_oversized_plaintext() {
        let address = AztecAddress { inner: 3 };
        let contract_address = AztecAddress { inner: 42 };
        let plaintext: [Field; MESSAGE_PLAINTEXT_LEN + 1] = [0; MESSAGE_PLAINTEXT_LEN + 1];
        let _ = encrypt_with_ecdh_secret(plaintext, address, contract_address);
    }

    #[test]
    unconstrained fn random_address_point_produces_valid_points() {
        // About half of random addresses are invalid, so testing just a couple gives us high confidence that
        // `random_address_point` is indeed producing valid addresses.
        for _ in 0..10 {
            let random_address = AztecAddress { inner: random_address_point().inner.x };
            assert(random_address.to_address_point().is_some());
        }
    }

    #[test]
    unconstrained fn decrypt_invalid_ephemeral_public_key() {
        let mut env = TestEnvironment::new();

        let recipient = env.create_light_account();

        env.private_context(|context| {
            let contract_address = context.this_address();
            let plaintext = [1, 2, 3, 4];
            let ciphertext = encrypt_with_ecdh_secret(plaintext, recipient, contract_address);

            // The first field of the ciphertext is the x-coordinate of the ephemeral public key. We set it to a known
            // non-residue (3), causing `decrypt_with_ecdh_secret` to fail to produce a decryption shared secret.
            let mut bad_ciphertext = BoundedVec::from_array(ciphertext);
            bad_ciphertext.set(0, 3);

            assert(decrypt_with_ecdh_secret(bad_ciphertext, recipient, contract_address).is_none());
        });
    }

    #[test]
    unconstrained fn decrypt_returns_none_on_empty_ciphertext() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();

        env.private_context(|context| {
            let contract_address = context.this_address();
            assert(decrypt_with_ecdh_secret(BoundedVec::new(), recipient, contract_address).is_none());
        });
    }

    // Mocks the header AES decrypt oracle to return an empty result. The TS oracle never throws on invalid
    // input: it decrypts to garbage bytes or returns empty
    #[test]
    unconstrained fn decrypt_returns_none_on_empty_header() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();

        env.private_context(|context| {
            let contract_address = context.this_address();
            let plaintext = [1, 2, 3];
            let ciphertext = BoundedVec::from_array(
                encrypt_with_ecdh_secret(plaintext, recipient, contract_address),
            );

            let empty_header = BoundedVec::<u8, HEADER_CIPHERTEXT_SIZE_IN_BYTES>::new();
            let _ = OracleMock::mock("aztec_utl_decryptAes128").returns(Option::some(empty_header)).times(1);

            assert(decrypt_with_ecdh_secret(ciphertext, recipient, contract_address).is_none());
        });
    }

    // Mocks the header oracle to return a 2-byte header that decodes to a ciphertext_length one past the maximum
    // allowed value, verifying the edge case is handled correctly.
    #[test]
    unconstrained fn decrypt_returns_none_on_oversized_ciphertext_length() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();

        env.private_context(|context| {
            let contract_address = context.this_address();
            let plaintext = [1, 2, 3];
            let ciphertext = BoundedVec::from_array(
                encrypt_with_ecdh_secret(plaintext, recipient, contract_address),
            );

            let bad_header = BoundedVec::<u8, HEADER_CIPHERTEXT_SIZE_IN_BYTES>::from_array(encode_header(
                MESSAGE_PLAINTEXT_SIZE_IN_BYTES + 1,
            ));
            let _ = OracleMock::mock("aztec_utl_decryptAes128").returns(Option::some(bad_header)).times(1);

            assert(decrypt_with_ecdh_secret(ciphertext, recipient, contract_address).is_none());
        });
    }

    // Mocks the header oracle to return a valid length followed by one extra byte, as the padding of a header decrypted
    // with a wrong key may leave behind. The body is the genuine one, so only the header length check rejects it.
    #[test]
    unconstrained fn decrypt_returns_none_on_header_longer_than_two_bytes() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();

        env.private_context(|context| {
            let contract_address = context.this_address();
            let plaintext = [1, 2, 3];
            let ciphertext = BoundedVec::from_array(
                encrypt_with_ecdh_secret(plaintext, recipient, contract_address),
            );

            let mut long_header = BoundedVec::<u8, HEADER_CIPHERTEXT_SIZE_IN_BYTES>::from_array(encode_header(
                plaintext.len() * 32 + AES128_PKCS7_EXPANSION_IN_BYTES,
            ));
            long_header.push(0);
            let _ = OracleMock::mock("aztec_utl_decryptAes128").returns(Option::some(long_header)).times(1);

            assert(decrypt_with_ecdh_secret(ciphertext, recipient, contract_address).is_none());
        });
    }

    #[test]
    unconstrained fn encrypt_decrypt_with_messaging_secret() {
        let env = TestEnvironment::new();

        env.private_context(|_context| {
            let messaging_secret = 42;
            let plaintext = [1, 2, 3];
            let ciphertext = encrypt_with_messaging_secret(plaintext, messaging_secret);

            assert_eq(
                decrypt_with_messaging_secret(BoundedVec::from_array(ciphertext), messaging_secret).unwrap(),
                BoundedVec::from_array(plaintext),
            );
        });
    }

    #[test]
    unconstrained fn decrypt_with_messaging_secret_rejects_another_messaging_secret() {
        let env = TestEnvironment::new();

        env.private_context(|_context| {
            let messaging_secret = 42;
            let ciphertext = encrypt_with_messaging_secret([1, 2, 3], messaging_secret);

            assert(decrypt_with_messaging_secret(BoundedVec::from_array(ciphertext), messaging_secret + 1).is_none());
        });
    }

    #[test]
    unconstrained fn decrypt_with_messaging_secret_rejects_an_ecdh_secret_ciphertext() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();

        env.private_context(|context| {
            let ciphertext = encrypt_with_ecdh_secret([1, 2, 3], recipient, context.this_address());

            assert(decrypt_with_messaging_secret(BoundedVec::from_array(ciphertext), 42).is_none());
        });
    }

    #[test]
    unconstrained fn decrypt_with_ecdh_secret_rejects_a_messaging_secret_ciphertext() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();

        env.private_context(|context| {
            let ciphertext = encrypt_with_messaging_secret([1, 2, 3], 42);

            assert(decrypt_with_ecdh_secret(
                BoundedVec::from_array(ciphertext),
                recipient,
                context.this_address(),
            )
                .is_none());
        });
    }

    #[test]
    unconstrained fn messaging_secret_ciphertext_starts_with_a_valid_x_coordinate() {
        let env = TestEnvironment::new();

        env.private_context(|_context| {
            // About half of all fields are not valid x-coordinates, so a few ciphertexts give high confidence that the
            // salt always is one, as the ephemeral public key x-coordinate it stands in for.
            for _ in 0..10 {
                let ciphertext = encrypt_with_messaging_secret([1, 2, 3], 42);
                assert(point_from_x_coord_and_sign(ciphertext[0], true).is_some());
            }
        });
    }
}
