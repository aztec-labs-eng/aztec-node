// GENERATED FILE - DO NOT EDIT. RUN `yarn generate` or `yarn generate:data`
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { FunctionSelector } from '@aztec-labs/stdlib/abi';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

export const standardContractNames = [
  'AuthRegistry',
  'MultiCallEntrypoint',
  'PublicChecks',
  'HandshakeRegistry',
  'PostQuantumPublicKeyRegistry',
] as const;

export type StandardContractName = (typeof standardContractNames)[number];

/**
 * The version of a standard contract that no stable release has shipped. The others are named after the first that
 * did.
 */
export const UNSTABLE_VERSION = 'unstable';

/** A value for every version of each standard contract, from the oldest to the latest. */
export type ByStandardContractVersion<T> = Record<StandardContractName, Record<string, T>>;

export const StandardContractSalt = {
  AuthRegistry: { '6.0.0': new Fr(1) },
  MultiCallEntrypoint: { '6.0.0': new Fr(1) },
  PublicChecks: { '6.0.0': new Fr(1) },
  HandshakeRegistry: { '6.0.0': new Fr(1), unstable: new Fr(1) },
  PostQuantumPublicKeyRegistry: { unstable: new Fr(1) },
} satisfies ByStandardContractVersion<Fr>;

export const StandardContractAddress = {
  AuthRegistry: {
    '6.0.0': AztecAddress.fromStringUnsafe('0x120bf1fe8c548704113679844f28f54b787aafad438bd90f20654f8ffef65e83'),
  },
  MultiCallEntrypoint: {
    '6.0.0': AztecAddress.fromStringUnsafe('0x2d464e835406c6057bf147843d1541e0b338a13f8fedd5cba697629172dd8105'),
  },
  PublicChecks: {
    '6.0.0': AztecAddress.fromStringUnsafe('0x2097f8b30eed69e12abbb5107bcae325aa8b02ebf30a111d38f1ba89a15aa6a4'),
  },
  HandshakeRegistry: {
    '6.0.0': AztecAddress.fromStringUnsafe('0x20dfae8b5be70f13680b37dd346752517db43ebfc02bd5686fc11b3c5cba32b9'),
    unstable: AztecAddress.fromStringUnsafe('0x030886119b921db6d15ad12da6d299fcdb7ec9e2e7cc3d83943f6d71ab193ea7'),
  },
  PostQuantumPublicKeyRegistry: {
    unstable: AztecAddress.fromStringUnsafe('0x22c88c1829ecc00bccbfb8de8c7de0eec8fc4f2d802330be1fc160f3ee723152'),
  },
} satisfies ByStandardContractVersion<AztecAddress>;

/**
 * Address of the latest version of each standard contract, which is the one that contracts compiled with this
 * release's Aztec.nr call. It changes between releases.
 */
export const LatestStandardContractAddress: Record<StandardContractName, AztecAddress> = {
  AuthRegistry: StandardContractAddress.AuthRegistry['6.0.0'],
  MultiCallEntrypoint: StandardContractAddress.MultiCallEntrypoint['6.0.0'],
  PublicChecks: StandardContractAddress.PublicChecks['6.0.0'],
  HandshakeRegistry: StandardContractAddress.HandshakeRegistry['unstable'],
  PostQuantumPublicKeyRegistry: StandardContractAddress.PostQuantumPublicKeyRegistry['unstable'],
};

export const StandardContractClassId = {
  AuthRegistry: { '6.0.0': Fr.fromString('0x280746c6b1377b8ca1414d898b0c1e63b02fc20f42b89c2e84fed4a615084a71') },
  MultiCallEntrypoint: { '6.0.0': Fr.fromString('0x1f658f0f5874d1f073e85182e9fe96d3f6fcf5501ee05988eccb63b655213906') },
  PublicChecks: { '6.0.0': Fr.fromString('0x0bcfd8eb97de32bf835c2202ce8dbbb61db9820c267f4d43200341840590e8b9') },
  HandshakeRegistry: {
    '6.0.0': Fr.fromString('0x2169bdbbeb4bebbf99687e0683f6661028a16a1308bdf58ce0df0cb5c4bed15e'),
    unstable: Fr.fromString('0x173373c48e2671b73d11a5aaa2dfcb28df7f6b293816167e89d6e9fc53cf1148'),
  },
  PostQuantumPublicKeyRegistry: {
    unstable: Fr.fromString('0x2ce0fc6ba55793bdf21db0e2621a1d63cc959f39094eac74bdc718e86041858f'),
  },
} satisfies ByStandardContractVersion<Fr>;

