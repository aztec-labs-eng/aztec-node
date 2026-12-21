import { LatestStandardContractAddress } from '@aztec-labs/standard-contracts/data';
import { type ABIParameterVisibility, type FunctionAbi, FunctionType } from '@aztec-labs/stdlib/abi';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { KemPublicKey, P521PublicKey, type PostQuantumPublicKey } from '@aztec-labs/stdlib/keys';
import type { TxProfileResult } from '@aztec-labs/stdlib/tx';

import { ContractFunctionInteraction } from '../contract/contract_function_interaction.js';
import type {
  InteractionWaitOptions,
  ProfileInteractionOptions,
  SendInteractionOptions,
  SendInteractionOptionsWithoutWait,
  SendReturn,
  SimulateInteractionOptions,
  SimulationResult,
  TxSendResultMined,
} from '../contract/interaction_options.js';
import type { Wallet } from '../wallet/index.js';

/**
 * Interaction that registers an account's post-quantum public key in the standard post-quantum public key registry.
 *
 * An account can register a key only once in each registry, so the interaction is always sent from the account whose
 * key it is. Derive an account's key with `derivePostQuantumKeyPair`.
 */
export class RegisterPostQuantumPublicKeyInteraction extends ContractFunctionInteraction {
  /**
   * Creates the interaction that registers `publicKey` as the post-quantum public key of `account`.
   * @param wallet - The wallet that sends the interaction.
   * @param account - The account whose key it is, which sends the interaction.
   * @param publicKey - The account's post-quantum public key.
   * @param registry - The version of the registry to register the key in, one of the addresses in
   * `StandardContractAddress.PostQuantumPublicKeyRegistry`. Senders find the key only in the version that their
   * contracts read, which is the one of the Aztec.nr release they were compiled with. Defaults to the version that
   * contracts compiled with this release read.
   */
  constructor(
    wallet: Wallet,
    private readonly account: AztecAddress,
    publicKey: PostQuantumPublicKey,
    registry: AztecAddress = LatestStandardContractAddress.PostQuantumPublicKeyRegistry,
  ) {
    super(wallet, registry, getRegisterAbi(), [
      {
        // eslint-disable-next-line camelcase
        kem_public_key: { fields: publicKey.kemPublicKey.toFields() },
        // eslint-disable-next-line camelcase
        p521_public_key: { fields: publicKey.p521PublicKey.toFields() },
      },
    ]);
  }

  /**
   * Simulates the registration from the account whose key it is.
   * @param options - The simulation options, without `from`, which is always the account.
   */
  public override simulate(
    options: Omit<SimulateInteractionOptions, 'from'> = {} as Omit<SimulateInteractionOptions, 'from'>,
  ): Promise<SimulationResult> {
    return super.simulate({ ...options, from: this.account } as SimulateInteractionOptions);
  }

  /**
   * Profiles the registration from the account whose key it is.
   * @param options - The profiling options, without `from`, which is always the account.
   */
  public override profile(
    options: Omit<ProfileInteractionOptions, 'from'> = { profileMode: 'gates' },
  ): Promise<TxProfileResult> {
    return super.profile({ ...options, from: this.account });
  }

  /**
   * Sends the registration from the account whose key it is.
   * @param options - The send options, without `from`, which is always the account.
   */
  public override send(options?: Omit<SendInteractionOptionsWithoutWait, 'from'>): Promise<TxSendResultMined>;
  // Generic overload for explicit wait values
  // eslint-disable-next-line jsdoc/require-jsdoc
  public override send<W extends InteractionWaitOptions>(
    options?: Omit<SendInteractionOptions<W>, 'from'>,
  ): Promise<SendReturn<W>>;
  // eslint-disable-next-line jsdoc/require-jsdoc
  public override send(
    options?: Omit<SendInteractionOptions<InteractionWaitOptions>, 'from'>,
  ): Promise<SendReturn<InteractionWaitOptions>> {
    return super.send({ ...options, from: this.account });
  }
}

/** ABI of the registry's `register` function, written out so that this module does not load the registry's artifact. */
function getRegisterAbi(): FunctionAbi {
  return {
    name: 'register',
    isInitializer: false,
    functionType: FunctionType.PRIVATE,
    isOnlySelf: false,
    isStatic: false,
    parameters: [
      {
        name: 'public_key',
        type: {
          kind: 'struct',
          path: 'aztec::keys::post_quantum::PostQuantumPublicKey',
          fields: [
            {
              name: 'kem_public_key',
              type: {
                kind: 'struct',
                path: 'aztec::keys::post_quantum::mlkem768::KemPublicKey',
                fields: [
                  {
                    name: 'fields',
                    type: { kind: 'array', length: KemPublicKey.SIZE_IN_FIELDS, type: { kind: 'field' } },
                  },
                ],
              },
            },
            {
              name: 'p521_public_key',
              type: {
                kind: 'struct',
                path: 'aztec::keys::post_quantum::p521::P521PublicKey',
                fields: [
                  {
                    name: 'fields',
                    type: { kind: 'array', length: P521PublicKey.SIZE_IN_FIELDS, type: { kind: 'field' } },
                  },
                ],
              },
            },
          ],
        },
        visibility: 'private' as ABIParameterVisibility,
      },
    ],
    errorTypes: {},
  };
}
