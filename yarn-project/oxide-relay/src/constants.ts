// Modified from yarn-project/oxide-lib-tee/src/oxide_constants.gen.ts of Oxide. See NOTICE.md.

/** First byte of what an enclave signs to finalize a withdrawal. */
export const TEE_SIG_DOMAIN_WITHDRAWAL_FINALIZED = 2;

/** Hash of the secret of the messages that Oxide sends to L2. The secret is zero, and public. */
export const PORTAL_CONSTANT_SECRET_HASH = 0x1f8eff65d91ed781c2e7a28a2ff99b7f7506b7293121b5ffcf3cd339c84d2250n;
/** Recipient on L2 of the messages with which a registry announces its enclaves. No contract has this address. */
export const TEE_REGISTRY_L2_RECIPIENT = 0x51394c8803771853ce44a49dcb2aff8e9d9d5aada7cbc786473ad8e957d6f3n;

/** Tags of the private logs of an operation that this package reads, before they are siloed. */
export const TEE_METADATA_DA_TAG = 0x453ff5b333f498780c42037544b6a0a4561886207890e10106952b2b868ac9n;
export const TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG = 0xcb3d7f234efeab2a65548e05b7f10c29a4f8896cc19f8699382c673308a059n;
