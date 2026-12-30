// Modified from yarn-project/oxide-lib/src/codec.ts, yarn-project/oxide-lib-tee/src/codec.ts,
// yarn-project/oxide-client/src/enclave_transport.ts, yarn-project/oxide-client/src/pinned_enclave.ts and
// yarn-project/oxide-client/src/fleet_signer.ts of Oxide. See NOTICE.md.
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { Buffer } from 'buffer';
import { z } from 'zod';

import { sealRequest } from './encryption.js';
import { EnclaveRejected, EnclaveUnavailable } from './errors.js';
import { frame, unframe } from './framing.js';
import {
  type EnclaveKeys,
  type PortalDomain,
  type WithdrawalFinalizationInput,
  type WithdrawalFinalizationOutput,
  attestationSchema,
  withdrawalFinalizationOutputSchema,
} from './types.js';

/** Says which enclave of a fleet a request is for. Without it, the router of the fleet chooses one. */
export const TEE_ID_HEADER = 'x-oxide-tee';
/** With which the router of a fleet says why no enclave got a request. */
export const ROUTER_ERROR_HEADER = 'x-oxide-router-error';

/** A POST to the URL of a fleet. */
export type EnclaveRequest = {
  readonly headers: Record<string, string>;
  readonly body: Buffer;
};

/** A request that only one enclave can read, which can be sent again as it is. */
export type SealedFinalization = EnclaveRequest & {
  /**
   * Returns what the enclave signed. It is not verified: see `verifyWithdrawalFinalization`.
   * @throws EnclaveRejected if the enclave refused the request.
   * @throws EnclaveUnavailable if the response is not of the enclave.
   */
  readonly openResponse: (body: Buffer) => Promise<WithdrawalFinalizationOutput>;
};

const responseSchema = z.union([
  z.object({ ok: z.literal(true), ciphertext: z.string() }),
  z.object({ ok: z.literal(true), result: z.unknown() }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);

/** Most characters of an error of an enclave or a fleet to keep. They can choose any text. */
const MAX_ERROR_LENGTH = 200;

/** Returns the request for the keys of any enclave of a fleet. */
export function buildAttestationRequest(): EnclaveRequest {
  return toRequest({ method: 'getAttestation' });
}

/**
 * Returns the keys in the response to {@link buildAttestationRequest}. **Nothing proves that they are of an enclave**
 * until they are compared with the ones in the registry.
 * @throws EnclaveUnavailable if there are none.
 */
export function decodeAttestationResponse(body: Buffer): EnclaveKeys {
  const response = decodeResponse(unframe(body));
  const { data } = attestationSchema.safeParse('result' in response ? response.result : undefined);
  if (!data) {
    throw new EnclaveUnavailable(describeResponse(response, 'The fleet did not return an attestation'));
  }
  return data;
}

/**
 * Encrypts the request to sign the finalization of a withdrawal to an enclave.
 * @param enclave - It has to be registered. Its address says to the router where to send the request.
 */
export async function sealWithdrawalFinalization(
  enclave: { readonly address: EthAddress; readonly keys: EnclaveKeys },
  { l1Portal, l2Token, teeRegistry }: PortalDomain,
  input: WithdrawalFinalizationInput,
): Promise<SealedFinalization> {
  const link = { l1Portal, l2Token, teeRegistry };
  const plaintext = jsonStringify({ method: 'signWithdrawalFinalization', params: input, link });
  const encryptionKey = { x: enclave.keys.encPubKeyX, y: enclave.keys.encPubKeyY };
  const { payload, openResponse } = await sealRequest(encryptionKey, Buffer.from(plaintext, 'utf8'));
  const { headers, body } = toRequest({ method: 'encrypted', payload: payload.toString('base64') });
  return {
    headers: { ...headers, [TEE_ID_HEADER]: enclave.address.toString() },
    body,
    openResponse: async reply => {
      const outer = decodeResponse(unframe(reply));
      if (!('ciphertext' in outer)) {
        throw new EnclaveUnavailable(describeResponse(outer, 'The fleet did not return a response of the enclave'));
      }
      let plaintext;
      try {
        plaintext = await openResponse(Buffer.from(outer.ciphertext, 'base64'));
      } catch {
        throw new EnclaveUnavailable('The response is not of the enclave');
      }
      return parseFinalization(plaintext.toString('utf8'));
    },
  };
}

/**
 * Returns what to do after a request for an enclave failed: `resend` it as it is, `repin` to try with another enclave,
 * or `stop`, since a fleet without enclaves needs minutes to have one again.
 * @param routerError - Value of {@link ROUTER_ERROR_HEADER}, if there was a response with it.
 * @param isResent - Whether it was sent to that enclave before.
 */
export function getStepAfterFailure(routerError: string | null, isResent: boolean): 'resend' | 'repin' | 'stop' {
  if (routerError === 'no-tee-routable') {
    return 'stop';
  }
  return routerError === 'tee-unknown' || isResent ? 'repin' : 'resend';
}

/** Reads a response that only the enclave can have written, so the same request would get it again. */
function parseFinalization(json: string): WithdrawalFinalizationOutput {
  let response;
  try {
    response = decodeResponse(json);
  } catch (err) {
    throw new EnclaveRejected('The response of the enclave is not valid', { cause: err });
  }
  const { data } = withdrawalFinalizationOutputSchema.safeParse('result' in response ? response.result : undefined);
  if (!data) {
    throw new EnclaveRejected(describeResponse(response, 'The enclave did not sign the withdrawal'));
  }
  return data;
}

function decodeResponse(json: string): z.infer<typeof responseSchema> {
  try {
    return responseSchema.parse(JSON.parse(json));
  } catch (err) {
    throw new EnclaveUnavailable('The response is not valid', { cause: err });
  }
}

function describeResponse(response: z.infer<typeof responseSchema>, message: string): string {
  return response.ok ? message : `${message}: ${response.error.slice(0, MAX_ERROR_LENGTH)}`;
}

function toRequest(message: object): EnclaveRequest {
  return { headers: { 'content-type': 'application/octet-stream' }, body: frame(jsonStringify(message)) };
}
