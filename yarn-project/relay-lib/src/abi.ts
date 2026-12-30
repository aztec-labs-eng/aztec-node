export {
  OXIDE_ADAPTER_ABI,
  RELAY_EXECUTOR_ABI,
  RELAY_EXECUTOR_METADATA_ABI,
  RELAY_PROOF_FORWARDER_ABI,
  RELAY_RESOLVER_ABI,
  RELAY_VAULT_ABI,
} from './abi.gen.js';

/** The two kinds of tip in the vault's `ProtocolFeeAccrued` event. */
export enum RelayTipKind {
  RELAY = 0,
  LATENCY = 1,
}
