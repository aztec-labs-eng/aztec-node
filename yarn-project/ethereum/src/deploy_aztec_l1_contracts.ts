import { SlotNumber } from '@aztec-labs/foundation/branded-types';
import { SecretValue, getActiveNetworkName } from '@aztec-labs/foundation/config';
import { getEnv } from '@aztec-labs/foundation/config/env';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { createLogger } from '@aztec-labs/foundation/log';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import type { Fr } from '@aztec-labs/foundation/schemas';
import { parse as parseToml } from '@iarna/toml';
import { bn254 } from '@noble/curves/bn254';
import type { Abi, Narrow } from 'abitype';
import { execFileSync, spawn } from 'child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'os';
import { basename, dirname, isAbsolute, join, resolve } from 'path';
import readline from 'readline';
import type { Hex } from 'viem';
import { mainnet, sepolia } from 'viem/chains';

import { createEthereumChain, isAnvilTestChain } from './chain.js';
import { createExtendedL1Client } from './client.js';
import { type L1ContractsConfig, assertValidSlotDurations } from './config.js';
import { deployMulticall3 } from './contracts/multicall.js';
import { RollupContract } from './contracts/rollup.js';
import { resolveFoundryBinary } from './foundry_binary.js';
import type { L1ContractAddresses } from './l1_contract_addresses.js';
import { isAmsterdamBlock } from './l1_tx_utils/amsterdam.js';
import type { ExtendedViemWalletClient } from './types.js';

const logger = createLogger('ethereum:deploy_aztec_l1_contracts');

const require = createRequire(import.meta.url);

const JSON_DEPLOY_RESULT_PREFIX = 'JSON DEPLOY RESULT:';

/**
 * Extends a broadcast deadline for a `--slow` broadcast, which waits for each transaction's receipt before sending the
 * next, so on a chain that mines on an interval it needs at least one block per transaction.
 */
export function getSlowBroadcastTimeout(timeout: number | undefined, txCount: number): number | undefined {
  return timeout === undefined ? undefined : timeout + txCount * SLOW_BROADCAST_ALLOWANCE_PER_TX_MS;
}

/** One mainnet slot per transaction, which also covers the slowest anvil block intervals the tests use. */
const SLOW_BROADCAST_ALLOWANCE_PER_TX_MS = 12_000;

/** Returns the broadcast deadline, with an optional environment override in milliseconds. */
export function getForgeBroadcastTimeout(
  chainId: number,
  value = getEnv().FORGE_BROADCAST_TIMEOUT_MS,
): number | undefined {
  if (value === undefined || value === '') {
    return isAnvilTestChain(chainId) ? 120_000 : undefined;
  }
  const timeout = Number(value);
  if (!Number.isSafeInteger(timeout) || timeout < 0 || timeout > 2_147_483_647) {
    throw new Error('FORGE_BROADCAST_TIMEOUT_MS must be an integer between 0 and 2147483647');
  }
  return timeout === 0 ? undefined : timeout;
}

/** Returns Forge broadcast flags for the target chain and artifact EVM version. */
export function getForgeBroadcastArgs(l1ContractsPath: string, chainId: number): string[] {
  const broadcastArgs = ['--broadcast', '--disable-external-identification'];
  if (chainId !== sepolia.id) {
    return broadcastArgs;
  }

  const foundryToml = readFileSync(join(l1ContractsPath, 'foundry.toml'), 'utf-8');
  const profile = parseToml(foundryToml).profile;
  const defaultProfile = typeof profile === 'object' && 'default' in profile ? profile.default : undefined;
  const evmVersion =
    defaultProfile && typeof defaultProfile === 'object' && 'evm_version' in defaultProfile
      ? defaultProfile.evm_version
      : undefined;
  if (typeof evmVersion !== 'string' || !evmVersion) {
    throw new Error('L1 deployment artifacts do not specify an EVM version');
  }

  // Plan with the artifact's EVM target; --skip-simulation makes Forge estimate each send through RPC.
  return [...broadcastArgs, '--hardfork', evmVersion, '--skip-simulation'];
}

/**
 * Runs a process and parses JSON deploy results from stdout.
 * Lines starting with JSON_DEPLOY_RESULT_PREFIX are parsed and returned.
 * All other stdout goes to logger.info, stderr goes to logger.warn.
 */
