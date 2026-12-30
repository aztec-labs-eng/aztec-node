import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { type Log, encodeAbiParameters, encodeEventTopics, parseAbiParameters } from 'viem';

import { RELAY_EXECUTOR_ABI, RELAY_VAULT_ABI } from './abi.js';
import { decodeAtomicExecution, decodeSettlementLogs, findSettledRequest } from './settlement.js';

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

  it('attributes a zero gas payment only to matching execution and settlement logs in the same transaction', () => {
    const id = new Fr(42);
    const executor = EthAddress.fromNumber(5);
    const identity = { id, app, executor, vault: deployment.vault };
    const tx = { transactionHash: new Fr(2).toString(), blockHash: new Fr(3).toString(), blockNumber: 5n };
    const execution = {
      ...tx,
      address: executor.toString(),
      topics: encodeEventTopics({
        abi: RELAY_EXECUTOR_ABI,
        eventName: 'CallExecuted',
        args: { requestId: id.toString(), app: app.toString(), payee: payee.toString() },
      }),
      data: encodeAbiParameters(parseAbiParameters('address, uint32, uint96'), [payee.toString(), 100_000, 0n]),
    } as Log;
    const payment = { ...settled(id, payee, [0n, 5n, 0n]), ...tx };
    expect(decodeAtomicExecution([execution, payment], identity)).toMatchObject({
      status: 'found',
      event: { settlement: { payee, gasPayment: 0n, netRelayTip: 5n } },
    });
    const other = new Fr(4).toString();
    for (const change of [
      { transactionHash: other },
      { blockHash: other },
      { blockNumber: 6n },
      settled(id, prover, [0n, 5n, 0n]),
      settled(id, payee, [1n, 5n, 0n]),
    ]) {
      expect(decodeAtomicExecution([execution, { ...payment, ...change }], identity).status).toBe('conflict');
    }
    expect(decodeAtomicExecution([execution, { ...payment, address: executor.toString() }], identity).status).toBe(
      'missing',
    );
    expect(decodeAtomicExecution([execution, payment, payment], identity).status).toBe('conflict');
  });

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
