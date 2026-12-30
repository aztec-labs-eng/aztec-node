import { describeWithAnvil } from '@aztec-labs/ethereum/test';
import { times } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { computeReservation, unpackRelayTerms } from '@aztec-labs/relay-lib';
import { jest } from '@jest/globals';

import { getRelayerWork } from './relayer-mode.js';
import { resolveRelayerVault } from './settings.js';
import type { TestOperator } from './test/operator.js';
import type { RelayL1 } from './test/relay_l1.js';
import { TestNetworkL1, type TestRelayNetwork, type TestRequest, splitTip } from './test/relay_network.js';

const AZTEC = 10n ** 18n;
const DAY_S = 24 * 3600;

describeWithAnvil('a relayer that goes back to an old vault', () => {
  jest.setTimeout(180_000);

  const maxRequests = 4;
  const latencyTip = 500n * AZTEC;

  let host: TestNetworkL1;
  let network: TestRelayNetwork;
  let prover: EthAddress;
  let operator: TestOperator;
  let warn: jest.SpiedFunction<Logger['warn']>;
  let oldVault: RelayL1;
  let newVault: RelayL1;

  beforeAll(async () => {
    host = await TestNetworkL1.start({ vaultCount: 2 });
    [oldVault, newVault] = host.vaults;
  });

  afterAll(async () => {
    await host?.stop();
  });

  beforeEach(async () => {
    network = await host.createNetwork();
    prover = network.addParty('prover');
    const log = createLogger('relayer:test:operator');
    const { createChild } = log;
    warn = jest.spyOn(log, 'warn');
    log.createChild = name => ({ ...createChild(name), warn: log.warn });
    operator = await network.addOperator('operator', {
      log,
      // It leaves everything for later, until it is old.
      settlement: { proverIds: [prover], minAmountWei: 10n ** 30n, maxAgeS: 7 * DAY_S },
      requestLimits: { maxRequests, maxPayloadBytes: 1_000_000 },
    });
  });

  afterEach(async () => {
    warn.mockRestore();
    await host.reset();
  });

  /** Restarts the node with a release that has a default vault, and with the settings of the operator. */
  const restart = async (
    release: { default: RelayL1 },
    settings: { relayerVaultAddress?: EthAddress; relayerMode: 'execute' | 'collect' } = { relayerMode: 'execute' },
  ) => {
    await operator.stop();
    const { manifest } = release.default;
    const { address } = resolveRelayerVault(settings, operator.payee, manifest, [manifest]);
    network.l1 = host.vaults.find(({ contracts }) => contracts.vault.equals(address))!;
    if (getRelayerWork(settings.relayerMode).executes) {
      operator.executeAgain();
    } else {
      operator.onlyCollect();
    }
    warn.mockClear();
    await operator.start();
  };

  const collectFromOldVault = () =>
    restart({ default: newVault }, { relayerVaultAddress: oldVault.contracts.vault, relayerMode: 'collect' });

  /** What the relayer said, when it started, that it left in other vaults. */
  const getLeft = () =>
    warn.mock.calls
      .map(([, context]) => context)
      .filter(context => typeof context === 'object' && context !== null && 'leftVault' in context);

  const areExecuted = async (requests: TestRequest[]) =>
    (await Promise.all(requests.map(request => network.isExecuted(request)))).every(is => is);

  const execute = async (count: number): Promise<TestRequest[]> => {
    const requests = await network.addBlock(times(count, () => network.makeRequest('execution')));
    await network.act();
    await network.mineUntil(() => areExecuted(requests), 'the executions');
    return requests;
  };

  const mineUntilDone = () =>
    network.mineUntil(
      () => operator.collector.getPendingCollection().completion === 'done',
      'the vault to owe nothing more',
    );

  it('settles and collects all that the old one owes after a month with the new one, whose requests stay', async () => {
    const [execution] = await execute(1);
    const [tip, balance] = await network.addBlock(times(2, () => network.makeRequest('proof-only', { latencyTip })));
    await network.act();
    await network.proveWithForwarder(prover);
    network.finalize();
    await network.mine(6);
    // Someone else settles a tip, which leaves a balance that nobody has collected.
    await expect(network.settle(balance)).resolves.toBe(true);
    await network.mine(6);
    await expect(network.getClaimable(prover)).resolves.toEqual(splitTip(latencyTip).net);

    await restart({ default: newVault });
    const left = {
      vault: newVault.contracts.vault,
      leftVault: oldVault.contracts.vault,
      requests: 2,
      hasBalance: true,
    };
    expect(getLeft()).toEqual([expect.objectContaining(left)]);
    const ofNewVault = await execute(maxRequests);
    expect(operator.getTrackerHealth().isWorking).toBe(false);
    await network.proveLaterEpoch();
    await network.passTime(31 * DAY_S);
    await restart({ default: newVault });
    expect(getLeft()).toEqual([expect.objectContaining(left)]);
    const sentBefore = (await operator.getSent()).length;

    await collectFromOldVault();
    expect(getLeft()).toEqual([
      expect.objectContaining({
        vault: oldVault.contracts.vault,
        leftVault: newVault.contracts.vault,
        requests: maxRequests,
        hasBalance: false,
      }),
    ]);
    const refused = await network.addRequest('execution');
    await network.act();
    await mineUntilDone();
    for (const request of [execution, tip]) {
      await expect(network.isSettled(request)).resolves.toBe(true);
    }
    await expect(network.isExecuted(refused)).resolves.toBe(false);
    expect(new Set((await operator.getActions()).slice(sentBefore))).toEqual(new Set(['settle', 'collect']));
    // Nothing is missing, although other transactions of its accounts were for the new vault.
    const { windows } = await operator.getAccounting();
    expect(windows.map(({ isComplete }) => isComplete)).toEqual([true, true]);
    expect(windows[0].totals.getFees('execution', 'ordinary', 'success')).toBe(0n);
    await expect(network.getClaimable(prover)).resolves.toEqual(0n);
    const { payment, fee, credit } = await network.getShares(execution);
    const { net, fee: tipFee } = splitTip(latencyTip);
    await expect(network.getBalances()).resolves.toEqual({
      earned: { operator: payment, prover: 2n * net, protocol: fee + 2n * tipFee },
      credits: { app: credit },
      reserved: computeReservation(unpackRelayTerms(refused.core)),
    });

    await restart({ default: newVault });
    expect(getLeft()).toEqual([]);
    await network.prove(prover);
    await mineUntilDone();
    for (const request of ofNewVault) {
      await expect(network.isSettled(request)).resolves.toBe(true);
    }
    await execute(1);
  });

  it('finds again a request of the old one that an L2 reorg moved while it was with the new one', async () => {
    const [request] = await execute(1);
    await restart({ default: newVault });
    await network.act();
    network.prune(0);
    await execute(1);
    network.l1 = oldVault;
    await network.includeTx(request.txHash);
    network.l1 = newVault;
    await network.act();
    await network.prove(prover);
    network.finalize();
    await network.passTime(8 * DAY_S);
    await expect(network.isSettled(request)).resolves.toBe(false);

    await collectFromOldVault();
    await mineUntilDone();
    await expect(network.isSettled(request)).resolves.toBe(true);
  });
});
