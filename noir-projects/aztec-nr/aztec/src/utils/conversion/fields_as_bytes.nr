use crate::utils::{conversion::bytes_as_fields::BytesAsFields, math::TWO_POW_248};
use std::field::bn254::decompose;

/// Encodes an array of fields as bytes.
///
/// Losslessly preserves any field value; use
/// [`try_decode_fields_from_bytes`](crate::utils::conversion::fields_as_bytes::try_decode_fields_from_bytes) to
/// recover the original fields.
///
/// Each field becomes 32 bytes, since a field has up to 254 bits.
///
/// ## Encoding
///
/// Each field is written as 32 big-endian bytes and the chunks are concatenated. The field array `[5, 42]` becomes:
///
/// ```text
/// [0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,5,  // First field (32 bytes)
///  0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,42] // Second field (32 bytes)
/// ```
///
/// ## Privacy
///
/// The BN254 modulus is `< 2^254`, so every 32-byte chunk has its top bit at zero and the next bit biased. The output
/// is therefore distinguishable from uniform random bytes; take this into account when feeding it into anything that
/// assumes uniform randomness (e.g. ciphertexts meant to look random).
pub fn encode_fields_as_bytes<let N: u32>(fields: [Field; N]) -> [u8; 32 * N] {
    let mut bytes = [0; 32 * N];
    for i in 0..N {
        let chunk: [u8; 32] = fields[i].to_be_bytes();
        for j in 0..32 {
            bytes[i * 32 + j] = chunk[j];
        }
    }
    bytes
}

/// Decodes bytes back into fields.
///
/// Inverse of [`encode_fields_as_bytes`](crate::utils::conversion::fields_as_bytes::encode_fields_as_bytes).
///
/// Panics if the input length is not a multiple of 32 or if any chunk exceeds the BN254 field modulus. See
/// [`try_decode_fields_from_bytes`](crate::utils::conversion::fields_as_bytes::try_decode_fields_from_bytes)
/// for a non-panicking variant.
pub fn decode_fields_from_bytes<let N: u32>(bytes: BoundedVec<u8, N>) -> BoundedVec<Field, N / 32> {
    assert(bytes.len() % 32 == 0, "Input length must be a multiple of 32");
    try_decode_fields_from_bytes(bytes).expect(f"Value does not fit in field")
}

/// Decodes bytes back into fields, returning None on failure.
///
/// Inverse of
/// [`encode_fields_as_bytes`](crate::utils::conversion::fields_as_bytes::encode_fields_as_bytes).
/// Returns `Option::none()` if the input length is not a multiple of 32, or if any 32-byte chunk is `>=` the BN254
/// field modulus.
pub fn try_decode_fields_from_bytes<let N: u32>(bytes: BoundedVec<u8, N>) -> Option<BoundedVec<Field, N / 32>> {
    if bytes.len() % 32 == 0 {
        let num_chunks = bytes.len() / 32;
        let mut fields: BoundedVec<Field, N / 32> = BoundedVec::new();
        for i in 0..num_chunks {
            let maybe_field = try_decode_field_from_bytes(bytes, i * 32);
            if maybe_field.is_some() {
                fields.push(maybe_field.unwrap());
            }
        }
        if fields.len() == num_chunks {
            Option::some(fields)
        } else {
            Option::none()
        }
    } else {
        Option::none()
    }
}

fn try_decode_field_from_bytes<let N: u32>(bytes: BoundedVec<u8, N>, offset: u32) -> Option<Field> {
    // Field arithmetic silently wraps values >= the modulus, so we compare each chunk against the modulus
    // byte-by-byte (big-endian) while building `field`. cmp: 0 = equal so far, 1 = less than modulus, 2 = exceeds.
    let p = std::field::modulus_be_bytes();
    let mut field = 0;
    let mut cmp: u8 = 0;
    for j in 0..32 {
        let byte = bytes.get(offset + j);
        field = field * 256 + byte as Field;
        if cmp == 0 {
            if byte < p[j] {
                cmp = 1;
            } else if byte > p[j] {
                cmp = 2;
            }
        }
    }

    if cmp == 1 {
        Option::some(field)
    } else {
        Option::none()
    }
}

