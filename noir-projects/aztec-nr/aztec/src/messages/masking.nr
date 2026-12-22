//! Masking of message fields with a secret shared with the recipient.
//!
//! Masking adds to each field of an array a mask derived from a secret and the field's index. Whatever the fields
//! are, the masked fields look uniformly random to anyone who does not know the secret, and whoever knows it recovers
//! the fields by subtracting the masks.
//!
//! A secret must mask a single array: masking two arrays with the same secret would reveal the differences between
//! their fields.

use crate::protocol::hash::poseidon2_hash_with_separator;

/// Domain separator for the masks that [`mask_fields`] derives from a masking secret.
pub(crate) global DOM_SEP__MASKING_SECRET_FIELD_MASK: u32 = 381020734;

/// Masks `fields` with `masking_secret`, which must mask no other array.
///
/// [`unmask_fields`] recovers `fields` with the same secret.
pub fn mask_fields<let N: u32>(fields: [Field; N], masking_secret: Field) -> [Field; N] {
    fields.mapi(|i, field| field + compute_field_mask(masking_secret, i))
}

/// Recovers the fields that [`mask_fields`] masked with `masking_secret`.
pub fn unmask_fields<let N: u32>(masked_fields: [Field; N], masking_secret: Field) -> [Field; N] {
    masked_fields.mapi(|i, masked_field| masked_field - compute_field_mask(masking_secret, i))
}

/// Computes the mask of the field at `index` of the fields that [`mask_fields`] masks with `masking_secret`.
fn compute_field_mask(masking_secret: Field, index: u32) -> Field {
    poseidon2_hash_with_separator(
        [masking_secret, index as Field],
        DOM_SEP__MASKING_SECRET_FIELD_MASK,
    )
}

pub(crate) mod test {
    use crate::utils::math::TWO_POW_248;
    use super::{mask_fields, unmask_fields};

    global FIELDS: [Field; 3] = [1, 2, 3];

    /// The secret the tests mask with.
    ///
    /// The tests' masks derive from it alone, so they pass or fail the same way on every run. If a change to how masks
    /// are derived makes [`assert_look_uniformly_random`] fail on them, as it can by chance for any secret, choose
    /// another one.
    global MASKING_SECRET: Field = 7;

    /// How many fields the tests mask.
    global MASKED_FIELDS_LEN: u32 = 256;

    /// Asserts that `fields` look uniformly random, rather than like fields that fit in 31 bytes, as those of a KEM
    /// ciphertext or of bytes packed into fields do.
    ///
    /// It fails if a quarter or more of them fit. A uniformly random field fits in 31 bytes with a probability of about
    /// 1 in 48, while a field masked with a mask that fits in 31 bytes, or not masked at all, fits with a probability
    /// of at least about 1 in 2. With fewer than about 30 fields, uniformly random ones fail too often for this to be
    /// reliable.
    pub(crate) fn assert_look_uniformly_random<let N: u32>(fields: [Field; N]) {
        let mut fields_that_fit = 0;
        for field in fields {
            if field.lt(TWO_POW_248) {
                fields_that_fit += 1;
            }
        }
        assert(fields_that_fit * 4 < N);
    }

    #[test]
    unconstrained fn unmasking_recovers_the_masked_fields() {
        assert_eq(unmask_fields(mask_fields(FIELDS, MASKING_SECRET), MASKING_SECRET), FIELDS);
    }

    #[test]
    unconstrained fn unmasking_with_another_secret_does_not_recover_the_masked_fields() {
        let unmasked = unmask_fields(mask_fields(FIELDS, MASKING_SECRET), MASKING_SECRET + 1);

        for i in 0..FIELDS.len() {
            assert(unmasked[i] != FIELDS[i]);
        }
    }

    // With a mask shared by several fields, the differences between those masked fields would reveal the differences
    // between the fields.
    #[test]
    unconstrained fn masks_each_field_differently() {
        let masked = mask_fields([0; MASKED_FIELDS_LEN], MASKING_SECRET);

        for i in 0..masked.len() {
            for j in 0..i {
                assert(masked[i] != masked[j]);
            }
        }
    }

    #[test]
    unconstrained fn masked_fields_that_fit_in_31_bytes_look_uniformly_random() {
        assert_look_uniformly_random(
            mask_fields(
                [0; MASKED_FIELDS_LEN].mapi(|i, _| i as Field),
                MASKING_SECRET,
            ),
        );
    }
}