export function runProcess<T>(
  command: string,
  args: string[],
  env: Record<string, string | undefined>,
  cwd: string,
  timeoutMs?: number,
): Promise<T | undefined> {
  const { promise, resolve, reject } = promiseWithResolvers<T | undefined>();
  const proc = spawn(command, args, {
    cwd,
    env: { ...getEnv(), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let result: T | undefined;
  let parseError: Error | undefined;
  let settled = false;
  let timedOut = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const timeoutTimer = timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        proc.kill('SIGTERM');
        killTimer = setTimeout(() => proc.kill('SIGKILL'), 1000);
      }, timeoutMs)
    : undefined;

  const clearTimers = () => {
    clearTimeout(timeoutTimer);
    clearTimeout(killTimer);
  };
  const rejectProcess = (error: Error) => {
    if (preparedDeployDirs.get(cwd) === 'recoverable') {
      preparedDeployDirs.delete(cwd);
      error.message += `; deployment artifacts preserved at ${cwd}. Transactions may already have been broadcast.`;
    }
    reject(error);
  };

  readline.createInterface({ input: proc.stdout }).on('line', line => {
    const trimmedLine = line.trim();
    if (trimmedLine.startsWith(JSON_DEPLOY_RESULT_PREFIX)) {
      const jsonStr = trimmedLine.slice(JSON_DEPLOY_RESULT_PREFIX.length).trim();
      try {
        result = JSON.parse(jsonStr);
      } catch {
        parseError = new Error(`Failed to parse deploy result JSON: ${jsonStr.slice(0, 200)}`);
      }
    } else {
      logger.info(line);
    }
  });
  readline.createInterface({ input: proc.stderr }).on('line', logger.warn.bind(logger));

  proc.on('error', error => {
    if (settled) {
      return;
    }
    settled = true;
    clearTimers();
    rejectProcess(new Error(`Failed to spawn ${command}: ${error.message}`));
  });

  proc.on('close', (code, signal) => {
    if (settled) {
      return;
    }
    settled = true;
    clearTimers();
    if (timedOut) {
      rejectProcess(new Error(`${command} timed out after ${timeoutMs}ms (signal ${signal ?? 'none'})`));
    } else if (signal) {
      rejectProcess(new Error(`${command} terminated by signal ${signal}`));
    } else if (code !== 0) {
      rejectProcess(new Error(`${command} exited with code ${code}`));
    } else if (parseError) {
      rejectProcess(parseError);
    } else {
      resolve(result);
    }
  });

  return promise;
}

/**
 * Multiplier (in percent) applied to forge's simulated gas when dry-running against a Glamsterdam chain. Forge simulates
 * with a pre-Glamsterdam gas schedule, which undercounts contract creation by up to ~8x once state growth is repriced.
 */
const GLAMSTERDAM_GAS_ESTIMATE_MULTIPLIER = 1000;

/** Activates queued initial validators after a deploy. Only present in l1-contracts releases that need it. */
const FLUSH_ENTRY_QUEUE_SCRIPT = 'script/deploy/FlushEntryQueue.s.sol';

/** Arguments for broadcasting an l1-contracts forge script. */
type ForgeScriptBroadcastArgs = {
  forgeBin: string;
  l1ContractsPath: string;
  script: string;
  privateKey: Hex;
  rpcUrl: string;
  l1Client: ExtendedViemWalletClient;
  env: Record<string, string | undefined>;
  verify?: boolean;
};

/**
 * Broadcasts a forge script and returns its parsed deploy result.
 *
 * On chains that run Glamsterdam, forge's own gas limits make contract creations run out of gas, and RPC gas estimation
 * is no fallback since the largest deployments need more gas than RPC nodes allow for eth_estimateGas. Instead we
 * dry-run the script with an inflated gas multiplier, clamp every gas limit so it fits in a block, and broadcast the
 * edited sequence with `--resume`.
 */
async function runForgeScriptBroadcast<T extends { rollupAddress: Hex }>(
  args: ForgeScriptBroadcastArgs,
): Promise<T | undefined> {
  const { forgeBin, l1ContractsPath, script, privateKey, rpcUrl, l1Client, env } = args;
  const baseArgs = ['script', script, '--sig', 'run()', '--private-key', privateKey, '--rpc-url', rpcUrl];
  const verifyArgs = args.verify ? ['--verify'] : [];
  const chainId = await l1Client.getChainId();
  const broadcastArgs = getForgeBroadcastArgs(l1ContractsPath, chainId);
  const timeout = getForgeBroadcastTimeout(chainId);

  const latestBlock = await l1Client.request({ method: 'eth_getBlockByNumber', params: ['latest', false] });
  let result: T | undefined;
  if (!latestBlock || !isAmsterdamBlock(latestBlock)) {
    result = await runProcess<T>(
      forgeBin,
      [...baseArgs, ...broadcastArgs, ...verifyArgs],
      env,
      l1ContractsPath,
      timeout,
    );
  } else {
    logger.info(`Dry-running ${script} to plan Glamsterdam gas limits`);
    result = await runProcess<T>(
      forgeBin,
      [
        ...baseArgs,
        ...broadcastArgs.filter(arg => arg !== '--broadcast' && arg !== '--skip-simulation'),
        '--gas-estimate-multiplier',
        String(GLAMSTERDAM_GAS_ESTIMATE_MULTIPLIER),
      ],
      env,
      l1ContractsPath,
    );

    // Leave headroom for the block gas limit drifting down before the last tx lands.
    const maxTxGas = (BigInt(latestBlock.gasLimit) * 99n) / 100n;
    const sequencePath = join(
      l1ContractsPath,
      'broadcast',
      basename(script),
      String(chainId),
      'dry-run',
      'run-latest.json',
    );
    const sequence = JSON.parse(readFileSync(sequencePath, 'utf-8'));
    for (const tx of sequence.transactions) {
      const gas = BigInt(tx.transaction.gas);
      tx.transaction.gas = `0x${(gas < maxTxGas ? gas : maxTxGas).toString(16)}`;
    }
    // Forge 1.8 resumes from a recovery snapshot under cache/ (fingerprinted, so it cannot be edited) instead of from the
    // broadcast file, and would send the unclamped limits, some larger than a block. Dropping the snapshot and the
    // generation the exported files point at makes it resume from the edited broadcast file, as older forge versions did.
    delete sequence.recovery_generation;
    writeFileSync(sequencePath, JSON.stringify(sequence, null, 2));
    const cacheDir = join(l1ContractsPath, 'cache', basename(script), String(chainId), 'dry-run');
    const sensitivePath = join(cacheDir, 'run-latest.json');
    if (existsSync(sensitivePath)) {
      const sensitive = JSON.parse(readFileSync(sensitivePath, 'utf-8'));
      delete sensitive.recovery_generation;
      writeFileSync(sensitivePath, JSON.stringify(sensitive, null, 2));
    }
    rmSync(join(cacheDir, 'run-latest.json.recovery.json'), { force: true });

    logger.info(`Broadcasting ${sequence.transactions.length} transactions from ${script}`, { maxTxGas });
    // --slow waits for each receipt before sending the next tx, so the sender only needs balance for one gas limit at a
    // time and a block-sized tx is not queued behind others from the same sender.
    await runProcess(
      forgeBin,
      [...baseArgs, ...broadcastArgs, '--resume', '--slow', ...verifyArgs],
      env,
      l1ContractsPath,
      getSlowBroadcastTimeout(timeout, sequence.transactions.length),
    );
  }

  // l1-contracts releases that ship this script no longer activate initial validators inside the deploy, and rely on
  // the broadcast wrapper flushing the entry queue afterwards; we bypassed it, so flush here. Older releases flush inline.
  if (
    result &&
    hasInitialValidators(env.INITIAL_VALIDATORS) &&
    existsSync(join(l1ContractsPath, FLUSH_ENTRY_QUEUE_SCRIPT))
  ) {
    logger.info(`Flushing the entry queue of rollup ${result.rollupAddress}`);
    // flushEntryQueue needs a gas floor left before every deposit, which forge's simulated gas does not cover, so the
    // limits come from eth_estimateGas instead. Each flush tx stays well under the RPC estimate cap.
    await runProcess(
      forgeBin,
      [
        'script',
        `${FLUSH_ENTRY_QUEUE_SCRIPT}:FlushEntryQueue`,
        '--sig',
        'run(address)',
        result.rollupAddress,
        '--private-key',
        privateKey,
        '--rpc-url',
        rpcUrl,
        ...broadcastArgs.filter(arg => arg !== '--skip-simulation'),
        '--skip-simulation',
      ],
      env,
      l1ContractsPath,
      timeout,
    );
  }
  return result;
}

function hasInitialValidators(initialValidatorsJson: string | undefined): boolean {
  const parsed: unknown = JSON.parse(initialValidatorsJson ?? '[]');
  return Array.isArray(parsed) && parsed.length > 0;
}

// Covers an edge where where we may have a cached BlobLib that is not meant for production.
// Despite the profile apparently sometimes cached code remains (so says Lasse after his ignition-monorepo arc).
async function maybeForgeForceProductionBuild(
  forgeBin: string,
  l1ContractsPath: string,
  script: string,
  chainId: number,
) {
  if (chainId === mainnet.id) {
    logger.info(`Recompiling ${script} with production profile for mainnet deployment`);
    logger.info('This may take a minute but ensures production BlobLib is used.');
    await runProcess(forgeBin, ['build', script, '--force'], { FOUNDRY_PROFILE: 'production' }, l1ContractsPath);
  }
}

// Validator types for initial validator setup
export interface G2PointJson {
  x0: string;
  x1: string;
  y0: string;
  y1: string;
}

/**
 * Validator data passed to Solidity for registration.
 * Solidity will derive publicKeyG1 and proofOfPossession from the privateKey.
 */
export interface ValidatorJson {
  attester: string;
  withdrawer: string;
  /** BN254 secret key (private key) */
  privateKey: string;
  /** Pre-computed G2 public key (cannot be computed in Solidity) */
  publicKeyInG2: G2PointJson;
}

/**
 * Gets the path to the l1-contracts foundry artifacts directory bundled inside @aztec-foundation/l1-artifacts.
 * Resolved through the package (its "." export -> dest/index.js) so it works whether the package is
 * linked via portal (monorepo) or installed under node_modules (published npm) — resolution follows
 * the symlink in the portal case. The bundled foundry subtree sits alongside dest/, at <pkg>/l1-contracts.
 */
export function getL1ContractsPath(): string {
  return resolve(dirname(require.resolve('@aztec-foundation/l1-artifacts')), '..', 'l1-contracts');
}

const preparedDeployDirs = new Map<string, 'temporary' | 'recoverable'>();

function cleanupDeployDir(directory: string) {
  if (!preparedDeployDirs.has(directory)) {
    return;
  }
  try {
    rmSync(directory, { recursive: true, force: true });
    preparedDeployDirs.delete(directory);
  } catch (err) {
    logger.warn('Failed to remove deployment directory', { directory, err });
  }
}

process.once('exit', () => {
  for (const directory of preparedDeployDirs.keys()) {
    cleanupDeployDir(directory);
  }
});

/**
 * Prepares a temp directory for forge deployment.
 * Copies all artifacts with preserved timestamps (required for forge cache validity).
 * A fresh broadcast/ directory is created for deployment outputs.
 * Standalone callers keep the directory until process exit, or longer if a broadcast fails.
 */
export function prepareL1ContractsForDeployment(): string {
  return prepareDeploymentDirectory().path;
}

function prepareDeploymentDirectory(chainId?: number) {
  const basePath = getL1ContractsPath();
  logger.verbose(`Preparing L1 contracts from: ${basePath}`);
  const tempDir = mkdtempSync(join(tmpdir(), '.foundry-deploy-'));
  logger.verbose(`Created temp directory for deployment: ${tempDir}`);
  // Keep recovery files for CLI broadcasts, even when the operator targets a local chain.
  const testDeployment = getEnv().JEST_WORKER_ID && chainId !== undefined && isAnvilTestChain(chainId);
  preparedDeployDirs.set(tempDir, testDeployment ? 'temporary' : 'recoverable');
  try {
    copyDeploymentArtifacts(basePath, tempDir);
  } catch (err) {
    cleanupDeployDir(tempDir);
    throw err;
  }
  return { path: tempDir, [Symbol.dispose]: () => cleanupDeployDir(tempDir) };
}

function copyDeploymentArtifacts(basePath: string, tempDir: string) {
  // Copy all dirs with preserved timestamps (required for forge cache validity)
  const copyOpts = { recursive: true, preserveTimestamps: true };
  cpSync(join(basePath, 'out'), join(tempDir, 'out'), copyOpts);
  cpSync(join(basePath, 'lib'), join(tempDir, 'lib'), copyOpts);
  cpSync(join(basePath, 'cache'), join(tempDir, 'cache'), copyOpts);
  cpSync(join(basePath, 'src'), join(tempDir, 'src'), copyOpts);
  cpSync(join(basePath, 'script'), join(tempDir, 'script'), copyOpts);
  cpSync(join(basePath, 'generated'), join(tempDir, 'generated'), copyOpts);
  // Kludge: copy test/ to appease forge cache which references test/shouting.t.sol
  cpSync(join(basePath, 'test'), join(tempDir, 'test'), copyOpts);
  cpSync(join(basePath, 'foundry.lock'), join(tempDir, 'foundry.lock'));

  // Update foundry.toml to use absolute path to solc binary (avoids copying to noexec tmpfs)
  const foundryTomlPath = join(basePath, 'foundry.toml');
  let foundryToml = readFileSync(foundryTomlPath, 'utf-8');
  const solcPathMatch = foundryToml.match(/solc\s*=\s*"\.\/solc-([^"]+)"/);
  // Did we find a hardcoded solc path that we need to make absolute?
  // This code path happens in CI currently as we bundle solc there to avoid race conditions when
  // downloading solc.
  if (solcPathMatch) {
    const solcVersion = solcPathMatch[1];
    const absoluteSolcPath = join(basePath, `solc-${solcVersion}`);
    foundryToml = foundryToml.replace(/solc\s*=\s*"\.\/solc-[^"]+"/, `solc = "${absoluteSolcPath}"`);
    logger.verbose(`Updated solc path in foundry.toml to: ${absoluteSolcPath}`);
  }

  const cachePath = join(tempDir, FORGE_CACHE_FILE);
  const cache: ForgeCache = JSON.parse(readFileSync(cachePath, 'utf-8'));
  if (!cache.preprocessed) {
    // A cache written without test preprocessing is only accepted by forge 1.8 if dynamic test linking is off. Test
    // preprocessing does not affect the contracts and scripts we deploy.
    foundryToml = foundryToml.replace(/^\[profile\.default\]$/m, '$&\ndynamic_test_linking = false');
  }
  writeFileSync(join(tempDir, 'foundry.toml'), foundryToml);

  try {
    patchForgeCache(tempDir, cache);
  } catch (err) {
    logger.warn(`Failed to patch the forge cache, forge will recompile the L1 contracts`, { err });
  }

  mkdirSync(join(tempDir, 'broadcast'));
}

