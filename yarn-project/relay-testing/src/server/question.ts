import { RELAY_RESOLVER_ABI } from '@aztec-labs/relay-lib';
import type { Buffer } from 'buffer';
import { type Hex, decodeAbiParameters, isHex, size, slice, toFunctionSelector } from 'viem';
import { z } from 'zod';

const [RESOLVE_FUNCTION] = RELAY_RESOLVER_ABI;
const RESOLVE_SELECTOR = toFunctionSelector(RESOLVE_FUNCTION);

/** The payload and the context. The rest is a list of any length whose elements can all point to the same data. */
const [PAYLOAD_ABI, CONTEXT_ABI] = RESOLVE_FUNCTION.inputs;

/** Length of the arguments of the call of a question, without the answer. */
const FIXED_ARGS_LENGTH = 3 * 32;

const HexSchema = z.custom<Hex>(value => isHex(value) && value.length % 2 === 0);

/** What a relayer sends to the server at the URL of a request. */
const ServerRequestSchema = z.object({
  version: z.literal(1),
  payload: z.object({ fixedArgs: HexSchema }),
  context: z.object({ relayRequestId: HexSchema.refine(value => size(value) === 32) }),
});

/** What a relayer sends to the gateway of a resolver, as in ERC-3668. */
const GatewayRequestSchema = z.object({ data: HexSchema, sender: HexSchema });

/** The question of a relay request. */
export type Question = { requestId: Hex; question: Hex };

/** Reads the question in the body of a request to the server. Returns undefined if there is none. */
export function parseQuestion(body: Buffer): Question | undefined {
  try {
    const json: unknown = JSON.parse(body.toString('utf8'));
    const { data: gatewayRequest } = GatewayRequestSchema.safeParse(json);
    const { payload, context } = gatewayRequest
      ? decodeResolverCall(gatewayRequest.data)
      : ServerRequestSchema.parse(json);
    if (size(payload.fixedArgs) !== FIXED_ARGS_LENGTH) {
      return undefined;
    }
    return { requestId: context.relayRequestId, question: slice(payload.fixedArgs, 0, 32) };
  } catch {
    // The errors quote what the client sent.
    return undefined;
  }
}

function decodeResolverCall(calldata: Hex) {
  if (slice(calldata, 0, 4) !== RESOLVE_SELECTOR) {
    throw new Error('Not a call to a resolver');
  }
  const [payload, context] = decodeAbiParameters([PAYLOAD_ABI, CONTEXT_ABI], slice(calldata, 4));
  return { payload, context };
}