export const StandardContractClassIdPreimage = {
  AuthRegistry: {
    '6.0.0': {
      artifactHash: Fr.fromString('0x1d5f899f6dad791d8f2591bed29f998f8ea07a6ec06f1781e4a8685f611c64ab'),
      privateFunctionsRoot: Fr.fromString('0x28b6c90e1c15060b3110a384b1a44abbae0b1a6e3a924e0e902a614c2e3e6340'),
      publicBytecodeCommitment: Fr.fromString('0x27a30af260dec2e28b9bd38cd5d5096b6acdd6724cc481df0a62fa2a3b18b543'),
    },
  },
  MultiCallEntrypoint: {
    '6.0.0': {
      artifactHash: Fr.fromString('0x2249a3ee1d367666b1904c9bc5acdb30f8d516961f6550a173e05cb1c1952404'),
      privateFunctionsRoot: Fr.fromString('0x241bdfca6b4a61f1bb835faea6be98736c3d95a4bc97e624324737baf3f1f150'),
      publicBytecodeCommitment: Fr.fromString('0x0ce4c618c3ed7f3a20410e618c06bb701e150af7fe28a3e92f68e7733809f33e'),
    },
  },
  PublicChecks: {
    '6.0.0': {
      artifactHash: Fr.fromString('0x0a1a6cb156224c1ff564f9f9c4a3d39ae2849b7243b794725d7957a24de5ee22'),
      privateFunctionsRoot: Fr.fromString('0x202860adb1b8975971eeaf571aaaa88a27f4035290d58532ae7d60b0dfaad54c'),
      publicBytecodeCommitment: Fr.fromString('0x24b3208d20769dfffffa03aa7c5a8d0def7cb568c70a36c6cdc41a09a5766dec'),
    },
  },
  HandshakeRegistry: {
    '6.0.0': {
      artifactHash: Fr.fromString('0x1024edfc0eecacb9ce01f429067cf65448c7aa8524e127b1f82f30226ec6796e'),
      privateFunctionsRoot: Fr.fromString('0x0b411cc64d47cc476c8526b3e31a10a6e83cb506d4a5150aeb538cb2d9cb9aa9'),
      publicBytecodeCommitment: Fr.fromString('0x0ce4c618c3ed7f3a20410e618c06bb701e150af7fe28a3e92f68e7733809f33e'),
    },
    unstable: {
      artifactHash: Fr.fromString('0x08d5ae22f3aceb3f6e9076adb1bf6001eef6521d3982211da1ec9c2288caf326'),
      privateFunctionsRoot: Fr.fromString('0x15898706de5cf66295e59739d4a0b0850d6ace7b1d4ac403d62a6b45f4151d03'),
      publicBytecodeCommitment: Fr.fromString('0x0ce4c618c3ed7f3a20410e618c06bb701e150af7fe28a3e92f68e7733809f33e'),
    },
  },
  PostQuantumPublicKeyRegistry: {
    unstable: {
      artifactHash: Fr.fromString('0x1547782bd780534d09c2894a8abaaaded8da7f254243be176d8d73f5749b46fd'),
      privateFunctionsRoot: Fr.fromString('0x1ed0244292ffa310cc34d9caeca1605fc084dfa51c27a21a16ec5342c89eb4e2'),
      publicBytecodeCommitment: Fr.fromString('0x0ce4c618c3ed7f3a20410e618c06bb701e150af7fe28a3e92f68e7733809f33e'),
    },
  },
} satisfies ByStandardContractVersion<{ artifactHash: Fr; privateFunctionsRoot: Fr; publicBytecodeCommitment: Fr }>;

