import { delegateGasRefunds } from '@aztec-labs/ethereum/private-bundles';
import { compactArray } from '@aztec-labs/foundation/collection';
import type { Logger } from '@aztec-labs/foundation/log';
import { InterruptibleSleep } from '@aztec-labs/foundation/sleep';
import type { DateProvider } from '@aztec-labs/foundation/timer';
import type { EthPrivateKey } from '@aztec-labs/node-keystore/types';
import { randomUUID } from 'crypto';
import { link, mkdir, open, readFile, rm } from 'fs/promises';
import { dirname } from 'path';
import { type PrivateKeyAccount, generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { tryParsePrivateKey } from './config.js';
import { describeError } from './errors.js';
import type { RelayerComponent, RelayerComponentHealth } from './relayer-service.js';
import type { PrivateRelayRoute } from './sender-config.js';

/** Name of the file in the data directory with the key that the relayer creates. */
export const IDENTITY_KEY_FILE = 'relayer-private-rpc-key';

const DELEGATION_TIMEOUT_MS = 10_000;
/** The wait after the first failure of a delegation doubles with each one, up to the longest. */
const DELEGATION_RETRY_DELAYS_MS = { first: 60_000, longest: 3_600_000 };

type PrivateRpcIdentityDeps = {
  route: Pick<PrivateRelayRoute, 'url' | 'authKey' | 'refunds'>;
  /** File with the key to use if the route has none. It is created if it does not exist. */
  keyFile: string;
  dateProvider: DateProvider;
  log: Logger;
  retryDelaysMs?: typeof DELEGATION_RETRY_DELAYS_MS;
};

/**
 * Has the account that signs the requests to the private endpoint, which holds no funds, and asks Flashbots to pay the gas
 * refunds of that account to the payee. Nothing that goes wrong here stops the executions or changes where they go: it only
 * shows in the logs and in the status.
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
    this.account ??= await this.loadAccount();
    if (this.shouldDelegate() && !this.isDelegated) {
      this.delegation = this.delegateUntilConfirmed(this.account, this.stopping.signal);
    }
  }

  public async stop(): Promise<void> {
    this.stopping.abort();
    this.retrySleep.interrupt();
    await this.delegation;
  }

  /** Returns the account that signs the requests. It is there once the component has started. */
  public getAccount(): PrivateKeyAccount {
    if (!this.account) {
      throw new Error('The identity for the private endpoint is not loaded');
    }
    return this.account;
  }

  /** Always works, since the executions do not depend on what can go wrong here. */
  public getHealth(): RelayerComponentHealth {
    const errors = compactArray([this.keyFileError, this.delegationError]);
    const lastError =
      errors.length > 0 ? { ...errors.at(-1)!, message: errors.map(e => e.message).join('. ') } : undefined;
    return { isWorking: true, lastError };
  }

  private async loadAccount(): Promise<PrivateKeyAccount> {
    const { route, keyFile, log } = this.deps;
    if (route.authKey) {
      const account = privateKeyToAccount(route.authKey.getValue());
      log.info(`Requests to the private endpoint are signed by ${account.address}, from RELAYER_PRIVATE_RPC_AUTH_KEY`, {
        identity: account.address,
      });
      return account;
    }
    try {
      const { key, isNew } = await loadOrCreateKey(keyFile);
      const account = privateKeyToAccount(key);
      log.info(
        `Requests to the private endpoint are signed by ${account.address}, ` +
          (isNew ? `a new identity. Back up its key, which is in ${keyFile}` : `whose key is in ${keyFile}`),
        { identity: account.address, keyFile, isNew },
      );
      return account;
    } catch (err) {
      const account = privateKeyToAccount(generatePrivateKey());
      const message =
        `The identity for the private endpoint in ${keyFile} could not be read or saved, and is not used. Requests are ` +
        `signed by the temporary identity ${account.address} until the node restarts. Reason: ${describeError(err)}`;
      this.keyFileError = { message, timestamp: this.deps.dateProvider.now() };
      log.error(message, undefined, { identity: account.address, keyFile });
      return account;
    }
  }

  private shouldDelegate(): boolean {
    const { route, log } = this.deps;
    if (!route.refunds) {
      return false;
    }
    if (route.authKey && route.refunds.delegatesGas === undefined) {
      log.warn(
        'Gas refunds go to the identity in RELAYER_PRIVATE_RPC_AUTH_KEY, or to whoever it delegated them to before. Set ' +
          'RELAYER_PRIVATE_RPC_DELEGATE_REFUNDS to true to send them to the payee, which replaces any earlier ' +
          'delegation, or to false to keep them as they are.',
        { payee: route.refunds.recipient },
      );
    }
    return route.refunds.delegatesGas ?? !route.authKey;
  }

  /** Never throws. Ends once the relay confirms it, or when the relayer stops. */
  private async delegateUntilConfirmed(identity: PrivateKeyAccount, signal: AbortSignal): Promise<void> {
    const { route, dateProvider, log, retryDelaysMs = DELEGATION_RETRY_DELAYS_MS } = this.deps;
    const recipient = route.refunds!.recipient;
    const context = { identity: identity.address, payee: recipient };
    for (let delayMs = retryDelaysMs.first; !signal.aborted; delayMs = Math.min(2 * delayMs, retryDelaysMs.longest)) {
      try {
        await delegateGasRefunds({ url: route.url, identity, recipient }, { timeoutMs: DELEGATION_TIMEOUT_MS, signal });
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

/** Returns the key in a file, or creates the file with a new one. Never replaces a file that exists. */
async function loadOrCreateKey(path: string): Promise<{ key: EthPrivateKey; isNew: boolean }> {
  const saved = await readKey(path);
  if (saved) {
    return { key: saved, isNew: false };
  }
  const created = parseKey(generatePrivateKey());
  if (await saveNewKey(path, created)) {
    return { key: created, isNew: true };
  }
  const other = await readKey(path);
  if (!other) {
    throw new Error('The file is a link to another one that does not exist');
  }
  return { key: other, isNew: false };
}

/** Returns undefined if the file does not exist. */
async function readKey(path: string): Promise<EthPrivateKey | undefined> {
  try {
    return parseKey(await readFile(path, 'utf-8'));
  } catch (err) {
    if (hasCode(err, 'ENOENT')) {
      return undefined;
    }
    throw err;
  }
}

function parseKey(content: string): EthPrivateKey {
  const key = tryParsePrivateKey(content);
  if (!key) {
    throw new Error('The file does not have a private key. Restore it, or move it away to get a new one');
  }
  return key;
}

/**
 * Creates the file with the whole key at once, also if the node is killed meanwhile.
 * @returns False if the file exists, since another process can create it first. It stays as it is.
 */
async function saveNewKey(path: string, key: EthPrivateKey): Promise<boolean> {
  await mkdir(dirname(path), { recursive: true });
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporaryPath, 'wx', 0o600);
    try {
      await file.writeFile(`${key}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    // Unlike a rename, it fails if the file exists.
    return await link(temporaryPath, path).then(
      () => true,
      err => {
        if (hasCode(err, 'EEXIST')) {
          return false;
        }
        throw err;
      },
    );
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

function hasCode(err: unknown, code: string): boolean {
  return (err as NodeJS.ErrnoException).code === code;
}
