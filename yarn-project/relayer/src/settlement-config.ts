import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { DEFAULT_MAX_SETTLEMENT_GAS_PRICE } from '@aztec-labs/relay-lib';
import { formatGwei, parseGwei } from 'viem';

import type { RelayerConfig } from './config.js';
import { RelayerConfigError } from './errors.js';

/** When the relayer settles requests and collects from the vault, and for whom. */
export type RelaySettlementConfig = {
  /** Most to pay per gas, with the priority fee, in wei. */
  maxGasPrice: bigint;
  /** Time after which the vault owes something for too long, in seconds. */
  maxAgeS: number;
  /** What the vault has to owe for a transaction before that, in wei. */
  minAmountWei: bigint;
  /** IDs of the provers whose latency tips belong to the operator. */
  proverIds: EthAddress[];
};

export const DEFAULT_RELAY_SETTLEMENT_CONFIG = {
  maxGasPriceGwei: Number(formatGwei(DEFAULT_MAX_SETTLEMENT_GAS_PRICE)),
  maxAgeS: 7 * 24 * 3600,
  minAmountWei: 10n ** 17n,
};

/**
 * Checks the settings of the settlement.
 * @param nodeProverId - ID of the prover in the accounts of the node, if they have one.
 * @throws RelayerConfigError with the setting to fix.
 */
export function resolveRelaySettlementConfig(
  config: Pick<
    RelayerConfig,
    'relayerSettlementMaxGasPriceGwei' | 'relayerSettlementMaxAgeS' | 'relayerSettlementAmountWei' | 'relayerProverIds'
  >,
  nodeProverId?: EthAddress,
): RelaySettlementConfig {
  const {
    relayerSettlementMaxGasPriceGwei: maxGasPriceGwei,
    relayerSettlementMaxAgeS: maxAgeS,
    relayerSettlementAmountWei: minAmountWei,
  } = config;
  if (!(maxGasPriceGwei > 0 && Number.isFinite(maxGasPriceGwei))) {
    throw new RelayerConfigError('RELAYER_SETTLEMENT_MAX_GAS_PRICE_GWEI has to be above 0.');
  }
  if (!(maxAgeS >= 0 && Number.isFinite(maxAgeS))) {
    throw new RelayerConfigError('RELAYER_SETTLEMENT_MAX_AGE_S is below 0.');
  }
  if (minAmountWei < 0n) {
    throw new RelayerConfigError('RELAYER_SETTLEMENT_AMOUNT_WEI is below 0.');
  }
  const proverIds = config.relayerProverIds ?? (nodeProverId ? [nodeProverId] : []);
  if (proverIds.some(id => id.isZero())) {
    throw new RelayerConfigError('RELAYER_PROVER_IDS has the zero address.');
  }
  return { maxGasPrice: parseGwei(maxGasPriceGwei.toFixed(9)), maxAgeS, minAmountWei, proverIds };
}
