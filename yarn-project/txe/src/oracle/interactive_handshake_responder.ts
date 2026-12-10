import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { ContractStore, ResolveCustomRequest, TaggingIndexReservation } from '@aztec-labs/pxe/server';
import {
  interactiveHandshakeMessageFromFields,
  parseInteractiveHandshakeRequest,
  recipientSignatureToFields,
  signInteractiveHandshake,
} from '@aztec-labs/standard-contracts/handshake-registry/interactive-handshake';
import type { FunctionCall } from '@aztec-labs/stdlib/abi';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

import type { TXEAccountStore } from '../utils/txe_account_store.js';

/**
 * Builds the `resolveCustomRequest` hook that a test opts in to with the `aztec_txe_setSignInteractiveHandshakes`
 * oracle.
 *
 * The hook answers the handshake registry's request for a recipient's signature of an interactive handshake as the
 * recipient's wallet would. It answers for any contract that sends the request, including a registry the test deploys
 * itself, and rejects requests of any other kind.
 */
export function makeResolveCustomRequestHook({
  accountStore,
  contractStore,
  reserveTaggingIndex,
  executeUtilityCall,
}: {
  accountStore: TXEAccountStore;
  contractStore: ContractStore;
  /** Reserves an index of `recipient`'s recipient-tsk stream in `contractAddress`. */
  reserveTaggingIndex: (args: {
    recipient: AztecAddress;
    contractAddress: AztecAddress;
  }) => Promise<TaggingIndexReservation>;
  /** Runs a utility function with access to the keys of the accounts in `scopes`, returning its return values. */
  executeUtilityCall: (call: FunctionCall, scopes: AztecAddress[]) => Promise<Fr[]>;
}): ResolveCustomRequest {
  return async request => {
    const parsed = parseInteractiveHandshakeRequest(request);
    const sharedSecret = Fr.random();

    const { index, expirationTimestamp } = await reserveTaggingIndex({
      recipient: parsed.recipient,
      contractAddress: parsed.registry,
    });
    const createInteractiveHandshakeMessage = await contractStore.getFunctionCall(
      'create_interactive_handshake_message',
      [parsed.recipient, sharedSecret, index, expirationTimestamp],
      parsed.registry,
      request.contractClassId,
    );
    const interactiveHandshakeMessage = interactiveHandshakeMessageFromFields(
      await executeUtilityCall(createInteractiveHandshakeMessage, [parsed.recipient]),
    );

    const recipientSignature = await signInteractiveHandshake(
      parsed,
      sharedSecret,
      interactiveHandshakeMessage,
      await accountStore.getAccount(parsed.recipient),
      await accountStore.getMasterMessageSigningSecretKey(parsed.recipient),
    );
    return recipientSignatureToFields(recipientSignature);
  };
}
