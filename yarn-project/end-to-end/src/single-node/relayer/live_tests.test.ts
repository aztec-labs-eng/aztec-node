import { getSchnorrInitializerlessAccountContractAddress } from '@aztec-labs/accounts/schnorr';
import { deriveSecretKeyFromSigningKey } from '@aztec-labs/accounts/utils';
import { EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr, GrumpkinScalar } from '@aztec-labs/aztec.js/fields';
import {
  type LiveSession,
  buildRunReport,
  createRun,
  followRun,
  openLiveSession,
  openLiveWallet,
  readBalances,
  readRunFacts,
  sendRequest,
  setUpLiveTest,
  withdrawAll,
} from '@aztec-labs/relay-testing/live';
import { jest } from '@jest/globals';
import { join } from 'path';

import { RelayerTest } from './relayer_test.js';

const AZTEC = 10n ** 18n;
const DEPOSIT = 1000n * AZTEC;

// The library that tests relayers on live networks, against real nodes. It only uses public RPCs and its own accounts, as
// it does there: no cheat codes, and no access to the nodes.
//
// RelayerTest: a sequencer without a relayer, and a node with a relayer and a fake prover. Mock gossip, interval
// mining, ethSlot=4s, aztecSlot=12s, epoch=4.
describe('single-node/relayer/live_tests', () => {
  jest.setTimeout(20 * 60 * 1000);

  let t: RelayerTest;
  let signingKey: GrumpkinScalar;
  let session: LiveSession | undefined;

  beforeAll(async () => {
    signingKey = GrumpkinScalar.random();
    const secret = await deriveSecretKeyFromSigningKey(signingKey);
    const address = await getSchnorrInitializerlessAccountContractAddress(signingKey, Fr.ZERO, secret);
    const type = 'schnorr_initializerless' as const;
    t = await RelayerTest.setup({
      additionallyFundedAccounts: [{ secret, signingKey, salt: Fr.ZERO, address, type }],
    });
  });

  afterAll(async () => {
    await session?.close();
    await t?.teardown();
  });

  /** Opens the live tests as a new process would. */
  const openSession = () => {
    const [{ address: account }] = t.context.additionallyFundedAccounts;
    return openLiveSession({
      client: t.anyone,
      node: t.context.aztecNode,
      manifest: t.manifest,
      directory: join(t.context.config.dataDirectory!, 'live-tests'),
      account,
      openWallet: node => openLiveWallet(node, signingKey.toString(), 'schnorr_initializerless'),
      setup: {
        recipient: EthAddress.fromNumber(0xb0b),
        recovery: EthAddress.fromNumber(0xc0c),
        serverHost: 'relay.test',
        unlistedHost: 'unlisted.test',
        salt: Fr.ZERO,
      },
      timeoutS: 5 * 60,
      pollingIntervalS: 1,
      log: t.logger,
    });
  };

  it('sets up its contracts, follows an exit until its relayer is paid, and gets the rest back', async () => {
    // The network has to prove its epochs from the start, as a live one does.
    await t.startRelayer({ relayerSettlementAmountWei: 0n });
    session = await openSession();
    await setUpLiveTest(session, { round: 0, amounts: { combined: DEPOSIT } });

    const { payee, proverId } = t.operator;
    const operators = { ours: { accounts: t.relayerAccounts, payee, proverId } };
    const options = { scenario: 'exit', app: 'combined', windowS: 3600, latencyTip: AZTEC, operators } as const;
    const run = await createRun(session, options);
    await sendRequest(session, run);

    // Another process goes on with it.
    await session.close();
    session = await openSession();
    expect(session.journal.runs).toEqual([run]);
    await followRun(session, run, 10 * 60);

    const facts = await readRunFacts(session, run);
    const balances = await readBalances(session, run.app, operators);
    const report = buildRunReport({ manifest: t.manifest, run, facts, balances });
    expect(report.problems).toEqual([]);
    expect(report.outcome).toMatchObject({
      execution: 'executed',
      executedBy: 'ours',
      provenBy: 'ours',
      latencyTip: 'earned',
      isSettled: true,
    });
    expect(report.balances['ours.payee'].change).toBeGreaterThan(0n);

    const { paid, open } = await withdrawAll(session);
    expect(open).toEqual([]);
    const { reserved, refund } = report.aztec;
    const [{ amount }] = paid;
    expect(paid).toHaveLength(1);
    expect(amount).toBe(DEPOSIT - reserved + refund!);
    expect(await t.getTokens(EthAddress.fromNumber(0xc0c))).toBe(amount);
  });
});