/// Decodes fields from bytes encoded as fields, or returns None.
///
/// Inverse of [`encode_fields_as_bytes`](crate::utils::conversion::fields_as_bytes::encode_fields_as_bytes) followed by
/// [`encode_bytes_as_fields`](crate::utils::conversion::bytes_as_fields::encode_bytes_as_fields). It returns the same
/// as [`decode_bytes_from_fields`](crate::utils::conversion::bytes_as_fields::decode_bytes_from_fields) followed by
/// [`try_decode_fields_from_bytes`](crate::utils::conversion::fields_as_bytes::try_decode_fields_from_bytes), but is
/// much faster, as it never handles the bytes one by one.
///
/// Fails if `bytes` encodes fewer bytes than its length, or if any of the fields that encode them does not fit in 31
/// bytes.
pub(crate) unconstrained fn try_decode_fields_from_bytes_as_fields<let N: u32>(
    bytes: BytesAsFields<N>,
) -> Option<BoundedVec<Field, N * 31 / 32>> {
    let len = bytes.num_bytes;
    let encoded_len = N * 31;
    assert(len <= encoded_len, f"length {len} exceeds the {encoded_len} byte(s) that {N} field(s) encode");
    for i in 0..(len + 30) / 31 {
        assert(bytes.fields[i].lt(TWO_POW_248), f"field {i} does not fit in 31 bytes");
    }

    if len % 32 == 0 {
        let num_chunks = len / 32;
        let mut fields: BoundedVec<Field, N * 31 / 32> = BoundedVec::new();
        for i in 0..num_chunks {
            let maybe_field = try_decode_field_from_bytes_as_fields(bytes.fields, i * 32);
            if maybe_field.is_some() {
                fields.push(maybe_field.unwrap());
            }
        }
        if fields.len() == num_chunks {
            Option::some(fields)
        } else {
            Option::none()
        }
    } else {
        Option::none()
    }
}

unconstrained fn try_decode_field_from_bytes_as_fields<let N: u32>(
    bytes_as_fields: [Field; N],
    offset: u32,
) -> Option<Field> {
    // Each encoded field holds 31 bytes, so the 32 bytes we read always start in one and end in the next.
    let index = offset / 31;
    let num_low_bytes = offset % 31 + 1;
    let num_high_bytes = 32 - num_low_bytes;

    let (_, high) = split_at_byte(bytes_as_fields[index], num_high_bytes);
    let (low, _) = split_at_byte(bytes_as_fields[index + 1], 31 - num_low_bytes);
    let field = high * POWERS_OF_256[num_low_bytes] + low;

    // Field arithmetic silently wraps values >= the modulus, which subtracts the modulus between one and five times.
    // Since the modulus is odd, none of those multiples is divisible by 256, so the value has wrapped if and only if
    // its low bytes are no longer the ones we added.
    let (_, low_after_addition) = split_at_byte(field, num_low_bytes);
    if low_after_addition == low {
        Option::some(field)
    } else {
        Option::none()
    }
}

global POWERS_OF_256: [Field; 32] = comptime {
    let mut powers = [1; 32];
    for i in 1..32 {
        powers[i] = powers[i - 1] * 256;
    }
    powers
};

/// Splits the big-endian bytes of `value` in two.
///
/// Returns the bytes before its last `num_low_bytes` bytes, and those last bytes.
///
/// `num_low_bytes` must be at most 31.
unconstrained fn split_at_byte(value: Field, num_low_bytes: u32) -> (Field, Field) {
    // Integers have at most 128 bits, so we split the 16-byte half that `num_low_bytes` falls in.
    let (low_half, high_half) = decompose(value);
    if num_low_bytes < 16 {
        let divisor = POWERS_OF_256[num_low_bytes] as u128;
        let low_half_as_u128 = low_half as u128;
        (
            high_half * POWERS_OF_256[16 - num_low_bytes] + (low_half_as_u128 / divisor) as Field,
            (low_half_as_u128 % divisor) as Field,
        )
    } else {
        let divisor = POWERS_OF_256[num_low_bytes - 16] as u128;
        let high_half_as_u128 = high_half as u128;
        ((high_half_as_u128 / divisor) as Field, (high_half_as_u128 % divisor) as Field * POWERS_OF_256[16] + low_half)
    }
}

mod tests {
    use crate::utils::{
        array::subarray,
        conversion::bytes_as_fields::{BytesAsFields, encode_bytes_as_fields},
        math::TWO_POW_248,
    };
    use super::{
        decode_fields_from_bytes, encode_fields_as_bytes, split_at_byte, try_decode_fields_from_bytes,
        try_decode_fields_from_bytes_as_fields,
    };