export const StandardContractInitializationHash = {
  AuthRegistry: { '6.0.0': Fr.fromString('0x0000000000000000000000000000000000000000000000000000000000000000') },
  MultiCallEntrypoint: { '6.0.0': Fr.fromString('0x0000000000000000000000000000000000000000000000000000000000000000') },
  PublicChecks: { '6.0.0': Fr.fromString('0x0000000000000000000000000000000000000000000000000000000000000000') },
  HandshakeRegistry: {
    '6.0.0': Fr.fromString('0x0000000000000000000000000000000000000000000000000000000000000000'),
    unstable: Fr.fromString('0x0000000000000000000000000000000000000000000000000000000000000000'),
  },
  PostQuantumPublicKeyRegistry: {
    unstable: Fr.fromString('0x0000000000000000000000000000000000000000000000000000000000000000'),
  },
} satisfies ByStandardContractVersion<Fr>;

export const StandardContractPrivateFunctions = {
  AuthRegistry: {
    '6.0.0': [
      {
        selector: FunctionSelector.fromField(
          Fr.fromString('0x0000000000000000000000000000000000000000000000000000000079a3d418'),
        ),
        vkHash: Fr.fromString('0x2c5bff760477ed0d201deed7f27c858a91e9213b7a59a6fd0b85958bbfed2a8a'),
      },
    ],
  },
  MultiCallEntrypoint: {
    '6.0.0': [
      {
        selector: FunctionSelector.fromField(
          Fr.fromString('0x00000000000000000000000000000000000000000000000000000000f04908a9'),
        ),
        vkHash: Fr.fromString('0x0c04c4044098bea91ee0c96e9be57bdf70c2aa534b103442b1b387a64d50d51f'),
      },
    ],
  },
  PublicChecks: { '6.0.0': [] },
  HandshakeRegistry: {
    '6.0.0': [
      {
        selector: FunctionSelector.fromField(
          Fr.fromString('0x0000000000000000000000000000000000000000000000000000000019f8b409'),
        ),
        vkHash: Fr.fromString('0x2cf2d4aaa0274fd15bfa3e811760dd7ca85c12e1ab2074d6af59ddfd02bfc8a9'),
      },
      {
        selector: FunctionSelector.fromField(
          Fr.fromString('0x00000000000000000000000000000000000000000000000000000000db548fcf'),
        ),
        vkHash: Fr.fromString('0x24f22b54b6581bd92ece9073908b6fd0b33e799af095a24692ff4a1a0c3df3a3'),
      },
      {
        selector: FunctionSelector.fromField(
          Fr.fromString('0x00000000000000000000000000000000000000000000000000000000f1ff839b'),
        ),
        vkHash: Fr.fromString('0x178a8d87cb1d7a7319f8237377a82a8abbe568e139cf66dc7216976623ceb158'),
      },
    ],
    unstable: [
      {
        selector: FunctionSelector.fromField(
          Fr.fromString('0x0000000000000000000000000000000000000000000000000000000019f8b409'),
        ),
        vkHash: Fr.fromString('0x19d650f363553dd7672693ced2c6983e6551eb8bad4e4af4371ad68368d8a7b1'),
      },
      {
        selector: FunctionSelector.fromField(
          Fr.fromString('0x00000000000000000000000000000000000000000000000000000000261ae9f2'),
        ),
        vkHash: Fr.fromString('0x0f7bce3caf4208e4fab44ceae8dc56eda554b9c74b47cd9030f9154abce85291'),
      },
      {
        selector: FunctionSelector.fromField(
          Fr.fromString('0x00000000000000000000000000000000000000000000000000000000465efc88'),
        ),
        vkHash: Fr.fromString('0x28abaa7c710c927c549f1df3102ed1711c5345c9485fb6fa66ef6fb71e2a3714'),
      },
      {
        selector: FunctionSelector.fromField(
          Fr.fromString('0x00000000000000000000000000000000000000000000000000000000db548fcf'),
        ),
        vkHash: Fr.fromString('0x0b49304d3ff99d239a0ca67881d08ed8d53eca8d25ae2e61587dc63e99ca9d36'),
      },
    ],
  },
  PostQuantumPublicKeyRegistry: {
    unstable: [
      {
        selector: FunctionSelector.fromField(
          Fr.fromString('0x000000000000000000000000000000000000000000000000000000004ce4ec64'),
        ),
        vkHash: Fr.fromString('0x244f1f5b62ffce6d0a67807e7ba0126ce2b9f3f9d29ea5ae538690a81803fc1b'),
      },
    ],
  },
} satisfies ByStandardContractVersion<{ selector: FunctionSelector; vkHash: Fr }[]>;
