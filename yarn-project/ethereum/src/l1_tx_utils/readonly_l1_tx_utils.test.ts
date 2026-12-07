import { createLogger } from '@aztec-labs/foundation/log';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { type HttpTransport, createPublicClient, fallback, http, toHex } from 'viem';
import { foundry } from 'viem/chains';

import type { L1TxUtilsConfig } from './config.js';
import { MIN_BLOB_REPLACEMENT_BUMP_PERCENTAGE, MIN_REPLACEMENT_BUMP_PERCENTAGE, WEI_CONST } from './constants.js';
import { ReadOnlyL1TxUtils } from './readonly_l1_tx_utils.js';
import { L1ReplacementFeeCapError } from './types.js';

/** A single simulated call as an L1 node reports it over eth_simulateV1. */
type RpcCallResult = { gasUsed: bigint; maxUsedGas?: `0x${string}`; returnData: `0x${string}` };

const logger = createLogger('ethereum:test:readonly-l1-utils');
const jsonResponse = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

/** A real viem client whose only mocked part is the HTTP transport, so RPC formatting runs for real. */
const makeUtils = (
  fetchFn: (url: string, init: RequestInit) => Promise<Response>,
  config?: Partial<L1TxUtilsConfig>,
) => {
  const transports: HttpTransport[] = [http('http://l1.test', { fetchFn: fetchFn as typeof fetch })];
  const client = createPublicClient({ chain: foundry, transport: fallback(transports) });
  return new ReadOnlyL1TxUtils(client, logger, new DateProvider(), config);
};

describe('ReadOnlyL1TxUtils speed-up fees', () => {
  const lowTip = 5000n;
  const highTip = 500_000_000n;

  /** Fee utils over an L1 whose pending block holds one high-tip tx and whose mined blocks paid the given p75 tips. */
  const makeUtilsWithHistory = (tips: bigint[], config?: Partial<L1TxUtilsConfig>, blobBaseFee = 1n) =>
    makeUtils((_url, init) => {
      if (typeof init.body !== 'string') {
        throw new Error('Expected a JSON string RPC request body');
      }
      const { method, params } = JSON.parse(init.body);
      switch (method) {
        case 'eth_getBlockByNumber':
          return Promise.resolve(
            jsonResponse({
              jsonrpc: '2.0',
              id: 1,
              result: {
                number: '0x64',
                baseFeePerGas: '0x100',
                transactions: params[0] === 'pending' ? [{ type: '0x2', maxPriorityFeePerGas: toHex(highTip) }] : [],
              },
            }),
          );
        case 'eth_maxPriorityFeePerGas':
          return Promise.resolve(jsonResponse({ jsonrpc: '2.0', id: 1, result: toHex(lowTip) }));
        case 'eth_blobBaseFee':
          return Promise.resolve(jsonResponse({ jsonrpc: '2.0', id: 1, result: toHex(blobBaseFee) }));
        case 'eth_feeHistory':
          return Promise.resolve(
            jsonResponse({
              jsonrpc: '2.0',
              id: 1,
              result: {
                oldestBlock: '0x60',
                baseFeePerGas: Array(tips.length + 1).fill('0x100'),
                gasUsedRatio: tips.map(() => 0.5),
                reward: tips.map(tip => [toHex(tip)]),
              },
            }),
          );
        default:
          throw new Error(`Unexpected RPC method: ${method}`);
      }
    }, config);

  it('bids the market tip above the sanity cap on a propose speed-up, within L1_GAS_PRICE_MAX', async () => {
    const tips = Array(5).fill(highTip);
    const previous = { maxFeePerGas: 1_000_000n, maxPriorityFeePerGas: lowTip };
    const speedUp = { skipTipSanityCapOnSpeedUps: true };

    const initial = await makeUtilsWithHistory(tips).getFeesPerGas(speedUp);
    const uncapped = await makeUtilsWithHistory(tips).getFeesPerGas(speedUp, false, 1, previous);
    const withinMax = await makeUtilsWithHistory(tips, { maxGwei: 0.2 }).getFeesPerGas(speedUp, false, 1, previous);

    expect(initial.maxPriorityFeePerGas).toBeLessThan(highTip);
    expect(uncapped.maxPriorityFeePerGas).toBeGreaterThanOrEqual(highTip);
    expect(withinMax.maxFeePerGas).toBe(200_000_000n);
    expect(withinMax.maxPriorityFeePerGas).toBeLessThanOrEqual(withinMax.maxFeePerGas);
  });

  describe('fees above the configured caps', () => {
    const tips = Array(5).fill(highTip);
    const baseFee = 0x100n;

    it('reports L1_GAS_PRICE_MAX when it cannot cover the base fee plus the suggested tip', async () => {
      const utils = makeUtilsWithHistory(tips, { maxGwei: 1e-6 });

      await expect(utils.getFeeAboveCap(false)).resolves.toEqual({
        fee: 'maxFeePerGas',
        required: baseFee + lowTip,
        limit: 1000n,
      });
    });

    it('reports nothing when L1_GAS_PRICE_MAX covers the suggested tip but not the market tip', async () => {
      const utils = makeUtilsWithHistory(tips, { maxGwei: 1e-5 });

      await expect(utils.getFeeAboveCap(false)).resolves.toBeUndefined();
    });

    it('reports L1_BLOB_FEE_PER_GAS_MAX below the blob base fee for blob txs only', async () => {
      const blobBaseFee = 5n * WEI_CONST;
      const utils = makeUtilsWithHistory(tips, { maxBlobGwei: 4 }, blobBaseFee);

      await expect(utils.getFeeAboveCap(true)).resolves.toEqual({
        fee: 'maxFeePerBlobGas',
        required: blobBaseFee,
        limit: 4n * WEI_CONST,
      });
      await expect(utils.getFeeAboveCap(false)).resolves.toBeUndefined();
    });

    it('reports nothing when both caps are off', async () => {
      const utils = makeUtilsWithHistory(tips, { maxGwei: 0, maxBlobGwei: 0 }, 5n * WEI_CONST);

      await expect(utils.getFeeAboveCap(true)).resolves.toBeUndefined();
    });
  });

  describe('replacement fee caps', () => {
    const tips = Array(5).fill(lowTip);
    const previous = { maxFeePerGas: WEI_CONST, maxPriorityFeePerGas: lowTip, maxFeePerBlobGas: WEI_CONST };
    const minimumBump = (fee: bigint, percentage: number) => (fee * BigInt(100 + percentage)) / 100n;
    const toGwei = (wei: bigint) => Number(wei) / Number(WEI_CONST);

    it('sends a speed-up at L1_GAS_PRICE_MAX when the minimum bump fits exactly, and not one wei below', async () => {
      const minimum = minimumBump(previous.maxFeePerGas, MIN_REPLACEMENT_BUMP_PERCENTAGE);
      const speedUp = (maxGwei: number) =>
        makeUtilsWithHistory(tips, { maxGwei }).getFeesPerGas(undefined, false, 1, previous);

      await expect(speedUp(toGwei(minimum))).resolves.toMatchObject({ maxFeePerGas: minimum });
      await expect(speedUp(toGwei(minimum - 1n))).rejects.toBeInstanceOf(L1ReplacementFeeCapError);
    });

    it('sends a blob speed-up at L1_BLOB_FEE_PER_GAS_MAX when the doubled blob fee fits exactly, and not below', async () => {
      const minimum = minimumBump(previous.maxFeePerBlobGas, MIN_BLOB_REPLACEMENT_BUMP_PERCENTAGE);
      const speedUp = (maxBlobGwei: number) =>
        makeUtilsWithHistory(tips, { maxBlobGwei }).getFeesPerGas(undefined, true, 1, previous);

      await expect(speedUp(toGwei(minimum))).resolves.toMatchObject({ maxFeePerBlobGas: minimum });
      await expect(speedUp(toGwei(minimum - 1n))).rejects.toBeInstanceOf(L1ReplacementFeeCapError);
    });

    it('clamps a blob speed-up to L1_BLOB_FEE_PER_GAS_MAX when the market blob fee is above it', async () => {
      const cap = 3n * WEI_CONST;
      const utils = makeUtilsWithHistory(tips, { maxBlobGwei: toGwei(cap) }, 5n * WEI_CONST);

      const fees = await utils.getFeesPerGas(undefined, true, 1, previous);

      expect(fees.maxFeePerBlobGas).toBe(cap);
    });

    it('enforces an absolute ceiling even when fee caps are disabled (0)', async () => {
      const huge = 10n ** 400n;
      const uncappedInitial = await makeUtilsWithHistory(tips, { maxGwei: 0, maxBlobGwei: 0 }, huge).getFeesPerGas(
        undefined,
        true,
        0,
      );

      expect(uncappedInitial.maxFeePerBlobGas).toBeDefined();
      expect(Number.isFinite(Number(uncappedInitial.maxFeePerBlobGas) / Number(WEI_CONST))).toBe(true);
      expect(uncappedInitial.maxFeePerBlobGas!).toBeLessThan(1n << 256n);

      await expect(
        makeUtilsWithHistory(tips, { maxGwei: 0, maxBlobGwei: 0 }).getFeesPerGas(undefined, true, 1, {
          maxFeePerGas: WEI_CONST,
          maxPriorityFeePerGas: lowTip,
          maxFeePerBlobGas: huge,
        }),
      ).rejects.toBeInstanceOf(L1ReplacementFeeCapError);
    });
  });
});