    /// Decodes 31 fields, all zero but the one at `position`.
    ///
    /// The bytes of that field are `chunk`. The 31 positions split them between two encoded fields in each of the 31
    /// possible ways.
    unconstrained fn decode_with_chunk_at(position: u32, chunk: [u8; 32]) -> Option<BoundedVec<Field, 31>> {
        // The 31 * 32 bytes of the fields, which 32 fields of 31 bytes encode exactly
        let mut bytes = [0; 32 * 31];
        for i in 0..32 {
            bytes[position * 32 + i] = chunk[i];
        }
        try_decode_fields_from_bytes_as_fields(
            BytesAsFields { fields: encode_bytes_as_fields(bytes), num_bytes: 31 * 32 },
        )
    }

    #[test]
    unconstrained fn round_trips_fields(input: [Field; 3]) {
        let bytes = encode_fields_as_bytes(input);

        // In production the bytes fly through the system and arrive as a BoundedVec on the other end. 113 is an
        // arbitrary max length larger than the input length of 96.
        let bytes_bvec = BoundedVec::<_, 113>::from_array(bytes);
        let fields_back = try_decode_fields_from_bytes(bytes_bvec).unwrap();

        assert_eq(fields_back.len(), input.len());
        assert_eq(subarray(fields_back.storage(), 0), input);
    }

    #[test]
    unconstrained fn try_decode_returns_none_on_length_not_multiple_of_32() {
        let input = BoundedVec::<_, 64>::from_parts([0 as u8; 64], 33);
        assert(try_decode_fields_from_bytes(input).is_none());
    }

    #[test]
    unconstrained fn try_decode_accepts_max_field() {
        // -1 in field arithmetic wraps to `modulus - 1`, the largest valid field value.
        let max_field_as_bytes: [u8; 32] = (-1).to_be_bytes();
        let input = BoundedVec::<_, 32>::from_array(max_field_as_bytes);

        let fields = try_decode_fields_from_bytes(input).unwrap();

        assert_eq(fields.get(0), -1);
    }

    // Verifies the overflow check: take the max allowed value, bump a random byte, feed it in.
    #[test]
    unconstrained fn try_decode_returns_none_on_chunk_above_modulus(random_value: u8) {
        let index_of_byte_to_bump = random_value % 32;
        let max_field_value_as_bytes: [u8; 32] = (-1).to_be_bytes();
        let byte_to_bump = max_field_value_as_bytes[index_of_byte_to_bump as u32];

        // Skip if the selected byte is already 255. Acceptable under fuzz testing.
        if byte_to_bump != 255 {
            let mut input = BoundedVec::<_, 32>::from_array(max_field_value_as_bytes);
            input.set(index_of_byte_to_bump as u32, byte_to_bump + 1);

            assert(try_decode_fields_from_bytes(input).is_none());
        }
    }

    #[test]
    unconstrained fn try_decode_returns_none_on_chunk_equal_to_modulus() {
        // The field modulus itself is not a valid field value (it wraps to 0).
        let p: [u8; 32] = std::field::modulus_be_bytes().as_array();
        let input = BoundedVec::<u8, 32>::from_array(p);
        assert(try_decode_fields_from_bytes(input).is_none());
    }

    #[test(should_fail_with = "Input length must be a multiple of 32")]
    unconstrained fn decode_asserts_length_multiple_of_32() {
        let input = BoundedVec::<_, 143>::from_array([
            1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29,
            30, 31, 32, 33,
        ]);
        let _fields = decode_fields_from_bytes(input);
    }

    #[test(should_fail_with = "Value does not fit in field")]
    unconstrained fn decode_panics_on_chunk_above_modulus(random_value: u8) {
        let index_of_byte_to_bump = random_value % 32;
        let max_field_value_as_bytes: [u8; 32] = (-1).to_be_bytes();
        let byte_to_bump = max_field_value_as_bytes[index_of_byte_to_bump as u32];

        if byte_to_bump != 255 {
            let mut input = BoundedVec::<_, 32>::from_array(max_field_value_as_bytes);
            input.set(index_of_byte_to_bump as u32, byte_to_bump + 1);
            let _fields = decode_fields_from_bytes(input);
        }
    }

    // Each 32-byte field starts one byte further into a 31-byte chunk than the one before it, so 32 fields start at
    // every position of a chunk, and the last one starts at the first position again.
    #[test]
    unconstrained fn bytes_as_fields_round_trip_fields_at_every_offset(input: [Field; 32]) {
        // The 32 * 32 bytes of the fields, padded to the 34 fields of 31 bytes that encode them
        let encoded = encode_bytes_as_fields(encode_fields_as_bytes(input).concat([0; 34 * 31 - 32 * 32]));

        let fields_back =
            try_decode_fields_from_bytes_as_fields(BytesAsFields { fields: encoded, num_bytes: 32 * 32 }).unwrap();

        assert_eq(fields_back, BoundedVec::from_array(input));
    }

