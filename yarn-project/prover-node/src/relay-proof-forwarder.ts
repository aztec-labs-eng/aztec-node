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

/** The contract that records proofs in a relay vault, and what it has to be for. */
export type RelayProofForwarder = {
  address: EthAddress;
  /** Whether the operator set the address. If not, it is the one that this release deploys for the vault. */
  isConfigured: boolean;
  rollup: EthAddress;
  /** Not checked if the node does not know it. */
  vault?: EthAddress;
};

/** The address of a forwarder that can be used, or why it cannot be. */
export type RelayProofForwarderCheck = { forwarder: EthAddress } | { problem: string };

/**
 * Checks that a relay proof forwarder is for the rollup and the vault of this node. The proofs go straight to the rollup
 * while it cannot be used, so it goes on checking until then.
 */
export class RelayProofForwarderChecker {
  private readonly checks: RunningPromise;
  /** What the last reads that did not fail said. */
  private isVerified = false;
  /** The vault that the forwarder says that it is for. */
  private vault: string | undefined;
  /** The last result that was logged, to not repeat it with each check. */
  private lastLogged: { problem: string | undefined } | undefined;

  constructor(
    private readonly client: ViemClient,
    private readonly forwarder: RelayProofForwarder,
    private readonly log: Logger,
  ) {
    this.checks = new RunningPromise(() => this.checkUnlessVerified(), log, CHECK_INTERVAL_MS);
  }

  /** Checks the forwarder, and goes on doing so in the background while it cannot be used. Never throws. */
  public async start(): Promise<void> {
    await this.check();
    this.checks.start();
  }

  public async stop(): Promise<void> {
    await this.checks.stop();
  }

  /** Whether the forwarder could be used the last time that it was read. */
  public wasVerified(): boolean {
    return this.isVerified;
  }

  /**
   * Reads the forwarder again. Has to be called before each proof, since an L1 reorg can take back its deployment, and a
   * transaction to an address without a contract succeeds without any effect. Never throws.
   */
  public async check(): Promise<RelayProofForwarderCheck> {
    const { address } = this.forwarder;
    let problem: string | undefined;
    try {
      problem = await this.findProblem();
      this.isVerified = problem === undefined;
    } catch (err) {
      problem = `it could not be read: ${describeErrorWithoutUrls(err)}`;
    }
    this.logChange(problem);
    return problem === undefined ? { forwarder: address } : { problem };
  }

  private async checkUnlessVerified(): Promise<void> {
    if (!this.isVerified) {
      await this.check();
    }
  }

  private logChange(problem: string | undefined): void {
    if (this.lastLogged && this.lastLogged.problem === problem) {
      return;
    }
    this.lastLogged = { problem };
    const { address, isConfigured, rollup, vault: expectedVault } = this.forwarder;
    if (problem === undefined) {
      const context = { forwarder: address, rollup, vault: this.vault };
      this.log.info(`Sending proofs through the relay proof forwarder at ${address}`, context);
      if (!expectedVault) {
        this.log.info(
          `The node cannot check that ${this.vault} is the right vault to record proofs in, since ` +
            `RELAYER_VAULT_ADDRESS is not set`,
          context,
        );
      }
      return;
    }
    const context = { forwarder: address, rollup, vault: expectedVault };
    const message =
      `Cannot use the relay proof forwarder at ${address}, since ${problem}. Proofs go straight to the rollup without ` +
      `being recorded in the relay vault, so their latency tips can be lost`;
    if (isConfigured) {
      this.log.error(`${message}. Check PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS`, undefined, context);
    } else {
      this.log.warn(
        `${message}. It is the one that this release deploys for the vault in RELAYER_VAULT_ADDRESS, with ` +
          `"aztec relay-contracts deploy-forwarder"`,
        context,
      );
    }
  }

  private async findProblem(): Promise<string | undefined> {
    const address = this.forwarder.address.toString();
    const expected = this.forwarder;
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
    if (!expected.rollup.equals(EthAddress.fromString(rollup))) {
      return `its rollup is ${rollup} and not ${expected.rollup}`;
    }
    if (expected.vault && !expected.vault.equals(EthAddress.fromString(vault))) {
      return `its vault is ${vault} and not ${expected.vault}`;
    }
    this.vault = vault;
    return undefined;
  }
}
