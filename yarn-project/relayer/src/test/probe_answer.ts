import { type Hex, padHex, zeroHash } from 'viem';

import { SIMULATION_PROBE } from '../simulation-probe.js';
import { TRANSFER_TOPIC } from './bytecode.js';

/** Returns whether a call of `eth_simulateV1` only checks what the L1 RPC can do. */
export function isSimulationProbe({ to }: { to?: Hex }): boolean {
  return to === SIMULATION_PROBE.contract;
}

/** Returns what an L1 RPC that works answers for that call. */
export function makeProbeAnswer() {
  const { contract, ethRecipient, tokenSender, tokenRecipient } = SIMULATION_PROBE;
  const makeTransfer = (address: Hex, from: Hex, to: Hex) => ({
    address,
    topics: [TRANSFER_TOPIC, padHex(from), padHex(to)],
    data: zeroHash,
  });
  return {
    status: '0x1',
    gasUsed: '0x5208',
    returnData: '0x',
    logs: [
      makeTransfer('0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', contract, ethRecipient),
      makeTransfer(contract, tokenSender, tokenRecipient),
    ],
  };
}
