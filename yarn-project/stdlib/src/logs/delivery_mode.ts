/** How a message is delivered to its recipient. Mirrors `DeliveryMode` in aztec-nr. */
export enum DeliveryMode {
  /** Off-chain, with no guarantees. */
  OFFCHAIN = 1,
  /** On-chain, without constrained encryption and tagging. */
  ONCHAIN_UNCONSTRAINED = 2,
  /** On-chain, with constrained encryption and tagging. */
  ONCHAIN_CONSTRAINED = 3,
}

export function deliveryModeFromNumber(deliveryMode: number): DeliveryMode {
  if (!(deliveryMode in DeliveryMode)) {
    throw new Error(`Unrecognized delivery mode: ${deliveryMode}`);
  }
  return deliveryMode;
}