const FORGE_CACHE_FILE = join('cache', 'solidity-files-cache.json');

/** The fields of forge's `solidity-files-cache.json` that depend on the forge version or the project location. */
type ForgeCache = {
  profiles?: Record<string, { solc?: Record<string, unknown> }>;
  remappings?: string[];
  preprocessed?: boolean;
};

/**
 * Makes the forge build cache shipped in l1-artifacts valid in a deploy directory, so forge uses the shipped artifacts
 * instead of recompiling all L1 contracts, which takes ~10s per process and yields bytecode with a different metadata
 * hash than the published one.
 *
 * Since 1.8, forge stores the absolute remappings of the project in its cache, and discards a cache whose remappings do
 * not match the current project root. So a cache written in the directory where l1-artifacts was built never matches a
 * copy of it. We regenerate the remappings for the deploy directory in the format forge writes them, which lists every
 * context remapping twice: once with a relative context and once with an absolute one.
 *
 * Caches written by forge before 1.8 also lack the `viaSSACFG` and `experimental` solc settings, and need dynamic test
 * linking disabled (see `prepareL1ContractsForDeployment`).
 *
 * TODO: Once l1-artifacts is built with forge 1.8.5 or later, remove the `viaSSACFG`/`experimental` backfill and the
 * `dynamic_test_linking = false` override, as such caches already carry both settings and record `preprocessed: true`.
 * Keep the remappings rewrite: a forge 1.8 cache stays tied to the directory where it was written.
 */