describe('ReadOnlyL1TxUtils simulation gas accounting', () => {
  const to = '0x1234567890123456789012345678901234567890';

  /** Builds an eth_simulateV1 response whose block gas deliberately differs from the call gas. */
  const rpcResponse = (blockGasUsed: bigint, call: RpcCallResult) => ({
    jsonrpc: '2.0',
    id: 1,
    result: [
      {
        gasUsed: toHex(blockGasUsed),
        calls: [
          {
            status: '0x1',
            returnData: call.returnData,
            gasUsed: toHex(call.gasUsed),
            ...(call.maxUsedGas !== undefined ? { maxUsedGas: call.maxUsedGas } : {}),
            logs: [],
          },
        ],
      },
    ],
  });

  it.each([
    { maxUsedGas: 500_000n, expectedMaxUsedGas: 500_000n },
    { maxUsedGas: undefined, expectedMaxUsedGas: undefined },
    { maxUsedGas: 0n, expectedMaxUsedGas: 0n },
  ])(
    'preserves per-call gas and optional maxUsedGas=$maxUsedGas from the RPC',
    async ({ maxUsedGas, expectedMaxUsedGas }) => {
      const utils = makeUtils(() =>
        Promise.resolve(
          jsonResponse(
            rpcResponse(300_000n, {
              gasUsed: 400_000n,
              maxUsedGas: maxUsedGas === undefined ? undefined : toHex(maxUsedGas),
              returnData: '0x1234',
            }),
          ),
        ),
      );

      await expect(utils.simulate({ to, data: '0x' })).resolves.toEqual({
        gasUsed: 400_000n,
        maxUsedGas: expectedMaxUsedGas,
        result: '0x1234',
      });
    },
  );
});
