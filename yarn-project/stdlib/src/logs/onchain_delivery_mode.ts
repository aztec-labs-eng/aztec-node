import { DeliveryMode, deliveryModeFromNumber } from './delivery_mode.js';

/** The tagging mode an onchain message is delivered under. */
export const OnchainDeliveryMode = {
  UNCONSTRAINED: 'unconstrained',
  CONSTRAINED: 'constrained',
} as const;

export type OnchainDeliveryMode = (typeof OnchainDeliveryMode)[keyof typeof OnchainDeliveryMode];

export function onchainDeliveryModeFromNumber(deliveryMode: number): OnchainDeliveryMode {
  switch (deliveryModeFromNumber(deliveryMode)) {
    case DeliveryMode.ONCHAIN_UNCONSTRAINED:
      return OnchainDeliveryMode.UNCONSTRAINED;
    case DeliveryMode.ONCHAIN_CONSTRAINED:
      return OnchainDeliveryMode.CONSTRAINED;
    default:
      throw new Error(`Unrecognized delivery mode for tagging: ${deliveryMode}`);
  }
}