function patchForgeCache(deployDir: string, cache: ForgeCache) {
  const root = realpathSync(deployDir);
  const remappings = execFileSync(resolveFoundryBinary('forge'), ['remappings'], { cwd: root, encoding: 'utf-8' })
    .split('\n')
    .filter(line => line.trim())
    .flatMap(line => {
      const separator = line.indexOf('=');
      const context = line.slice(0, separator).trim();
      const target = line.slice(separator + 1).trim();
      const absoluteTarget = isAbsolute(target) ? target : `${root}/${target}`;
      const remapping = `${context}=${absoluteTarget}`;
      return context.includes(':') ? [remapping, `${root}/${remapping}`] : [remapping];
    });

  for (const profile of Object.values(cache.profiles ?? {})) {
    if (profile.solc) {
      profile.solc.viaSSACFG ??= false;
      profile.solc.experimental ??= false;
    }
  }
  cache.remappings = remappings;

  const cachePath = join(deployDir, FORGE_CACHE_FILE);
  const { atime, mtime } = statSync(cachePath);
  writeFileSync(cachePath, JSON.stringify(cache));
  utimesSync(cachePath, atime, mtime);
}

/**
 * Computes the validator data for passing to Solidity.
 * Only computes the G2 public key (which requires scalar multiplication on G2, not available in EVM).
 * Solidity will derive G1 public key and proof of possession from the private key.
 */
