import { MAX_L1_TX_LIMIT } from '@aztec-labs/ethereum/l1-tx-utils';
import type { BundleTarget } from '@aztec-labs/ethereum/private-bundles';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { type Hex, type HttpTransport, RpcRequestError, createPublicClient, custom, fallback, numberToHex } from 'viem';

import type { PendingProposal } from './pending-proposal.js';

/** Code of the JSON-RPC error of a call that reverts. */
const REVERT_CODE = 3;

/** The proposal fails, or L1 does not have the block that it was going to follow any more. */
export class ProposalNotApplicableError extends Error {
  constructor(reason: string) {
    super(`The pending checkpoint proposal cannot be used: ${reason}`);
    this.name = 'ProposalNotApplicableError';
  }
}

type Call = { from?: Hex; to?: Hex; data?: Hex; gas?: Hex };

/**
 * Returns a client for the state that L1 would have right after a proposal, in the target block of a bundle that starts
 * with it. Only makes calls and estimates gas. Each of them simulates the proposal again, without its blobs. Any other
 * request fails, so that nobody mixes the two states. If the proposal does not work there, so does every request, with
 * a {@link ProposalNotApplicableError} as the cause.
 */
export function createClientAfterProposal(
  client: Pick<ViemPublicClient, 'request' | 'chain'>,
  proposal: Pick<PendingProposal, 'sender' | 'call'>,
  { number, timestamp, parent }: BundleTarget,
): ViemPublicClient {
  const { to, data, gasLimit, blobVersionedHashes } = proposal.call;
  const before = { from: proposal.sender.toString(), to, data, gas: numberToHex(gasLimit), blobVersionedHashes };

  const simulate = async (call: Call) => {
    const blockOverrides = { number: numberToHex(number), time: numberToHex(timestamp) };
    const [block] = await client.request({
      method: 'eth_simulateV1',
      params: [
        { blockStateCalls: [{ blockOverrides, calls: [before, call] }], validation: false },
        numberToHex(parent.number),
      ],
    });
    if (block?.parentHash !== parent.hash) {
      throw new ProposalNotApplicableError(`L1 block ${parent.number} was replaced`);
    }
    const [first, result] = block.calls;
    if (first?.status !== '0x1') {
      throw new ProposalNotApplicableError('it fails in the next block');
    }
    if (result?.status !== '0x1') {
      const error = {
        code: REVERT_CODE,
        message: 'execution reverted',
        data: result?.error?.data ?? result?.returnData,
      };
      // Without the call, which can be a whole proof.
      throw new RpcRequestError({ body: { method: 'eth_simulateV1' }, error, url: '' });
    }
    return result;
  };

  /** Raises the limit from what the call uses until it works, since a contract can want more gas than it uses. */
  const estimateGas = async (call: Call) => {
    const { gasUsed, maxUsedGas = gasUsed } = await simulate(call);
    const max = call.gas ? BigInt(call.gas) : MAX_L1_TX_LIMIT;
    for (let gas = (BigInt(maxUsedGas) * 64n) / 63n; gas < max; gas += gas / 10n) {
      try {
        await simulate({ ...call, gas: numberToHex(gas) });
        return numberToHex(gas);
      } catch (err) {
        if (!(err instanceof RpcRequestError) || err.code !== REVERT_CODE) {
          throw err;
        }
      }
    }
    return numberToHex(max);
  };

  const request = async ({ method, params }: { method: string; params: [Call, (Hex | string)?] }) => {
    const [{ from, to, data, gas }, block = 'latest'] = params;
    const call = { from, to, data, gas };
    if (block !== 'latest') {
      throw new Error(`Cannot read L1 block ${block} after a pending proposal`);
    }
    switch (method) {
      case 'eth_call':
        return (await simulate(call)).returnData;
      case 'eth_estimateGas':
        return await estimateGas(call);
      default:
        throw new Error(`Cannot use ${method} after a pending proposal`);
    }
  };
  // Has the type of the transport of the other clients, so that it can take their place.
  const transport: HttpTransport = opts => {
    const { config, request: send, value } = custom({ request }, { retryCount: 0 })(opts);
    return { config: { ...config, type: 'http' }, request: send, value };
  };
  return createPublicClient({
    chain: client.chain,
    transport: fallback([transport], { retryCount: 0 }),
    ccipRead: false,
  });
}
