import { RollupAbi } from '@aztec-foundation/l1-artifacts';

import type { ViemClient } from '@aztec-labs/ethereum/types';
import { describeErrorWithoutUrls } from '@aztec-labs/ethereum/utils';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';
import { RunningPromise } from '@aztec-labs/foundation/running-promise';
import { RELAY_PROOF_FORWARDER_ABI } from '@aztec-labs/relay-lib';
import { getAbiItem, getContract, toFunctionSelector } from 'viem';

const SUBMIT_PROOF_SELECTOR = toFunctionSelector(getAbiItem({ abi: RollupAbi, name: 'submitEpochRootProof' })).slice(2);

/** How long to wait before checking again a forwarder that cannot be used. */
const CHECK_INTERVAL_MS = 60_000;

/**
 * Checks that the configured relay proof forwarder is for the rollup and the vault of this node. A proof never waits for
 * that: until the forwarder is verified, proofs go straight to the rollup.
 */
export class RelayProofForwarderChecker {
  private readonly checks: RunningPromise;
  private isVerified = false;
  /** The last problem that was logged, to not repeat it with each check. */
  private loggedProblem: string | undefined;

  constructor(
    private readonly client: ViemClient,
    private readonly forwarder: EthAddress,
    /** What the forwarder has to be for. The vault is not checked if the node does not know it. */
    private readonly expected: { rollup: EthAddress; vault?: EthAddress },
    private readonly log: Logger,
  ) {
    this.checks = new RunningPromise(() => this.checkAgain(), log, CHECK_INTERVAL_MS);
  }

  /** Checks the forwarder, and goes on doing so in the background if it cannot be used. Never throws. */
  public async start(): Promise<void> {
    await this.check();
    if (!this.isVerified) {
      this.checks.start();
    }
  }

  public async stop(): Promise<void> {
    await this.checks.stop();
  }

  /** Returns the forwarder if it can be used. */
  public getVerified(): EthAddress | undefined {
    return this.isVerified ? this.forwarder : undefined;
  }

  /** Checks the forwarder, unless it was verified before: what it is for cannot change. */
  public async check(): Promise<void> {
    if (this.isVerified) {
      return;
    }
    const problem = await this.findProblem().catch(err => `it could not be read: ${describeErrorWithoutUrls(err)}`);
    if (problem === undefined) {
      this.isVerified = true;
      this.log.info(`Sending proofs through the relay proof forwarder at ${this.forwarder}`);
    } else if (problem !== this.loggedProblem) {
      this.loggedProblem = problem;
      this.log.error(
        `Cannot use the relay proof forwarder at ${this.forwarder}, since ${problem}. Proofs go to the rollup without ` +
          `being recorded in the relay vault. Check PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS.`,
      );
    }
  }

  private async checkAgain(): Promise<void> {
    await this.check();
    if (this.isVerified) {
      // Not awaited, since it waits for this same function to end.
      void this.checks.stop();
    }
  }

  private async findProblem(): Promise<string | undefined> {
    const address = this.forwarder.toString();
    const code = await this.client.getCode({ address });
    if (!code || code === '0x') {
      return 'there is no contract';
    }
    // The executors of the vault also say which rollup and vault they are for.
    if (!code.includes(SUBMIT_PROOF_SELECTOR)) {
      return 'the contract does not submit proofs';
    }
    const { read } = getContract({ address, abi: RELAY_PROOF_FORWARDER_ABI, client: this.client });
    const [rollup, vault] = await Promise.all([read.ROLLUP(), read.VAULT()]);
    if (!this.expected.rollup.equals(EthAddress.fromString(rollup))) {
      return `its rollup is ${rollup} and not ${this.expected.rollup}`;
    }
    if (this.expected.vault && !this.expected.vault.equals(EthAddress.fromString(vault))) {
      return `its vault is ${vault} and not ${this.expected.vault}`;
    }
    if (!this.expected.vault) {
      this.log.info(
        `The relay proof forwarder at ${address} records proofs in the vault at ${vault}. The node cannot check that ` +
          `this is the right vault, since RELAYER_VAULT_ADDRESS is not set.`,
      );
    }
    return undefined;
  }
}