export function computeValidatorData(operator: Operator): ValidatorJson {
  const privateKey = operator.bn254SecretKey.getValue();

  // Compute G2 public key: pk2 = privateKey * G2
  // This is the only computation we need to do in TypeScript since G2 scalar mul
  // is not available as an EVM precompile
  const publicKeyG2 = bn254.G2.ProjectivePoint.BASE.multiply(privateKey);
  const publicKeyG2Affine = publicKeyG2.toAffine();

  return {
    attester: operator.attester.toString(),
    withdrawer: operator.withdrawer.toString(),
    privateKey: privateKey.toString(),
    publicKeyInG2: {
      x0: publicKeyG2Affine.x.c0.toString(),
      x1: publicKeyG2Affine.x.c1.toString(),
      y0: publicKeyG2Affine.y.c0.toString(),
      y1: publicKeyG2Affine.y.c1.toString(),
    },
  };
}

/**
 * Deployed addresses from the rollup upgrade deployment.
 */
export interface RollupUpgradeAddresses {
  rollupAddress: string;
  verifierAddress: string;
  inboxAddress: string;
  outboxAddress: string;
  feeJuicePortalAddress: string;
  rollupVersion: number;
}

/**
 * Return type for rollup upgrade via forge.
 */
export interface ForgeRollupUpgradeResult {
  rollupAddress: Hex;
  verifierAddress: Hex;
  inboxAddress: Hex;
  outboxAddress: Hex;
  feeJuicePortalAddress: Hex;
  rollupVersion: number;
}

export interface ForgeL1ContractsDeployResult extends ForgeRollupUpgradeResult {
  registryAddress: Hex;
  feeAssetAddress: Hex;
  stakingAssetAddress: Hex;
  gseAddress?: Hex;
  rewardDistributorAddress: Hex;
  coinIssuerAddress: Hex;
  governanceProposerAddress: Hex;
  governanceAddress: Hex;
  dateGatedRelayerAddress?: Hex;
  feeAssetHandlerAddress?: Hex;
  stakingAssetHandlerAddress?: Hex;
  zkPassportVerifierAddress?: Hex;
}

/**
 * Deploys L1 contracts using forge and returns a result compatible with the TypeScript deployAztecL1Contracts function.
 * This queries the Rollup contract to get the inbox, outbox, and feeJuicePortal addresses.
 *
 * All configuration is passed via environment variables to the forge script. The DeploymentConfiguration.sol
 * contract reads these values and applies defaults for any unspecified parameters.
 *
 * @param rpcUrl - The RPC URL to use
 * @param privateKey - The private key for the deployer (with 0x prefix)
 * @param options - Additional deployment options (all optional with sensible defaults)
 * @returns The deployment result with all contract addresses and an l1Client
 */
