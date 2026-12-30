import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { type Log, encodeAbiParameters, encodeEventTopics, parseAbiParameters } from 'viem';

import { RELAY_VAULT_ABI } from './abi.js';
import { decodeSettlementLogs, findSettledRequest } from './settlement.js';

describe('settlement log decoding', () => {
  const app = AztecAddress.fromNumberUnsafe(4);
  const deployment = {
    l1ChainId: 1,
    rollupVersion: 6,
    ledger: AztecAddress.fromNumberUnsafe(2),
    vault: EthAddress.fromNumber(3),
  };
  const payee = EthAddress.fromNumber(10);
  const prover = EthAddress.fromNumber(11);
  const settled = (id: Fr, to: EthAddress, amounts: [bigint, bigint, bigint], vault = deployment.vault): Log =>
    ({
      address: vault.toString(),
      topics: encodeEventTopics({
        abi: RELAY_VAULT_ABI,
        eventName: 'RequestSettled',
        args: { requestId: id.toString(), app: app.toString(), payee: to.toString() },
      }),
      data: encodeAbiParameters(parseAbiParameters('uint96, uint80, uint128'), amounts),
    }) as Log;
  const tip = (id: Fr, netTip: bigint): Log =>
    ({
      address: deployment.vault.toString(),
      topics: encodeEventTopics({
        abi: RELAY_VAULT_ABI,
        eventName: 'LatencyTipAccrued',
        args: { requestId: id.toString(), prover: prover.toString() },
      }),
      data: encodeAbiParameters(parseAbiParameters('uint80'), [netTip]),
    }) as Log;

  it('uses the first settlement and tip in either order and ignores other vaults and tip-only requests', () => {
    const [first, second, otherVault, tipOnly] = [new Fr(1), new Fr(2), new Fr(3), new Fr(4)];
    const logs = [
      tip(first, 0n),
      settled(first, payee, [0n, 20n, 30n]),
      settled(first, payee, [100n, 20n, 0n]),
      settled(second, EthAddress.ZERO, [0n, 0n, 40n]),
      tip(second, 9n),
      tip(first, 7n),
      settled(otherVault, payee, [1n, 2n, 3n], EthAddress.fromNumber(99)),
      tip(tipOnly, 12n),
    ];

    const decoded = decodeSettlementLogs(logs, deployment);
    expect(decoded.size).toBe(2);
    expect(decoded.get(first.toString())).toEqual({
      payee,
      gasPayment: 0n,
      netRelayTip: 20n,
      credit: 30n,
      latencyTip: { prover, netTip: 0n },
    });
    expect(decoded.get(second.toString())).toEqual({
      payee: EthAddress.ZERO,
      gasPayment: 0n,
      netRelayTip: 0n,
      credit: 40n,
      latencyTip: { prover, netTip: 9n },
    });
    expect(findSettledRequest(logs, first, deployment)).toEqual({
      gasPayment: 0n,
      isLatencyTipEarned: true,
      credit: 30n,
    });
    expect(findSettledRequest(logs, second, deployment)?.gasPayment).toBeUndefined();
    expect(findSettledRequest(logs, tipOnly, deployment)).toBeUndefined();
  });
});
