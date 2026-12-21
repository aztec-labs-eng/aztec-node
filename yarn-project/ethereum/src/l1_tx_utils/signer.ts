import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { ViemTransactionSignature } from '@aztec-labs/foundation/eth-signature';
import type { Account, Chain, SignTransactionRequest, TransactionSerializable, Transport, WalletClient } from 'viem';

import { parseSignedTransaction } from '../blob_tx.js';
import type { SigningCallback } from './types.js';

export function createViemSigner(client: WalletClient<Transport, Chain, Account>) {
  const signer: SigningCallback = async (
    tx: TransactionSerializable,
    _address: EthAddress,
  ): Promise<ViemTransactionSignature> => {
    // viem forwards every serializable tx, but its request type leaves out forms such as `sidecars: false`.
    const signedTx = await client.signTransaction(tx as SignTransactionRequest<Chain>);

    const parsed = parseSignedTransaction(signedTx);

    if (!parsed.r || !parsed.s || (parsed.yParity !== 0 && parsed.yParity !== 1)) {
      throw new Error('Failed to extract signature from viem signed transaction');
    }

    return {
      r: parsed.r,
      s: parsed.s,
      yParity: parsed.yParity,
    };
  };
  return signer;
}