export async function deployAztecL1Contracts(
  rpcUrl: string,
  privateKey: `0x${string}`,
  chainId: number,
  args: DeployAztecL1ContractsArgs,
): Promise<DeployAztecL1ContractsReturnType> {
  logger.info(`Deploying L1 contracts with config: ${jsonStringify(args)}`);
  assertValidSlotDurations(args);
  if (args.initialValidators && args.initialValidators.length > 0 && args.existingTokenAddress) {
    throw new Error(
      'Cannot deploy with both initialValidators and existingTokenAddress. ' +
        'Initial validator funding requires minting tokens, which is not possible with an external token.',
    );
  }
  const chain = createEthereumChain([rpcUrl], chainId);

  const l1Client = createExtendedL1Client([rpcUrl], privateKey, chain.chainInfo);
  const rpcCall = async (method: string, params: any[]) => {
    logger.info(`Calling ${method} with params: ${JSON.stringify(params)}`);
    return await l1Client.transport.request({ method, params });
  };

  logger.verbose(`Deploying contracts from ${l1Client.account.address.toString()}`);

  // Deploy multicall3 if it does not exist in this network
  // Sepolia and mainnet will have this.
  await deployMulticall3(l1Client, logger);

  if (isAnvilTestChain(chainId)) {
    try {
      // We are assuming that you are running this on a local anvil node which have 1s block times
      // To align better with actual deployment, we update the block interval to 12s
      await rpcCall('anvil_setBlockTimestampInterval', [args.ethereumSlotDuration]);
      logger.warn(`Set block interval to ${args.ethereumSlotDuration}`);
    } catch (e) {
      logger.error(`Error setting block interval: ${e}`);
    }
  }

  // Use foundry-artifacts from l1-artifacts package
  using deployment = prepareDeploymentDirectory(chainId);
  const l1ContractsPath = deployment.path;

  const forgeBin = resolveFoundryBinary('forge');
  const FORGE_SCRIPT = 'script/deploy/DeployAztecL1Contracts.s.sol';
  await maybeForgeForceProductionBuild(forgeBin, l1ContractsPath, FORGE_SCRIPT, chainId);

  // Verify contracts on Etherscan when on mainnet/sepolia and ETHERSCAN_API_KEY is available.
  const isVerifiableChain = chainId === mainnet.id || chainId === sepolia.id;
  const shouldVerify = isVerifiableChain && !!getEnv().ETHERSCAN_API_KEY;

  if (isVerifiableChain && !getEnv().ETHERSCAN_API_KEY) {
    logger.warn(
      `Deploying to chain ${chainId} (${chainId === mainnet.id ? 'mainnet' : 'sepolia'}) without ETHERSCAN_API_KEY. ` +
        `Contracts will NOT be verified on Etherscan. Set ETHERSCAN_API_KEY environment variable to enable verification.`,
    );
  }

  const result = await runForgeScriptBroadcast<ForgeL1ContractsDeployResult>({
    forgeBin,
    l1ContractsPath,
    script: FORGE_SCRIPT,
    privateKey,
    rpcUrl,
    l1Client,
    verify: shouldVerify,
    env: {
      // Env vars required by l1-contracts/script/deploy/DeploymentConfiguration.sol.
      NETWORK: getActiveNetworkName(),
      FOUNDRY_PROFILE: chainId === mainnet.id ? 'production' : undefined,
      ...getDeployAztecL1ContractsEnvVars(args),
    },
  });
  if (!result) {
    throw new Error('Forge script did not output deployment result');
  }
  logger.info(`Deployed L1 contracts with L1 addresses: ${jsonStringify(result)}`);

  const rollup = new RollupContract(l1Client, result.rollupAddress);

  // The entry queue flush refunds a deposit that fails (e.g. a BLS key whose proof of possession exceeds the GSE gas
  // cap) instead of reverting, so a dropped validator would otherwise only surface later as a missing committee. The
  // flush admits at most one epoch's budget, so validators beyond it legitimately stay queued for a later flush.
  const expectedAttesterCount = args.initialValidators?.length ?? 0;
  if (expectedAttesterCount > 0) {
    const [activeAttesterCount, queuedAttesterCount] = await Promise.all([
      rollup.getActiveAttesterCount(),
      rollup.getEntryQueueLength(),
    ]);
    if (activeAttesterCount + queuedAttesterCount !== expectedAttesterCount) {
      throw new Error(
        `Deployed rollup ${result.rollupAddress} activated ${activeAttesterCount} and queued ${queuedAttesterCount} of ${expectedAttesterCount} initial validators; the entry queue flush dropped the rest`,
      );
    }
  }

  if (isAnvilTestChain(chainId)) {
    // @note  We make a time jump PAST the very first slot to not have to deal with the edge case of the first slot.
    //        The edge case being that the genesis block is already occupying slot 0, so we cannot have another block.
    try {
      // Need to get the time
      const currentSlot = await rollup.getSlotNumber();

      if (currentSlot === 0) {
        const ts = Number(await rollup.getTimestampForSlot(SlotNumber(1)));
        await rpcCall('evm_setNextBlockTimestamp', [ts]);
        await rpcCall('hardhat_mine', [1]);
        const currentSlot = await rollup.getSlotNumber();

        if (currentSlot !== 1) {
          throw new Error(`Error jumping time: current slot is ${currentSlot}`);
        }
        logger.info(`Jumped to slot 1`);
      }
    } catch (e) {
      throw new Error(`Error jumping time: ${e}`);
    }
  }

  return {
    l1Client,
    rollupVersion: result.rollupVersion,
    l1ContractAddresses: {
      rollupAddress: EthAddress.fromString(result.rollupAddress),
      registryAddress: EthAddress.fromString(result.registryAddress),
      inboxAddress: EthAddress.fromString(result.inboxAddress),
      outboxAddress: EthAddress.fromString(result.outboxAddress),
      feeJuiceAddress: EthAddress.fromString(result.feeAssetAddress),
      feeJuicePortalAddress: EthAddress.fromString(result.feeJuicePortalAddress),
      coinIssuerAddress: EthAddress.fromString(result.coinIssuerAddress),
      rewardDistributorAddress: EthAddress.fromString(result.rewardDistributorAddress),
      governanceProposerAddress: EthAddress.fromString(result.governanceProposerAddress),
      governanceAddress: EthAddress.fromString(result.governanceAddress),
      stakingAssetAddress: EthAddress.fromString(result.stakingAssetAddress),
      feeAssetHandlerAddress: result.feeAssetHandlerAddress
        ? EthAddress.fromString(result.feeAssetHandlerAddress)
        : undefined,
      stakingAssetHandlerAddress: result.stakingAssetHandlerAddress
        ? EthAddress.fromString(result.stakingAssetHandlerAddress)
        : undefined,
      zkPassportVerifierAddress: result.zkPassportVerifierAddress
        ? EthAddress.fromString(result.zkPassportVerifierAddress)
        : undefined,
      gseAddress: result.gseAddress ? EthAddress.fromString(result.gseAddress) : undefined,
      dateGatedRelayerAddress: result.dateGatedRelayerAddress
        ? EthAddress.fromString(result.dateGatedRelayerAddress)
        : undefined,
    },
  };
}

