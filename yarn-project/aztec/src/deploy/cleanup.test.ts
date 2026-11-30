import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import type { ContractFunctionInteraction } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { AztecNode } from '@aztec-labs/aztec.js/node';
import { type PromiseWithResolvers, promiseWithResolvers } from '@aztec-labs/foundation/promise';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { FeeJuiceClaim } from './bridging.js';
import type { ActionStep, DeploymentSpec, FundStep } from './types.js';

// A run owns a private wallet and closes it when it ends. Each test holds one operation open while a
// sibling fails, and requires the open one to finish its wallet use before the wallet closes.

/** Wallet uses and the close, in the order they happened. */
let events: string[];
let deriveAccount: (secret: Fr) => Promise<{ address: AztecAddress }>;
let bridgeWait: PromiseWithResolvers<void>;
let bridgeWaitStarted: PromiseWithResolvers<void>;

// A public simulation returning a zero Fee Juice balance.
const zeroBalance = {
  getPublicReturnValues: () => [{ values: [Fr.ZERO] }],
  offchainEffects: [],
  publicInputs: { constants: { anchorBlockHeader: { globalVariables: { timestamp: 0n } } } },
};

const wallet = {
  createSchnorrInitializerlessAccount: (secret: Fr) => deriveAccount(secret),
  simulateTx: () => Promise.resolve(zeroBalance),
  sendTx: () => {
    events.push('tx sent');
    return Promise.resolve({});
  },
  stop: () => {
    events.push('wallet stopped');
    return Promise.resolve();
  },
};

const bridged: FeeJuiceClaim = {
  claimAmount: 1n,
  claimSecret: new Fr(1),
  claimSecretHash: new Fr(2),
  messageHash: '0x01',
  messageLeafIndex: 0n,
};

// The real wallet needs a native store and the bridge needs an L1, so both are replaced at their entry points.
jest.unstable_mockModule('@aztec-labs/wallets/embedded', () => ({
  EmbeddedWallet: { create: () => Promise.resolve(wallet) },
}));
jest.unstable_mockModule('@aztec-labs/pxe/server', () => ({ getPXEConfig: () => ({}) }));
jest.unstable_mockModule('./bridging.js', () => ({
  bridgeFeeJuice: () => Promise.resolve(bridged),
  waitForL1ToL2Message: () => {
    bridgeWaitStarted.resolve();
    return bridgeWait.promise;
  },
}));
const { planDeployment, runDeployment } = await import('./runner.js');

/** Runs every queued promise continuation, so a close that does not wait for the open operation has happened. */
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

describe('deployment wallet closure', () => {
  let base: Pick<DeploymentSpec, 'node' | 'fees' | 'reporter' | 'stateDir'>;

  beforeEach(async () => {
    events = [];
    bridgeWait = promiseWithResolvers();
    bridgeWaitStarted = promiseWithResolvers();
    const address = await AztecAddress.random();
    deriveAccount = () => Promise.resolve({ address });
    base = {
      node: {} as AztecNode,
      // A zero threshold: the sending account needs no bridge of its own.
      fees: { kind: 'fee-juice', threshold: 0n, fundAmount: 1n },
      reporter: {},
      stateDir: await mkdtemp(join(tmpdir(), 'deploy-cleanup-')),
    };
  });

  afterEach(() => rm(base.stateDir!, { recursive: true, force: true }));

  it("sends a fund step's claim before closing the wallet when an action in its layer fails", async () => {
    const failure = new Error('action failed');
    const call = promiseWithResolvers<ContractFunctionInteraction>();
    const recipient = await AztecAddress.random();
    const act = {
      kind: 'action',
      from: r => r.account('admin'),
      call: () => call.promise,
      done: () => Promise.resolve(false),
    } satisfies ActionStep;
    const fund = {
      kind: 'fund',
      recipient: () => recipient,
      threshold: 1n,
      amount: 1n,
      from: r => r.account('admin'),
      l1RpcUrl: 'http://127.0.0.1:1',
      l1ChainId: 1,
    } satisfies FundStep;

    const run = runDeployment({ ...base, accounts: { admin: { secret: new Fr(1) } }, steps: { act, fund } });
    const outcome = expect(run).rejects.toBe(failure);
    await bridgeWaitStarted.promise;
    call.reject(failure);
    await settle();
    bridgeWait.resolve();
    await outcome;

    expect(events).toEqual(['tx sent', 'wallet stopped']);
  });

  it('finishes a pending account derivation before closing the wallet when another derivation fails', async () => {
    const failure = new Error('derivation failed');
    const failing = new Fr(1);
    const pending = promiseWithResolvers<{ address: AztecAddress }>();
    const pendingStarted = promiseWithResolvers<void>();
    deriveAccount = secret => {
      if (secret.equals(failing)) {
        return Promise.reject(failure);
      }
      pendingStarted.resolve();
      return pending.promise.finally(() => events.push('account derived'));
    };

    const plan = planDeployment({ ...base, accounts: { a: { secret: failing }, b: { secret: new Fr(2) } }, steps: {} });
    const outcome = expect(plan).rejects.toBe(failure);
    await pendingStarted.promise;
    await settle();
    pending.resolve({ address: await AztecAddress.random() });
    await outcome;

    expect(events).toEqual(['account derived', 'wallet stopped']);
  });
});
