import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { type TransactionSerialized, keccak256 } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import {
  type RelayDepositRecord,
  encodeDeposit,
  parseRelayDepositRecord,
  serializeRelayDepositRecord,
} from './deposit_record.js';

const account = privateKeyToAccount(generatePrivateKey());
const deployment = {
  l1ChainId: 1,
  rollupVersion: 6,
  ledger: AztecAddress.fromNumberUnsafe(2),
  vault: EthAddress.fromNumber(3),
};
const deposit: RelayDepositRecord = {
  deployment,
  app: AztecAddress.fromNumberUnsafe(4),
  amount: 2n ** 100n,
  depositor: EthAddress.fromString(account.address),
  nonce: 0,
  fromBlock: 123n,
};

const sign = async (record: RelayDepositRecord): Promise<RelayDepositRecord> => {
  const signedTransaction = (await account.signTransaction({
    type: 'eip1559',
    chainId: record.deployment.l1ChainId,
    to: record.deployment.vault.toString(),
    data: encodeDeposit(record.app, record.amount),
    nonce: record.nonce,
    gas: 100_000n,
    maxFeePerGas: 2n,
    maxPriorityFeePerGas: 1n,
  })) as TransactionSerialized;
  return { ...record, txHash: keccak256(signedTransaction), signedTransaction };
};

describe('records of deposits', () => {
  it('reads what it wrote, before and after the transaction is signed', async () => {
    for (const record of [deposit, { ...deposit, isNonceConfirmed: true }, await sign({ ...deposit, nonce: 7 })]) {
      expect(await parseRelayDepositRecord(serializeRelayDepositRecord(record))).toEqual(record);
    }
  });

  it.each<[string, Partial<RelayDepositRecord>]>([
    ['app', { app: AztecAddress.fromNumberUnsafe(5) }],
    ['amount', { amount: 1n }],
    ['depositor', { depositor: EthAddress.fromNumber(6) }],
    ['nonce', { nonce: 1 }],
    ['vault', { deployment: { ...deployment, vault: EthAddress.fromNumber(6) } }],
    ['chain', { deployment: { ...deployment, l1ChainId: 5 } }],
    ['hash', { txHash: keccak256('0x') }],
    ['bytes', { signedTransaction: '0x02' }],
  ])('rejects a signed transaction with another %s', async (_name, change) => {
    const json = serializeRelayDepositRecord({ ...(await sign(deposit)), ...change });
    await expect(parseRelayDepositRecord(json)).rejects.toMatchObject({ reason: 'invalid_record' });
  });

  it('rejects what is not a record', async () => {
    const valid = JSON.parse(serializeRelayDepositRecord(deposit));
    for (const value of [{}, { ...valid, version: 2 }, { ...valid, txHash: '0x12' }, { ...valid, nonce: -1 }]) {
      await expect(parseRelayDepositRecord(JSON.stringify(value))).rejects.toMatchObject({ reason: 'invalid_record' });
    }
    const json = JSON.stringify({ ...valid, amount: '0' });
    await expect(parseRelayDepositRecord(json)).rejects.toMatchObject({ name: 'RelayCodecError' });
  });
});
