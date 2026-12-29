import type { ViemClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { RelayExecutorAbi, RelayProofForwarderAbi, RelayVaultAbi } from '@aztec-labs/l1-contracts.js';
import {
  OXIDE_WITHDRAWAL_ADAPTER_ADDRESS,
  type RelayManifest,
  computeRelayContractAddresses,
  computeRelayDomain,
  computeRelayFactoryAddress,
  computeWithdrawalDomain,
  toRelayDeployment,
} from '@aztec-labs/relay-lib';
import { readInRanges } from '@aztec-labs/relay-lib/client';
import { computeContractAddressFromInstance } from '@aztec-labs/stdlib/contract';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client';
import { PublicKeys } from '@aztec-labs/stdlib/keys';
import { getContract } from 'viem';

import {
  findBindingMismatches,
  isSameHex,
  isWrongContractError,
  readRollupBindings,
  readVaultBindings,
} from './bindings.js';
import { RELEASE_CODE, findCodeMismatch } from './code.js';
import { findDeploymentTransaction } from './deploy.js';
import { computeProofForwarderAddress } from './forwarder-address.js';
import { type RollupProtocol, findProtocolMismatches, hasCode, readRegistry } from './network.js';
import type { RelayRelease } from './release.js';
import { findGuardMismatches } from './submission-guard.js';

/** The points that {@link verifyRelayDeployment} checks. */
export type RelayCheckName =
  | 'release'
  | 'chain'
  | 'transaction'
  | 'finality'
  | 'factory code'
  | 'vault code'
  | 'executor code'
  | 'proof forwarder code'
  | 'submission guard code'
  | 'Oxide adapter code'
  | 'factory'
  | 'rollup'
  | 'protocol'
  | 'registry'
  | 'ledger of the vault'
  | 'ledger instance'
  | 'ledger class'
  | 'ledger on L2'
  | 'governance'
  | 'domains'
  | 'executors'
  | 'executor values'
  | 'fees'
  | 'proof forwarder values'
  | 'submission guard values'
  | 'AZTEC token'
  | 'permissions of the executor'
  | 'first deposit';

/** Result of one of the points. */
export type RelayCheck = {
  name: RelayCheckName;
  /** `manual` if a person has to look at what `detail` says. */
  status: 'passed' | 'failed' | 'manual';
  detail: string;
};

/** What is wrong, or nothing. */
type Problem = string | false | undefined;

/** What to check besides the contracts on L1. */
export type VerifyRelayOptions = {
  /** Whether the ledger is not deployed yet, so that nobody can have used the contracts or changed the fees. */
  isNew?: boolean;
  /** Registry of the network, to check that the rollup and the governance are its own. */
  registry?: EthAddress;
  /** Protocol of the release, to check that the rollup has the same one. */
  protocol?: RollupProtocol;
  /** Whether the values of the manifest were read from the same contracts, so that somebody has to compare them. */
  isManifestFromChain?: boolean;
  /** Node of the L2 network, to check the ledger there. */
  node?: Pick<AztecNode, 'getNodeInfo' | 'getContract'>;
};

/**
 * Checks everything about a deployment that a program can, comparing the chain with a manifest and with the code of this
 * release, and lists what a person has to check. It only reads. The deployment is right only if nothing failed.
 * @returns The results. An error means that L1 or the node could not be read.
 */
export async function verifyRelayDeployment(
  client: ViemClient,
  manifest: RelayManifest,
  release: RelayRelease,
  options: VerifyRelayOptions = {},
): Promise<RelayCheck[]> {
  const verifier = new RelayVerifier(client, manifest, release, options);
  await verifier.run();
  return verifier.checks;
}

/** Whether no check failed. Those that a person has to do can still be open. */
export function hasPassed(checks: RelayCheck[]): boolean {
  return checks.length > 0 && checks.every(({ status }) => status !== 'failed');
}

class RelayVerifier {
  public readonly checks: RelayCheck[] = [];

  /**
   * The last final L1 block, if it has the deployment. What does not change after it is read at this block, so that a node
   * that still has a vault that is no longer on the chain cannot answer for the one that is final.
   */
  private finalizedBlock: bigint | undefined;

  constructor(
    private readonly client: ViemClient,
    private readonly manifest: RelayManifest,
    private readonly release: RelayRelease,
    private readonly options: VerifyRelayOptions,
  ) {}

  public async run(): Promise<void> {
    const { manifest, release } = this;
    this.report(
      'release',
      manifest.release === release.release
        ? []
        : [`the manifest is for release ${manifest.release}, and the code to compare with is from ${release.release}`],
      `the contracts are compared with the ones of release ${release.release}`,
    );
    const chainId = await this.client.getChainId();
    if (chainId !== manifest.l1ChainId) {
      this.report('chain', [`the manifest is for L1 chain ${manifest.l1ChainId}, and the RPC for ${chainId}`], '');
      return;
    }
    this.report('chain', [], `L1 chain ${chainId}`);

    const deployedAt = await this.checkTransaction();
    this.checkFactory();
    await this.checkCode('factory code', manifest.factory, 'factory', this.finalizedBlock);
    await this.checkCode('vault code', manifest.vault, 'vault', this.finalizedBlock);
    await this.checkCode('executor code', manifest.executors[0].address, 'executor', this.finalizedBlock);
    await this.checkContract('rollup', () => this.checkVaultBindings());
    await this.checkProtocol();
    await this.checkRegistry();
    await this.checkLedger();
    await this.checkContract('domains', () => this.checkVaultDomains());
    await this.checkContract('executors', () => this.checkExecutors(deployedAt));
    await this.checkContract('executor values', () => this.checkExecutorValues());
    await this.checkContract('fees', () => this.checkFees(deployedAt));
    if (manifest.proofForwarder) {
      await this.checkCode('proof forwarder code', manifest.proofForwarder, 'forwarder');
      await this.checkContract('proof forwarder values', () => this.checkForwarder(manifest.proofForwarder!));
    }
    if (manifest.submissionGuard) {
      await this.checkCode('submission guard code', manifest.submissionGuard, 'submissionGuard');
      await this.checkContract('submission guard values', () => this.checkGuard(manifest.submissionGuard!));
    }
    if (manifest.oxideAdapter) {
      await this.checkCode(
        'Oxide adapter code',
        manifest.oxideAdapter,
        'oxideAdapter',
        undefined,
        !manifest.oxideAdapter.equals(OXIDE_WITHDRAWAL_ADAPTER_ADDRESS) &&
          `it is ${manifest.oxideAdapter}, but relayers only use ${OXIDE_WITHDRAWAL_ADAPTER_ADDRESS}`,
      );
    }
    await this.checkLedgerOnL2();
    this.listManualChecks();
  }

  /** Returns the block from which the vault can have events. */
  private async checkTransaction(): Promise<bigint> {
    const { client, manifest } = this;
    const { factory, vault, preparedAtBlock, transaction: recorded } = manifest;
    const { number: finalized } = await client.getBlock({ blockTag: 'finalized', includeTransactions: false });
    const final = await findDeploymentTransaction(client, manifest, finalized);
    const found = final ?? (await findDeploymentTransaction(client, manifest));
    if (!found) {
      const problem = `there is no deployment of ${vault} by the factory ${factory} after L1 block ${preparedAtBlock}`;
      this.report('transaction', [problem], '');
      return BigInt(preparedAtBlock) + 1n;
    }

    const { hash, blockNumber } = found;
    this.report(
      'transaction',
      [
        recorded && !isSameHex(recorded.hash, hash) && `it is ${hash}, and the manifest has ${recorded.hash}`,
        recorded?.blockNumber !== undefined &&
          recorded.blockNumber !== blockNumber &&
          `it is in L1 block ${blockNumber}, and the manifest has ${recorded.blockNumber}`,
      ],
      `${hash}, in L1 block ${blockNumber}`,
    );

    this.finalizedBlock = final && finalized;
    this.report(
      'finality',
      [
        !final &&
          (finalized < BigInt(blockNumber)
            ? `it is in L1 block ${blockNumber}, and the last final one is ${finalized}`
            : `the RPC did not have it in the final L1 blocks at first, so it may be behind. Try again`),
      ],
      `the deployment is final`,
    );
    return BigInt(blockNumber);
  }

  private async checkCode(
    name: RelayCheckName,
    address: EthAddress,
    contract: keyof typeof RELEASE_CODE,
    blockNumber?: bigint,
    otherProblem?: Problem,
  ) {
    const code = await this.client.getCode({ address: address.toString(), blockNumber });
    const mismatch = findCodeMismatch(code, RELEASE_CODE[contract]);
    this.report(
      name,
      [mismatch && `at ${address}, ${mismatch}`, otherProblem],
      `${address} has the code of this release`,
    );
  }

  /**
   * The factory only creates the contracts of its release, one pair after the other. So with its address and its code, the
   * ones of the vault and the executor say what created them, and only the values that they got are left to check.
   */
  private checkFactory() {
    const { factoryKind, factory, deploymentIndex, vault, executors } = this.manifest;
    const predicted = computeRelayContractAddresses(factory, deploymentIndex);
    const isDevelopment = factoryKind === 'development';
    this.report(
      'factory',
      [
        differs('factory', factory, computeRelayFactoryAddress(factoryKind)),
        differs(`vault of deployment ${deploymentIndex}`, predicted.vault, vault),
        differs(`executor of deployment ${deploymentIndex}`, predicted.executor, executors[0].address),
      ],
      `it is deployment ${deploymentIndex} of the ${factoryKind.toUpperCase()} factory, ${factory}` +
        (isDevelopment ? `. Check that this is only for tests, and do not publish it as a deployment for others` : ''),
      isDevelopment ? 'manual' : 'passed',
    );
  }

  private async checkVaultBindings() {
    const { rollup, rollupVersion, governance, vault, ledger } = this.manifest;
    const { isManifestFromChain } = this.options;
    const actual = await readVaultBindings(this.client, vault, this.finalizedBlock);
    this.report(
      'ledger of the vault',
      [differs('LEDGER', actual.ledger, ledger)],
      `the vault only takes messages from ${ledger}`,
    );

    const kind = (await hasCode(this.client, governance)) ? 'a contract' : 'an account without code';
    this.report(
      'governance',
      [differs('GOVERNANCE', actual.governance, governance)],
      `it is ${governance}, ${kind} on L1. Check that it is the intended one, that it can make calls, and that it will ` +
        `not lose its keys: it can never be changed`,
      'manual',
    );

    const rollupBindings = await readRollupBindings(this.client, rollup, this.finalizedBlock);
    this.report(
      'rollup',
      [
        ...findBindingMismatches(actual, rollupBindings).map(
          ({ name, actual, expected }) => `the ${name} of the vault is ${actual} and not ${expected}`,
        ),
        differs('VERSION', actual.version, rollupVersion),
      ],
      isManifestFromChain
        ? `it is ${rollup}, with version ${rollupVersion}. Check that this is the intended one`
        : `the vault has the values of rollup ${rollup}, with version ${rollupVersion}`,
      isManifestFromChain && !this.options.registry ? 'manual' : 'passed',
    );
  }

  private async checkProtocol() {
    const { rollup } = this.manifest;
    const { protocol } = this.options;
    if (!protocol) {
      this.report('protocol', [], `check that rollup ${rollup} works with this release`, 'manual');
      return;
    }
    const mismatches = await findProtocolMismatches(this.client, rollup, protocol);
    this.report('protocol', mismatches, 'the rollup has the circuits and the protocol contracts of this release');
  }

  private async checkRegistry() {
    const { rollup, rollupVersion, governance } = this.manifest;
    const { registry, isNew } = this.options;
    if (!registry) {
      const detail = `check that rollup ${rollup} is the canonical one of the network, or give the address of the registry`;
      this.report('registry', [], detail, 'manual');
      return;
    }
    await this.checkContract('registry', async () => {
      const state = await readRegistry(this.client, registry, rollupVersion);
      const isCanonical = state.canonicalRollup.equals(rollup);
      const isGovernance = state.governance.equals(governance);
      const notes = [
        !isCanonical && `the canonical rollup is now ${state.canonicalRollup}`,
        !isGovernance && `the governance of the network is ${state.governance}, and the one of the vault ${governance}`,
      ].filter(note => note !== false);
      this.report(
        'registry',
        [
          !state.rollupOfVersion?.equals(rollup) &&
            `the rollup with version ${rollupVersion} is ${state.rollupOfVersion ?? 'unknown'} and not ${rollup}`,
          isNew && !isCanonical && `the canonical rollup is ${state.canonicalRollup} and not ${rollup}`,
        ],
        notes.length === 0 ? `the rollup and the governance are the ones of the network` : notes.join('; '),
        notes.length === 0 ? 'passed' : 'manual',
      );
    });
  }

  private async checkLedger() {
    const { ledger, ledgerInstance, vault } = this.manifest;
    const { originalContractClassId, initializationHash, immutablesHash, publicKeys, deployer } = ledgerInstance;
    const computed = await computeContractAddressFromInstance(ledgerInstance);
    this.report(
      'ledger instance',
      [
        !computed.equals(ledger) && `its address is ${computed} and not ${ledger}`,
        !immutablesHash.equals(vault.toField()) && `it is for the vault ${immutablesHash} and not ${vault}`,
        !initializationHash.isZero() && 'it needs an initialization, which the ledger does not have',
        !deployer.isZero() && `only ${deployer} can deploy it`,
        !(await publicKeys.hash()).equals(await PublicKeys.default().hash()) &&
          'its public keys are not the default ones',
      ],
      `it leads to the address of the ledger`,
    );
    this.report(
      'ledger class',
      [differs('class', originalContractClassId, this.release.ledgerClassId)],
      `${originalContractClassId} is the one of this release`,
    );
  }

  private async checkVaultDomains() {
    const { read } = getContract({ address: this.manifest.vault.toString(), abi: RelayVaultAbi, client: this.client });
    const deployment = toRelayDeployment(this.manifest);
    const blockNumber = this.finalizedBlock;
    this.report(
      'domains',
      [
        differs('DOMAIN', await read.DOMAIN({ blockNumber }), computeRelayDomain(deployment)),
        differs(
          'WITHDRAWAL_DOMAIN',
          await read.WITHDRAWAL_DOMAIN({ blockNumber }),
          computeWithdrawalDomain(deployment),
        ),
      ],
      'requests and withdrawals have the same IDs on both chains',
    );
  }

  /** The constructor of the vault emits an event for its first executor, so its events are only complete with it. */
  private async checkExecutors(deployedAt: bigint) {
    const { executors, vault } = this.manifest;
    const events = await this.readVaultEvents('ExecutionAuthorityRegistered', deployedAt);
    const { read } = getContract({ address: vault.toString(), abi: RelayVaultAbi, client: this.client });
    const problems: Problem[] = [
      this.options.isNew &&
        (executors.length > 1 || events.some(({ args }) => args.id !== 0)) &&
        'a new vault should only have executor 0',
    ];
    for (const { authorityId, address } of executors) {
      problems.push(
        differs(`executor ${authorityId}`, await read.getExecutionAuthority([authorityId]), address),
        !events.some(({ args }) => args.id === authorityId && isSameHex(args.executor, address.toString())) &&
          `the RPC does not have the event that registered executor ${authorityId}`,
      );
    }
    for (const { args } of events) {
      problems.push(
        !executors.some(({ authorityId }) => authorityId === args.id) &&
          `the vault also pays executor ${args.id}, which is ${args.executor}, and the manifest does not have it`,
      );
    }
    this.report('executors', problems, `the vault only pays ${executors.map(({ address }) => address).join(', ')}`);
  }

  private async checkExecutorValues() {
    const { rollup, vault, executors, rollupVersion, ledger } = this.manifest;
    const { outbox } = await readRollupBindings(this.client, rollup, this.finalizedBlock);
    const domain = computeRelayDomain(toRelayDeployment(this.manifest));
    const problems: Problem[] = [];
    const otherCode = [];
    for (const { authorityId, address } of executors) {
      const { read } = getContract({ address: address.toString(), abi: RelayExecutorAbi, client: this.client });
      // The others are registered later, so they may not be in the last final block yet.
      const blockNumber = authorityId === 0 ? this.finalizedBlock : undefined;
      const describe = (problem: Problem) => problem && `executor ${authorityId}: ${problem}`;
      problems.push(
        describe(differs('AUTHORITY_ID', await read.AUTHORITY_ID({ blockNumber }), authorityId)),
        describe(differs('VAULT', await read.VAULT({ blockNumber }), vault)),
        describe(differs('DOMAIN', await read.DOMAIN({ blockNumber }), domain)),
        describe(differs('ROLLUP', await read.ROLLUP({ blockNumber }), rollup)),
      );
      const code = await this.client.getCode({ address: address.toString(), blockNumber });
      if (authorityId !== 0 && findCodeMismatch(code, RELEASE_CODE.executor)) {
        otherCode.push(authorityId);
        continue;
      }
      problems.push(
        describe(differs('VERSION', await read.VERSION({ blockNumber }), rollupVersion)),
        describe(differs('OUTBOX', await read.OUTBOX({ blockNumber }), outbox)),
        describe(differs('LEDGER', await read.LEDGER({ blockNumber }), ledger)),
      );
    }
    this.report(
      'executor values',
      problems,
      otherCode.length === 0
        ? 'they are the ones of the vault'
        : `the code of executor ${otherCode.join(', ')} is not the one of this release. Find out what it is, since ` +
            `requests can choose it`,
      otherCode.length === 0 ? 'passed' : 'manual',
    );
  }

  private async checkFees(deployedAt: bigint) {
    const { read } = getContract({ address: this.manifest.vault.toString(), abi: RelayVaultAbi, client: this.client });
    // The policy of the last possible deadline includes the ones that are not in effect yet.
    const [effectiveAt, bps, recipient] = await read.getFeePolicy([2 ** 40 - 1]);
    const events = await this.readVaultEvents('FeePolicyScheduled', deployedAt);
    const hasFees = events.length > 0 || effectiveAt !== 0 || bps !== 0 || !EthAddress.fromString(recipient).isZero();
    const detail = `the last policy takes ${bps} basis points of the tips for ${recipient}, since time ${effectiveAt}`;
    this.report(
      'fees',
      [hasFees && this.options.isNew && `there should be none yet, but ${detail}`],
      hasFees ? `${detail}. Check that the governance chose it` : 'none is scheduled',
      hasFees ? 'manual' : 'passed',
    );
  }

  private async checkForwarder(address: EthAddress) {
    const { rollup, vault } = this.manifest;
    const { read } = getContract({ address: address.toString(), abi: RelayProofForwarderAbi, client: this.client });
    this.report(
      'proof forwarder values',
      [differs('VAULT', await read.VAULT(), vault), differs('ROLLUP', await read.ROLLUP(), rollup)],
      'it sends proofs to the rollup, and records them in the vault',
    );
  }

  private async checkGuard(address: EthAddress) {
    const { rollup, vault, executors, proofForwarder } = this.manifest;
    const forwarder = proofForwarder ?? computeProofForwarderAddress(vault);
    const expected = { forwarder, rollup, vault, executor: executors[0].address };
    this.report(
      'submission guard values',
      await findGuardMismatches(this.client, address, expected),
      'it sends proofs through the forwarder of the vault, and reads the receipts of its first executor',
    );
  }

  private async checkLedgerOnL2() {
    const { node, isNew } = this.options;
    const { l1ChainId, rollup, rollupVersion, ledger, ledgerInstance } = this.manifest;
    if (isNew) {
      return;
    }
    if (!node) {
      this.report('ledger on L2', [], `check that ${ledger} is deployed, or give the URL of a node`, 'manual');
      return;
    }
    const info = await node.getNodeInfo();
    const problems: Problem[] = [
      differs('L1 chain of the node', info.l1ChainId, l1ChainId),
      differs('rollup of the node', info.l1ContractAddresses.rollupAddress, rollup),
      differs('rollup version of the node', info.rollupVersion, rollupVersion),
    ];
    if (problems.every(problem => !problem)) {
      const instance = await node.getContract(ledger);
      problems.push(
        !instance && `there is no contract at ${ledger}`,
        !!instance && differs('current class', instance.currentContractClassId, ledgerInstance.originalContractClassId),
        !!instance && differs('immutables hash', instance.immutablesHash, ledgerInstance.immutablesHash),
      );
    }
    this.report('ledger on L2', problems, `${ledger} is deployed, with the class of the manifest`);
  }

  private listManualChecks() {
    this.report(
      'AZTEC token',
      [],
      'check its code, and the one behind it if it is a proxy: it transfers exact amounts, and has no pause, fees, hooks ' +
        'or restrictions, nor can anyone add them',
      'manual',
    );
    this.report(
      'permissions of the executor',
      [],
      'check that no contract or account gives it funds, allowances or permissions, since it makes any call that anyone ' +
        'asks for',
      'manual',
    );
    if (!this.options.isNew) {
      this.report(
        'first deposit',
        [],
        'check that a small deposit becomes the balance of an app, that a request of the app is executed and settled, and ' +
          'that a withdrawal brings back the rest',
        'manual',
      );
    }
  }

  private async readVaultEvents<TName extends 'ExecutionAuthorityRegistered' | 'FeePolicyScheduled'>(
    eventName: TName,
    deployedAt: bigint,
  ) {
    const latest = await this.client.getBlockNumber({ cacheTime: 0 });
    return readInRanges(deployedAt, latest, range =>
      this.client.getContractEvents({
        ...range,
        address: this.manifest.vault.toString(),
        abi: RelayVaultAbi,
        eventName,
        strict: true,
      }),
    );
  }

  /** Runs a check that calls contracts, which fails if one of them does not have the functions that it should. */
  private async checkContract(name: RelayCheckName, check: () => Promise<void>) {
    try {
      await check();
    } catch (err) {
      if (!isWrongContractError(err)) {
        throw err;
      }
      this.report(name, ['one of the contracts does not have the functions that it should'], '');
    }
  }

  /** Adds a result, which is a failure if there is any problem. */
  private report(
    name: RelayCheckName,
    problems: Problem[],
    detail: string,
    statusWithoutProblems: 'passed' | 'manual' = 'passed',
  ) {
    const found = problems.filter(problem => !!problem);
    this.checks.push(
      found.length > 0
        ? { name, status: 'failed', detail: found.join('; ') }
        : { name, status: statusWithoutProblems, detail },
    );
  }
}

/** Describes a value that is not the expected one. */
function differs(name: string, actual: unknown, expected: unknown): Problem {
  return !isSameHex(`${actual}`, `${expected}`) && `${name} is ${actual} and not ${expected}`;
}
