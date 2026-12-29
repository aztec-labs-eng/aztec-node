import { delegateGasRefunds, isFlashbotsRelay } from '@aztec-labs/ethereum/private-bundles';
import { compactArray } from '@aztec-labs/foundation/collection';
import type { EnvVar, SecretValue } from '@aztec-labs/foundation/config';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';
import { InterruptibleSleep } from '@aztec-labs/foundation/sleep';
import type { DateProvider } from '@aztec-labs/foundation/timer';
import type { EthPrivateKey } from '@aztec-labs/node-keystore/types';
import { join } from 'path';
import { type PrivateKeyAccount, privateKeyToAccount, privateKeyToAddress } from 'viem/accounts';

import type { RelayerConfig, RelayerStorageConfig } from './config.js';
import { RelayerConfigError, describeError } from './errors.js';
import { loadIdentityKey } from './key-file.js';
import type { RelayerComponent, RelayerComponentHealth } from './relayer-service.js';

/** Name of the file in the data directory with the key that the node creates. */
export const IDENTITY_KEY_FILE = 'relayer-private-rpc-key';

const DELEGATION_TIMEOUT_MS = 10_000;
/** The wait after the first failure of a delegation doubles with each one, up to the longest. */
const DELEGATION_RETRY_DELAYS_MS = { first: 60_000, longest: 3_600_000 };

/** Who signs the requests to private endpoints, and who gets its gas refunds. */
export type PrivateRpcIdentityConfig = {
  /** The key of the operator, if there is one. */
  authKey?: SecretValue<EthPrivateKey>;
  /** File with the key to use otherwise. It is created if it does not exist. */
  keyFile: string;
  /** Unset if no endpoint is the relay of Flashbots, or if the node has no payee. */
  refunds?: {
    /** The relay of Flashbots. */
    url: SecretValue<string>;
    recipient: EthAddress;
    /** Whether to delegate the gas refunds to the recipient, if the operator said so. */
    delegatesGas?: boolean;
  };
};

type PrivateRpcIdentityDeps = PrivateRpcIdentityConfig & {
  dateProvider: DateProvider;
  log: Logger;
  retryDelaysMs?: typeof DELEGATION_RETRY_DELAYS_MS;
};

/**
 * Checks the settings of the identity for the private endpoints of a node. Returns undefined if nothing goes to any.
 * @param node.urls - The private endpoints that get proofs or executions.
 * @param node.payee - The payee of the relayer, if the node has one.
 * @param node.getAccounts - Returns the L1 accounts of all the roles of the node. Only called if there is a key to check.
 * @throws RelayerConfigError with the setting to fix. It never has a URL nor a key.
 */
export function resolvePrivateRpcIdentityConfig(
  config: Pick<RelayerConfig, 'relayerPrivateRpcAuthKey' | 'relayerPrivateRpcDelegateRefunds'> & RelayerStorageConfig,
  { urls, payee, getAccounts }: { urls: SecretValue<string>[]; payee?: EthAddress; getAccounts: () => EthAddress[] },
): PrivateRpcIdentityConfig | undefined {
  const { relayerPrivateRpcAuthKey: authKey, relayerPrivateRpcDelegateRefunds: delegatesGas, dataDirectory } = config;
  if (urls.length === 0) {
    return undefined;
  }
  if (!dataDirectory) {
    throw new RelayerConfigError('set DATA_DIRECTORY, which has the key that signs the requests to private endpoints.');
  }
  if (authKey) {
    const identity = privateKeyToAddress(authKey.getValue());
    if (getAccounts().some(account => account.toString() === identity.toLowerCase())) {
      throw new RelayerConfigError(
        `RELAYER_PRIVATE_RPC_AUTH_KEY is the key of ${identity}, which is an account of the node. Use a new key for it.`,
      );
    }
  }
  const flashbots = urls.find(url => isFlashbotsRelay(url.getValue()));
  if (delegatesGas && !flashbots) {
    throw new RelayerConfigError(
      'RELAYER_PRIVATE_RPC_DELEGATE_REFUNDS has no effect if no private endpoint is the relay of Flashbots.',
    );
  }
  return {
    authKey,
    keyFile: join(dataDirectory, IDENTITY_KEY_FILE),
    refunds: flashbots && payee && { url: flashbots, recipient: payee, delegatesGas },
  };
}

/** Returns the names of the settings of the identity that the operator set and that do nothing, for the logs. */
export function getInactiveIdentitySettings(
  config: Pick<RelayerConfig, 'relayerPrivateRpcAuthKey' | 'relayerPrivateRpcDelegateRefunds'>,
  identity: PrivateRpcIdentityConfig | undefined,
): EnvVar[] {
  return compactArray<EnvVar>([
    config.relayerPrivateRpcAuthKey && !identity ? 'RELAYER_PRIVATE_RPC_AUTH_KEY' : undefined,
    config.relayerPrivateRpcDelegateRefunds !== undefined && !identity?.refunds
      ? 'RELAYER_PRIVATE_RPC_DELEGATE_REFUNDS'
      : undefined,
  ]);
}