export const DEPLOYER_ADDRESS: Hex = '0x4e59b44847b379578588920cA78FbF26c0B4956C';

export type Operator = {
  attester: EthAddress;
  withdrawer: EthAddress;
  bn254SecretKey: SecretValue<bigint>;
};

/**
 * Return type of the deployAztecL1Contracts function.
 */
export type DeployAztecL1ContractsReturnType = {
  /** Extended Wallet Client Type. */
  l1Client: ExtendedViemWalletClient;
  /** The currently deployed l1 contract addresses */
  l1ContractAddresses: L1ContractAddresses;
  /** Version of the current rollup contract. */
  rollupVersion: number;
};

export interface LinkReferences {
  [fileName: string]: {
    [contractName: string]: ReadonlyArray<{
      start: number;
      length: number;
    }>;
  };
}

export interface Libraries {
  linkReferences: LinkReferences;
  libraryCode: Record<string, ContractArtifacts>;
}

/**
 * Contract artifacts
 */
export interface ContractArtifacts<TAbi extends Abi | readonly unknown[] = Abi> {
  /**
   * The contract name.
   */
  name: string;
  /**
   * The contract abi.
   */
  contractAbi: Narrow<TAbi>;
  /**
   * The contract bytecode
   */
  contractBytecode: Hex;
  /**
   * The contract libraries
   */
  libraries?: Libraries;
}

export type VerificationLibraryEntry = {
  file: string;
  contract: string;
  address: string;
};

export type VerificationRecord = {
  name: string;
  address: string;
  constructorArgsHex: Hex;
  libraries: VerificationLibraryEntry[];
};

export interface DeployAztecL1ContractsArgs
  extends Omit<
    L1ContractsConfig,
    | 'gasLimitBufferPercentage'
    | 'maxGwei'
    | 'maxBlobGwei'
    | 'priorityFeeBumpPercentage'
    | 'priorityFeeRetryBumpPercentage'
    | 'minimumPriorityFeePerGas'
    | 'maxSpeedUpAttempts'
    | 'checkIntervalMs'
    | 'stallTimeMs'
    | 'txTimeoutMs'
    | 'cancelTxOnTimeout'
    | 'txCancellationFinalTimeoutMs'
    | 'txUnseenConsideredDroppedMs'
    | 'enableDelayer'
    | 'txDelayerMaxInclusionTimeIntoSlot'
  > {
  /** The vk tree root. */
  vkTreeRoot: Fr;
  /** The hash of the protocol contracts. */
  protocolContractsHash: Fr;
  /** The genesis root of the archive tree. */
  genesisArchiveRoot: Fr;
  /** The initial validators for the rollup contract. */
  initialValidators?: Operator[];
  /** The initial balance of the fee juice portal. This is the amount of fee juice that is prefunded to accounts */
  feeJuicePortalInitialBalance?: bigint;
  /** Whether to deploy the real verifier or the mock verifier */
  realVerifier?: boolean;
  /** The zk passport args */
  zkPassportArgs?: ZKPassportArgs;
  /** If provided, use this token for BOTH fee and staking assets (skip deployments) */
  existingTokenAddress?: EthAddress;
}

export interface ZKPassportArgs {
  /** The domain of the zk passport (url) */
  zkPassportDomain?: string;
  /** The scope of the zk passport (personhood, etc) */
  zkPassportScope?: string;
}

// picked up by l1-contracts DeploymentConfiguration.sol
export function getDeployAztecL1ContractsEnvVars(args: DeployAztecL1ContractsArgs) {
  return {
    ...getDeployRollupForUpgradeEnvVars(args), // parsed by RollupConfiguration.sol
    EXISTING_TOKEN_ADDRESS: args.existingTokenAddress?.toString(),
    AZTEC_ACTIVATION_THRESHOLD: args.activationThreshold?.toString(),
    AZTEC_EJECTION_THRESHOLD: args.ejectionThreshold?.toString(),
    AZTEC_GOVERNANCE_PROPOSER_ROUND_SIZE: args.governanceProposerRoundSize?.toString(),
    AZTEC_GOVERNANCE_PROPOSER_QUORUM: args.governanceProposerQuorum?.toString(),
    AZTEC_GOVERNANCE_VOTING_DURATION: args.governanceVotingDuration?.toString(),
    ZKPASSPORT_DOMAIN: args.zkPassportArgs?.zkPassportDomain,
    ZKPASSPORT_SCOPE: args.zkPassportArgs?.zkPassportScope,
  } as const;
}

