import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { type Log, encodeAbiParameters, encodeEventTopics, parseAbiParameters } from 'viem';

import { RELAY_VAULT_ABI } from './abi.js';
import { findSentCredits } from './credits.js';

describe('sent credits', () => {
  const app = AztecAddress.fromNumberUnsafe(4);
  const deployment = {
    l1ChainId: 1,
    rollupVersion: 6,
    ledger: AztecAddress.fromNumberUnsafe(2),
    vault: EthAddress.fromNumber(3),
  };

  const makeLog = (emitter: EthAddress, creditedApp: AztecAddress, amount: bigint) =>
    ({
      address: emitter.toString(),
      topics: encodeEventTopics({
        abi: RELAY_VAULT_ABI,
        eventName: 'CreditSent',
        args: {
          app: creditedApp.toString(),
          depositor: EthAddress.ZERO.toString(),
          messageHash: new Fr(9).toString(),
        },
      }),
      data: encodeAbiParameters(parseAbiParameters('uint128, uint256'), [amount, 7n]),
    }) as Log;

  it('finds only the ones that the vault sent to the app', () => {
    const logs = [
      makeLog(deployment.vault, app, 100n),
      makeLog(deployment.vault, AztecAddress.fromNumberUnsafe(5), 200n),
      makeLog(EthAddress.fromNumber(6), app, 300n),
    ];
    expect(findSentCredits(logs, app, deployment)).toEqual([
      { app, amount: 100n, leafIndex: new Fr(7), messageHash: new Fr(9) },
    ]);
  });
});
