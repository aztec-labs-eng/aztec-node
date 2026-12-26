import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { parseGwei } from 'viem';

import type { RelayerConfig } from './config.js';
import { RelayerConfigError } from './errors.js';

/** When the relayer settles requests and collects from the vault, and for whom. */
export type RelaySettlementConfig = {
  /** Most to pay per gas, in wei. Also to record proofs. */
  maxGasPrice: bigint;
  /** Time after which the vault owes something for too long, in seconds. */
  maxAgeS: number;
  /** Amount that is worth a transaction before that, in wei. */
  minAmountWei: bigint;
  /** IDs of the provers whose latency tips belong to the operator. */
  proverIds: EthAddress[];
  /** Whether to record proofs in the vault if a latency tip depends on it. */
  recordProofs: boolean;
};

export const DEFAULT_RELAY_SETTLEMENT_CONFIG = {
  maxGasPriceGwei: 10,
  maxAgeS: 7 * 24 * 3600,
  minAmountWei: 10n ** 17n,
};

/**
 * Checks the settings of the settlement.
 * @param nodeProverId - ID of the prover in the accounts of the node, if they have one.
 * @param isProving - Whether the node runs that prover.
 * @throws RelayerConfigError with the setting to fix.
 */
export function resolveRelaySettlementConfig(
  config: Pick<
    RelayerConfig,
    | 'relayerSettlementMaxGasPriceGwei'
    | 'relayerSettlementMaxAgeS'
    | 'relayerSettlementAmountWei'
    | 'relayerProverIds'
    | 'relayerRecordProofs'
  >,
  nodeProverId?: EthAddress,
  isProving = false,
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
  // The operator pays now for tips that are collected later, so without a choice only its own proofs justify that.
  const isOwnProverListed = nodeProverId !== undefined && proverIds.some(id => id.equals(nodeProverId));
  const recordProofs = config.relayerRecordProofs ?? (isProving && isOwnProverListed);
  if (recordProofs && proverIds.length === 0) {
    throw new RelayerConfigError('RELAYER_RECORD_PROOFS needs a prover. Set RELAYER_PROVER_IDS to its ID.');
  }
  return { maxGasPrice: parseGwei(maxGasPriceGwei.toFixed(9)), maxAgeS, minAmountWei, proverIds, recordProofs };
}
