import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { type Logger, createLogger } from '@aztec-labs/aztec.js/log';
import {
  createNodeClient,
  getReleaseProtocol,
  getSigningClient,
  readManifestFile,
  withSafeErrors,
} from '@aztec-labs/cli/relay/shared';
import { jsonParseWithSchema, jsonStringify } from '@aztec-labs/foundation/json-rpc';
import {
  type LiveOperators,
  type LiveRun,
  type LiveRunOptions,
  type LiveSession,
  type RunFacts,
  type RunReport,
  assertReady,
  buildRunReport,
  createRun,
  findOpenRun,
  followRun,
  liveOperatorsSchema,
  openLiveSession,
  openLiveWallet,
  readBalances,
  sendRequest,
} from '@aztec-labs/relay-testing/live';
import { readFile } from 'fs/promises';

import { type RelayerTestConfig, readRelayerTestConfig } from './config.js';

const HOUR = 3600;

/** The rollup of a public network proves an epoch some time after it ends, and a relayer settles after that. */
const RUN_TIMEOUT_S = 3 * HOUR;

/** Longest time that a test can take, for `jest.setTimeout`. */
export const TEST_TIMEOUT_MS = (RUN_TIMEOUT_S + HOUR) * 1000;

const MAINNET_CHAIN_ID = 1;

/** What a test can choose about its request. */
type RequestOptions = Omit<LiveRunOptions, 'windowS' | 'operators'> & { windowS?: number };

/**
 * The relayers of two operators on a live network that somebody else deployed. `aztec relay-test setup` has to be done.
 * Operator `a` only has a relayer, and operator `b` also has a prover. Jest prints the causes of an error, so none that has
 * the URL of an RPC gets out of here.
 */
export class RelayerNetworkTest {
  private constructor(
    private readonly config: RelayerTestConfig,
    public readonly operators: LiveOperators,
    public session: LiveSession,
    private readonly log: Logger,
  ) {}

  /** Checks the network, the deployment and the accounts. Sends nothing, other than what an earlier test left halfway. */
  public static async open(env: unknown = process.env): Promise<RelayerNetworkTest> {
    const config = readRelayerTestConfig(env);
    const log = createLogger('e2e:spartan-test:relayer');
    const operators = jsonParseWithSchema(await readFile(config.RELAY_TEST_OPERATORS, 'utf8'), liveOperatorsSchema);
    for (const name of ['a', 'b']) {
      if (!operators[name]) {
        throw new Error(`The file of RELAY_TEST_OPERATORS does not have operator ${name}`);
      }
    }
    const session = await withSafeErrors(async () => {
      const session = await openSession(config, log);
      try {
        await assertReady(session);
      } catch (err) {
        await session.close();
        throw err;
      }
      return session;
    });
    return new RelayerNetworkTest(config, operators, session, log);
  }

  public async close(): Promise<void> {
    await this.session.close();
  }

  /** Opens everything again, as another process would. */
  public async reopen(): Promise<void> {
    await this.close();
    this.session = await withSafeErrors(() => openSession(this.config, this.log));
  }

  /** Requests something, or goes on with the request of an earlier test that stopped halfway. */
  public async request({ windowS = 6 * HOUR, ...options }: RequestOptions): Promise<LiveRun> {
    const { session, operators, log } = this;
    return await withSafeErrors(async () => {
      const run =
        findOpenRun(session, options.scenario, options.app) ??
        (await createRun(session, { ...options, windowS, operators }));
      log.info(`Run ${run.id} has request ${run.requestId} of app ${run.app}`);
      await sendRequest(session, run);
      return run;
    });
  }

  /** Waits until a request is settled, saves its report, and checks what is always true. */
  public async waitUntilSettled(run: LiveRun): Promise<RunReport> {
    const { session, log } = this;
    const report = await withSafeErrors(async () => {
      const facts = await followRun(session, run, RUN_TIMEOUT_S);
      const report = await this.report(run, facts);
      log.info(`Report of run ${run.id}: ${await session.journal.saveReport(run.id, jsonStringify(report, true))}`);
      return report;
    });
    expect(report.outcome.isSettled).toBe(true);
    // Executed once at most, the recipient got its tokens, and the vault paid all that the app had reserved.
    expect(report.problems).toEqual([]);
    return report;
  }

  /** Does the two above. */
  public async run(options: RequestOptions): Promise<RunReport> {
    return await this.waitUntilSettled(await this.request(options));
  }

  /**
   * Checks that the tip for a proof went to whoever proved the request first. That can be a prover that is not of the
   * tests, which is right too.
   */
  public expectTipPaid({ outcome, aztec, balances }: RunReport): void {
    expect(outcome.latencyTip).toBe('earned');
    expect(aztec.netLatencyTip).toBeGreaterThan(0n);
    const { change } = balances['b.proverIdInVault'];
    if (outcome.provenBy === 'b') {
      // It is there until somebody collects it.
      const collected = balances['b.proverId'].change;
      expect(change + collected).toBeGreaterThanOrEqual(aztec.netLatencyTip!);
    } else {
      this.log.warn(`The first proof is of ${outcome.provenBy}, which got the tip. Operator b proved nothing in time`);
      expect(change).toBeLessThanOrEqual(0n);
    }
  }

  private async report(run: LiveRun, facts: RunFacts): Promise<RunReport> {
    const { session } = this;
    const balances = await readBalances(session, run.app, run.operators);
    return buildRunReport({ manifest: session.manifest, run, facts, balances });
  }
}

async function openSession(config: RelayerTestConfig, log: Logger): Promise<LiveSession> {
  const manifest = await readManifestFile(config.RELAY_TEST_MANIFEST);
  const { l1ChainId } = manifest;
  if (l1ChainId === MAINNET_CHAIN_ID) {
    throw new Error('These tests never run on L1 mainnet. Use aztec relay-test there, with its limits.');
  }
  const privateKey = config.RELAY_TEST_L1_PRIVATE_KEY;
  return await openLiveSession({
    client: getSigningClient(config.RELAY_TEST_L1_RPC_URLS, l1ChainId, { privateKey, mnemonicIndex: 0 }),
    node: createNodeClient(config.RELAY_TEST_NODE_URL),
    manifest,
    directory: config.RELAY_TEST_DIRECTORY,
    account: AztecAddress.fromStringUnsafe(config.RELAY_TEST_L2_ACCOUNT),
    openWallet: node => openLiveWallet(node, config.RELAY_TEST_L2_SIGNING_KEY, config.RELAY_TEST_L2_ACCOUNT_TYPE),
    protocol: getReleaseProtocol(),
    log,
  });
}