    #[test]
    unconstrained fn try_decode_from_bytes_as_fields_returns_no_fields_for_no_bytes() {
        assert_eq(
            try_decode_fields_from_bytes_as_fields(BytesAsFields { fields: [0; 2], num_bytes: 0 }).unwrap().len(),
            0,
        );
    }

    #[test]
    unconstrained fn try_decode_from_bytes_as_fields_ignores_bytes_past_the_length() {
        let encoded = encode_bytes_as_fields(encode_fields_as_bytes([5, 42]).concat([255; 29]));

        let fields = try_decode_fields_from_bytes_as_fields(BytesAsFields { fields: encoded, num_bytes: 32 }).unwrap();

        assert_eq(fields, BoundedVec::from_array([5]));
    }

    #[test]
    unconstrained fn try_decode_from_bytes_as_fields_returns_none_on_length_not_multiple_of_32() {
        assert(try_decode_fields_from_bytes_as_fields(BytesAsFields { fields: [0; 3], num_bytes: 31 }).is_none());
        assert(try_decode_fields_from_bytes_as_fields(BytesAsFields { fields: [0; 3], num_bytes: 33 }).is_none());
    }

    #[test(should_fail_with = "length 64 exceeds the 62 byte(s) that 2 field(s) encode")]
    unconstrained fn try_decode_from_bytes_as_fields_fails_on_length_past_the_encoded_bytes() {
        let _ = try_decode_fields_from_bytes_as_fields(BytesAsFields { fields: [0; 2], num_bytes: 64 });
    }

    #[test]
    unconstrained fn try_decode_from_bytes_as_fields_accepts_fields_of_31_bytes() {
        let bytes = BytesAsFields { fields: [0, TWO_POW_248 - 1], num_bytes: 32 };

        assert_eq(try_decode_fields_from_bytes_as_fields(bytes).unwrap(), BoundedVec::from_array([255]));
    }

    #[test(should_fail_with = "field 1 does not fit in 31 bytes")]
    unconstrained fn try_decode_from_bytes_as_fields_fails_on_field_that_does_not_fit_in_31_bytes() {
        let _ = try_decode_fields_from_bytes_as_fields(BytesAsFields { fields: [0, TWO_POW_248], num_bytes: 32 });
    }

    #[test]
    unconstrained fn try_decode_from_bytes_as_fields_accepts_max_field_at_every_offset() {
        let max_field: [u8; 32] = (-1).to_be_bytes();

        for position in 0..31 {
            assert_eq(decode_with_chunk_at(position, max_field).unwrap().get(position), -1);
        }
    }

    #[test]
    unconstrained fn try_decode_from_bytes_as_fields_returns_none_on_chunk_equal_to_modulus_at_every_offset() {
        let modulus: [u8; 32] = std::field::modulus_be_bytes().as_array();

        for position in 0..31 {
            assert(decode_with_chunk_at(position, modulus).is_none());
        }
    }

    #[test]
    unconstrained fn try_decode_from_bytes_as_fields_returns_none_on_chunk_above_modulus_at_every_offset() {
        for position in 0..31 {
            assert(decode_with_chunk_at(position, [255; 32]).is_none());
        }
    }

    #[test]
    unconstrained fn split_at_byte_splits_at_every_position() {
        // The bytes 1, 2, ..., 31
        let mut value = 0;
        for byte in 1..32 {
            value = value * 256 + byte as Field;
        }

        for num_low_bytes in 0..32 {
            let mut expected_high = 0;
            let mut expected_low = 0;
            for byte in 1..32 {
                if byte <= 31 - num_low_bytes {
                    expected_high = expected_high * 256 + byte as Field;
                } else {
                    expected_low = expected_low * 256 + byte as Field;
                }
            }
            assert_eq(split_at_byte(value, num_low_bytes), (expected_high, expected_low));
        }
    }

    #[test]
    unconstrained fn split_at_byte_splits_the_largest_field() {
        let (high, low) = split_at_byte(-1, 31);
        assert_eq(high * 2.pow_32(248) + low, -1);
        // The modulus starts with the byte 0x30
        assert_eq(high, 0x30);
    }
}
