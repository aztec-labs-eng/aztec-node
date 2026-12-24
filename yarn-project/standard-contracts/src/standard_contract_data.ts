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
    unstable: AztecAddress.fromStringUnsafe('0x1e8b899c734454fc725dfab1711d2823dcc3369287a6973733d56b2fd2a09414'),
  },
  PostQuantumPublicKeyRegistry: {
    unstable: AztecAddress.fromStringUnsafe('0x29b43a7d21b54043f014f866e7f86b9e4d27b02e7d026b0bc2a026fe9dcf6fba'),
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
    unstable: Fr.fromString('0x0e7c6cf36151a8a0e53be646c5f3f019d8b8ef5974beb69d07845e0e46fd23d7'),
  },
  PostQuantumPublicKeyRegistry: {
    unstable: Fr.fromString('0x27120724df0d186112205061dca058886a00b5e39d7bc5f928b0d467b3a240ad'),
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
      artifactHash: Fr.fromString('0x230617e902e910f3aa986df0dcb3d2ff1b5f8bbdd5ce765e6cd070911815c469'),
      privateFunctionsRoot: Fr.fromString('0x003c1f85bffa3c8817e4c36506c370867f2205158951b9234818766efb83e2ea'),
      publicBytecodeCommitment: Fr.fromString('0x0ce4c618c3ed7f3a20410e618c06bb701e150af7fe28a3e92f68e7733809f33e'),
    },
  },
  PostQuantumPublicKeyRegistry: {
    unstable: {
      artifactHash: Fr.fromString('0x062301f2d60708338d69d9aab5ef6218eea5693e8f0c4eb0e04baa8ba27541a4'),
      privateFunctionsRoot: Fr.fromString('0x091a5d02cd1e355bb4a012f4c6bd4e99200a5823297dfdcc2fda51b6f06b5227'),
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
        vkHash: Fr.fromString('0x1f1298acce4b995baa62ddeedbfe917210adfd0ceb743c926d4a53015ea70ecb'),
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
        vkHash: Fr.fromString('0x16cd4c85a448de632c513dcd72b379aa22f2aeb85c6324ed245c506b6f7a4be9'),
      },
      {
        selector: FunctionSelector.fromField(
          Fr.fromString('0x00000000000000000000000000000000000000000000000000000000db548fcf'),
        ),
        vkHash: Fr.fromString('0x0a48068ca3bb855faa2a3715317c98b1468ef53ea08392be4872f384156ff1ac'),
      },
    ],
  },
  PostQuantumPublicKeyRegistry: {
    unstable: [
      {
        selector: FunctionSelector.fromField(
          Fr.fromString('0x0000000000000000000000000000000000000000000000000000000093dc8123'),
        ),
        vkHash: Fr.fromString('0x126d2cabeb245d41fe9d7075a7f7f157850b7184f288b20fe12568d6cc248d2f'),
      },
    ],
  },
} satisfies ByStandardContractVersion<{ selector: FunctionSelector; vkHash: Fr }[]>;
