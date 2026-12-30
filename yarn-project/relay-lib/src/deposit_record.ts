import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { type ZodFor, optional, schemas } from '@aztec-labs/foundation/schemas';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import {
  type Hex,
  type TransactionSerialized,
  encodeFunctionData,
  isHex,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
} from 'viem';
import { z } from 'zod';

import { RELAY_VAULT_ABI } from './abi.js';
import { type RelayDeployment, computeCreditContent, computeRelayDomain } from './commitments.js';
import { RelayCodecError } from './errors.js';
import { parseRecordJson, relayDeploymentSchema } from './record_json.js';

/**
 * What an app or a wallet keeps of a deposit of AZTEC for an app, to go on with it after a failure without depositing
 * twice. Whoever has the signed transaction can send it, which makes this deposit and nothing else.
 */
export type RelayDepositRecord = {
  deployment: RelayDeployment;
  /** The L2 contract that gets the AZTEC. */
  app: AztecAddress;
  /** In AZTEC base units. */
  amount: bigint;
  /** The L1 account that pays. It has no right over the AZTEC afterwards. */
  depositor: EthAddress;
  /** The nonce of the transaction in that account. L1 includes one transaction at most with it. */
  nonce: number;
  /**
   * Whether the transaction with `txHash` was seen to have that nonce. A wallet can use another one than it was asked for,
   * so until then nothing that takes the nonce shows that the deposit was not made. Not needed with `signedTransaction`.
   */
  isNonceConfirmed?: boolean;
  /** An L1 block from before the deposit, from which to look for its events. */
  fromBlock: bigint;
  /** Undefined until it is known, which with some wallets is after the transaction was sent. */
  txHash?: Hex;
  /** The transaction, if it was signed with a key that the caller has. Sending it again never makes another deposit. */
  signedTransaction?: TransactionSerialized;
};

const RECORD_VERSION = 1;

const hex = z.custom<Hex>(value => isHex(value), 'Not a hex string');

const recordSchema: ZodFor<RelayDepositRecord & { version: number }> = z.object({
  version: z.literal(RECORD_VERSION),
  deployment: relayDeploymentSchema,
  app: AztecAddress.schema,
  amount: schemas.BigInt,
  depositor: schemas.EthAddress,
  nonce: z.number().int().nonnegative(),
  isNonceConfirmed: optional(z.boolean()),
  fromBlock: schemas.BigInt,
  txHash: optional(hex.refine(value => value.length === 66, 'A transaction hash has 32 bytes')),
  signedTransaction: optional(z.custom<TransactionSerialized>(value => isHex(value), 'Not a hex string')),
});

/** Encodes the call to the vault that deposits AZTEC for an app. The vault needs an allowance for the amount. */
export function encodeDeposit(app: AztecAddress, amount: bigint): Hex {
  // Rejects the amounts and the apps that the vault does not take.
  computeCreditContent(app, amount);
  return encodeFunctionData({ abi: RELAY_VAULT_ABI, functionName: 'deposit', args: [app.toString(), amount] });
}

/** Serializes the record of a deposit as JSON. */
export function serializeRelayDepositRecord({
  deployment: { l1ChainId, rollupVersion, ledger, vault },
  amount,
  fromBlock,
  ...record
}: RelayDepositRecord): string {
  return jsonStringify({
    version: RECORD_VERSION,
    ...record,
    deployment: { l1ChainId, rollupVersion, ledger, vault },
    amount: amount.toString(),
    fromBlock: fromBlock.toString(),
  });
}

/** Reads a record from JSON, rejecting one that is damaged or that this version does not know. */
export async function parseRelayDepositRecord(json: string): Promise<RelayDepositRecord> {
  const { version: _version, ...record } = parseRecordJson(json, recordSchema, 'a deposit', RECORD_VERSION);
  await assertRelayDepositRecord(record);
  return record;
}

/** What identifies an L1 transaction, as an RPC returns it. */
export type L1TransactionFields = {
  from: Hex;
  to?: Hex | null;
  input: Hex;
  value: bigint;
  nonce: number;
  chainId?: number;
};

/**
 * Tells whether an L1 transaction is the deposit of a record: same account, nonce, chain and vault, and the same call. It
 * does not tell whether the vault made it, for which it also needs the `CreditSent` event in its receipt.
 */
export function isDepositTransaction(
  { deployment, app, amount, depositor, nonce }: Omit<RelayDepositRecord, 'fromBlock'>,
  transaction: L1TransactionFields,
): boolean {
  return (
    transaction.from.toLowerCase() === depositor.toString() &&
    transaction.nonce === nonce &&
    (transaction.chainId === undefined || transaction.chainId === deployment.l1ChainId) &&
    transaction.to?.toLowerCase() === deployment.vault.toString() &&
    transaction.input.toLowerCase() === encodeDeposit(app, amount) &&
    transaction.value === 0n
  );
}

/** Fails if the signed transaction of a record is not the deposit that the record describes. */
export async function assertRelayDepositRecord(record: RelayDepositRecord): Promise<void> {
  const { deployment, app, amount, txHash, signedTransaction } = record;
  computeRelayDomain(deployment);
  encodeDeposit(app, amount);
  if (signedTransaction === undefined) {
    return;
  }
  let isSame: boolean;
  try {
    const { to, data = '0x', value = 0n, nonce = 0, chainId = 0 } = parseTransaction(signedTransaction);
    const from = await recoverTransactionAddress({ serializedTransaction: signedTransaction as `0x02${string}` });
    isSame =
      keccak256(signedTransaction) === txHash &&
      isDepositTransaction(record, { from, to, input: data, value, nonce, chainId });
  } catch {
    isSame = false;
  }
  if (!isSame) {
    throw new RelayCodecError(
      'invalid_record',
      'The signed transaction of the record is not the deposit that it is of',
    );
  }
}
