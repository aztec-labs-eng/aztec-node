import { type Hex, type StateOverride, concat, toEventSelector } from 'viem';

const address = (suffix: number): Hex => `0x${suffix.toString(16).padStart(40, '0')}`;

const ETH_RECIPIENT = address(0xabc2);
const SILENT_CALLEE = address(0xabc3);
const TOKEN_SENDER = address(0xabc4);
const TOKEN_RECIPIENT = address(0xabc5);

/** Calls an address without data, and without looking at the result. */
const makeCall = (to: Hex, pushValue: Hex): Hex => concat(['0x5f5f5f5f', pushValue, '0x73', to, '0x5af150']);

const PROBE_SENDER = address(0xabc1);
const PROBE_CONTRACT = address(0xabc6);

const PROBE_CODE = concat([
  makeCall(ETH_RECIPIENT, '0x6001'),
  makeCall(SILENT_CALLEE, '0x5f'),
  // Stores NUMBER, TIMESTAMP, BASEFEE and BLOCKHASH(NUMBER - 1) in the first four words of the memory.
  '0x435f5242602052486040526001430340606052',
  concat(['0x73', TOKEN_RECIPIENT, '0x73', TOKEN_SENDER, '0x7f', toEventSelector('Transfer(address,address,uint256)')]),
  // LOG3 of those words, and STOP.
  '0x60805fa300',
]);

/**
 * A transaction that shows what an L1 RPC can simulate or trace. It calls a contract that sends 1 wei to `ethRecipient`,
 * calls `silentCallee` without a value, and emits the event of a token transfer to `tokenRecipient`. The data of the event
 * has the number, the time and the base fee of the block, and the hash of the one before.
 */
export const SIMULATION_PROBE = {
  sender: PROBE_SENDER,
  contract: PROBE_CONTRACT,
  value: 1n,
  gasLimit: 1_000_000n,
  /** Gives the sender its ETH and the contract its code, since neither exists on L1. */
  stateOverrides: [
    { address: PROBE_SENDER, balance: 10n ** 18n },
    { address: PROBE_CONTRACT, code: PROBE_CODE },
  ] satisfies StateOverride,
  ethRecipient: ETH_RECIPIENT,
  silentCallee: SILENT_CALLEE,
  tokenSender: TOKEN_SENDER,
  tokenRecipient: TOKEN_RECIPIENT,
};