/**
 * Has the account that signs the requests to private endpoints, for proofs and for executions, which holds no funds. As a
 * part of the relayer, it asks Flashbots to pay the gas refunds of that account to the payee. Nothing that goes wrong here
 * stops what the node sends or changes where it goes: it only shows in the logs and in the status.
 */
export class PrivateRpcIdentity implements RelayerComponent {
  public readonly name = 'private-rpc-identity';

  private account: PrivateKeyAccount | undefined;
  private isDelegated = false;
  private keyFileError: RelayerComponentHealth['lastError'];
  private delegationError: RelayerComponentHealth['lastError'];

  private stopping = new AbortController();
  private readonly retrySleep = new InterruptibleSleep();
  private delegation: Promise<void> | undefined;

  constructor(private readonly deps: PrivateRpcIdentityDeps) {}

  public async start(): Promise<void> {
    this.stopping = new AbortController();
    const account = await this.load();
    if (this.shouldDelegate() && !this.isDelegated) {
      this.delegation = this.delegateUntilConfirmed(account, this.stopping.signal);
    }
  }

  /** Loads the account, or creates it. A node without a relayer only does this. */
  public async load(): Promise<PrivateKeyAccount> {
    this.account ??= await this.loadAccount();
    return this.account;
  }

  public async stop(): Promise<void> {
    this.stopping.abort();
    this.retrySleep.interrupt();
    await this.delegation;
  }

  /** Returns the account that signs the requests, once it is loaded. */
  public getAccount(): PrivateKeyAccount {
    if (!this.account) {
      throw new Error('The identity for the private endpoint is not loaded');
    }
    return this.account;
  }

  /** Always works, since what the node sends does not depend on what can go wrong here. */
  public getHealth(): RelayerComponentHealth {
    const errors = compactArray([this.keyFileError, this.delegationError]);
    const lastError =
      errors.length > 0 ? { ...errors.at(-1)!, message: errors.map(e => e.message).join('. ') } : undefined;
    return { isWorking: true, lastError };
  }

  private async loadAccount(): Promise<PrivateKeyAccount> {
    const { authKey, keyFile, dateProvider, log } = this.deps;
    if (authKey) {
      const account = privateKeyToAccount(authKey.getValue());
      log.info(`Requests to private endpoints are signed by ${account.address}, from RELAYER_PRIVATE_RPC_AUTH_KEY`, {
        identity: account.address,
      });
      return account;
    }
    const { key, problem } = await loadIdentityKey(keyFile, 'private endpoints', log);
    this.keyFileError = problem === undefined ? undefined : { message: problem, timestamp: dateProvider.now() };
    return privateKeyToAccount(key);
  }

  private shouldDelegate(): boolean {
    const { authKey, refunds, log } = this.deps;
    if (!refunds) {
      return false;
    }
    if (authKey && refunds.delegatesGas === undefined) {
      log.warn(
        'Gas refunds go to the identity in RELAYER_PRIVATE_RPC_AUTH_KEY, or to whoever it delegated them to before. Set ' +
          'RELAYER_PRIVATE_RPC_DELEGATE_REFUNDS to true to send them to the payee, which replaces any earlier ' +
          'delegation, or to false to keep them as they are.',
        { payee: refunds.recipient },
      );
    }
    return refunds.delegatesGas ?? !authKey;
  }

  /** Never throws. Ends once the relay confirms it, or when the relayer stops. */
  private async delegateUntilConfirmed(identity: PrivateKeyAccount, signal: AbortSignal): Promise<void> {
    const { refunds, dateProvider, log, retryDelaysMs = DELEGATION_RETRY_DELAYS_MS } = this.deps;
    const { url, recipient } = refunds!;
    const context = { identity: identity.address, payee: recipient };
    for (let delayMs = retryDelaysMs.first; !signal.aborted; delayMs = Math.min(2 * delayMs, retryDelaysMs.longest)) {
      try {
        await delegateGasRefunds({ url, identity, recipient }, { timeoutMs: DELEGATION_TIMEOUT_MS, signal });
        this.isDelegated = true;
        this.delegationError = undefined;
        log.info(`Flashbots pays the gas refunds of ${identity.address} to the payee ${recipient}`, context);
        return;
      } catch (err) {
        if (signal.aborted) {
          return;
        }
        const message =
          `It is not confirmed that Flashbots pays the gas refunds of ${identity.address} to the payee. They can go to ` +
          `that identity, or to whoever it delegated them to before: ${describeError(err)}`;
        this.delegationError = { message, timestamp: dateProvider.now() };
        log.warn(`${message}. Will try again in ${Math.round(delayMs / 1000)}s`, context);
        await this.retrySleep.sleep(delayMs);
      }
    }
  }
}
