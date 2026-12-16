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
    unstable: AztecAddress.fromStringUnsafe('0x0ddf14cb32f17316e254b0b19e9ac4d5e8cacb00fd1f7e94d008e4523552be9b'),
  },
  PostQuantumPublicKeyRegistry: {
    unstable: AztecAddress.fromStringUnsafe('0x21927b480566a7cd39035c2833fd6d74bf6d3d28a4436e9e2933efe8495c3750'),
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
    unstable: Fr.fromString('0x1942e428748b2293e709bd9358d0b39ac67e3879eafbbc9bdf9160badf74ee4a'),
  },
  PostQuantumPublicKeyRegistry: {
    unstable: Fr.fromString('0x2bd5e20af29bf5461017b87c19836626e9342679d1390970f87c62f328fb157b'),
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
      artifactHash: Fr.fromString('0x013c827499062c5216b281e7f00f74a37f317b4d41b7c1590a0a3479e633c87b'),
      privateFunctionsRoot: Fr.fromString('0x15898706de5cf66295e59739d4a0b0850d6ace7b1d4ac403d62a6b45f4151d03'),
      publicBytecodeCommitment: Fr.fromString('0x0ce4c618c3ed7f3a20410e618c06bb701e150af7fe28a3e92f68e7733809f33e'),
    },
  },
  PostQuantumPublicKeyRegistry: {
    unstable: {
      artifactHash: Fr.fromString('0x00a1861216db3fe116a6de868264c0cf438431487d119819eaf0f58ea9d106b1'),
      privateFunctionsRoot: Fr.fromString('0x049f924d2ef131d364875fc0b5813f2ee10d1c8e19596c96841b0b859e011cac'),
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
        vkHash: Fr.fromString('0x07b6266b9580d7cd37e92d2a1e0d3db471fcb68c6b1efeb74e0a66c17b23b9c0'),
      },
    ],
  },
} satisfies ByStandardContractVersion<{ selector: FunctionSelector; vkHash: Fr }[]>;