// picked up by l1-contracts RollupConfiguration.sol
export function getDeployRollupForUpgradeEnvVars(
  args: Omit<
    DeployAztecL1ContractsArgs,
    | 'governanceProposerQuorum'
    | 'governanceProposerRoundSize'
    | 'ejectionThreshold'
    | 'activationThreshold'
    | 'getZkPassportArgs'
  >,
) {
  return {
    INITIAL_VALIDATORS: JSON.stringify((args.initialValidators ?? []).map(computeValidatorData)),
    REAL_VERIFIER: args.realVerifier ? 'true' : 'false',
    FEE_JUICE_PORTAL_INITIAL_BALANCE: (args.feeJuicePortalInitialBalance ?? 0n).toString(),
    // Genesis state
    VK_TREE_ROOT: args.vkTreeRoot.toString(),
    PROTOCOL_CONTRACTS_HASH: args.protocolContractsHash.toString(),
    GENESIS_ARCHIVE_ROOT: args.genesisArchiveRoot.toString(),
    // Rollup config
    ETHEREUM_SLOT_DURATION: args.ethereumSlotDuration.toString(),
    AZTEC_SLOT_DURATION: args.aztecSlotDuration.toString(),
    AZTEC_EPOCH_DURATION: args.aztecEpochDuration.toString(),
    AZTEC_TARGET_COMMITTEE_SIZE: args.aztecTargetCommitteeSize.toString(),
    AZTEC_LAG_IN_EPOCHS_FOR_VALIDATOR_SET: args.lagInEpochsForValidatorSet.toString(),
    AZTEC_LAG_IN_EPOCHS_FOR_RANDAO: args.lagInEpochsForRandao.toString(),
    AZTEC_PROOF_SUBMISSION_EPOCHS: args.aztecProofSubmissionEpochs.toString(),
    AZTEC_LOCAL_EJECTION_THRESHOLD: args.localEjectionThreshold.toString(),
    AZTEC_SLASHING_LIFETIME_IN_ROUNDS: args.slashingLifetimeInRounds.toString(),
    AZTEC_SLASHING_EXECUTION_DELAY_IN_ROUNDS: args.slashingExecutionDelayInRounds.toString(),
    AZTEC_SLASHING_VETOER: args.slashingVetoer.toString(),
    AZTEC_SLASHING_DISABLE_DURATION: args.slashingDisableDuration.toString(),
    AZTEC_MANA_TARGET: args.manaTarget.toString(),
    AZTEC_EXIT_DELAY_SECONDS: args.exitDelaySeconds.toString(),
    AZTEC_PROVING_COST_PER_MANA: args.provingCostPerMana.toString(),
    AZTEC_INITIAL_ETH_PER_FEE_ASSET: args.initialEthPerFeeAsset.toString(),
    AZTEC_SLASHER_ENABLED: args.slasherEnabled ? 'true' : 'false',
    AZTEC_SLASHING_ROUND_SIZE_IN_EPOCHS: args.slashingRoundSizeInEpochs.toString(),
    AZTEC_SLASHING_QUORUM: args.slashingQuorum?.toString(),
    AZTEC_SLASHING_OFFSET_IN_ROUNDS: args.slashingOffsetInRounds.toString(),
    AZTEC_SLASH_AMOUNT_SMALL: args.slashAmountSmall.toString(),
    AZTEC_SLASH_AMOUNT_MEDIUM: args.slashAmountMedium.toString(),
    AZTEC_SLASH_AMOUNT_LARGE: args.slashAmountLarge.toString(),
    AZTEC_ENTRY_QUEUE_BOOTSTRAP_VALIDATOR_SET_SIZE: args.entryQueueBootstrapValidatorSetSize.toString(),
    AZTEC_ENTRY_QUEUE_BOOTSTRAP_FLUSH_SIZE: args.entryQueueBootstrapFlushSize.toString(),
    AZTEC_ENTRY_QUEUE_FLUSH_SIZE_MIN: args.entryQueueFlushSizeMin.toString(),
    AZTEC_ENTRY_QUEUE_FLUSH_SIZE_QUOTIENT: args.entryQueueFlushSizeQuotient.toString(),
    AZTEC_ENTRY_QUEUE_MAX_FLUSH_SIZE: args.entryQueueMaxFlushSize.toString(),
  } as const;
}

/**
 * Deploys a new rollup, using the existing canonical version to derive certain values (addresses of assets etc).
 */
export const deployRollupForUpgrade = async (
  privateKey: `0x${string}`,
  rpcUrl: string,
  chainId: number,
  registryAddress: EthAddress,
  args: Omit<
    DeployAztecL1ContractsArgs,
    | 'governanceProposerQuorum'
    | 'governanceProposerRoundSize'
    | 'ejectionThreshold'
    | 'activationThreshold'
    | 'zkPassportArgs'
  >,
) => {
  // Use foundry-artifacts from l1-artifacts package
  using deployment = prepareDeploymentDirectory(chainId);
  const l1ContractsPath = deployment.path;

  const forgeBin = resolveFoundryBinary('forge');
  const FORGE_SCRIPT = 'script/deploy/DeployRollupForUpgrade.s.sol';
  await maybeForgeForceProductionBuild(forgeBin, l1ContractsPath, FORGE_SCRIPT, chainId);

  const extendedClient = createExtendedL1Client([rpcUrl], privateKey);
  const result = await runForgeScriptBroadcast<ForgeRollupUpgradeResult>({
    forgeBin,
    l1ContractsPath,
    script: FORGE_SCRIPT,
    privateKey,
    rpcUrl,
    l1Client: extendedClient,
    env: {
      FOUNDRY_PROFILE: chainId === mainnet.id ? 'production' : undefined,
      // Env vars required by l1-contracts/script/deploy/RollupConfiguration.sol.
      REGISTRY_ADDRESS: registryAddress.toString(),
      NETWORK: getActiveNetworkName(),
      ...getDeployRollupForUpgradeEnvVars(args),
    },
  });
  if (!result) {
    throw new Error('Forge script did not output deployment result');
  }

  // Create RollupContract wrapper for the deployed rollup
  const rollup = new RollupContract(extendedClient, result.rollupAddress);

  return {
    rollup,
  };
};
