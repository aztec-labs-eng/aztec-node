import { createLogger } from '@aztec-labs/foundation/log';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { jest } from '@jest/globals';

import { buildSharedContractStore } from './dispatcher_pool.js';
import { TXEDispatcher, type TXEForeignCallInput, activeSessionCount, disposeAllSessions } from './index.js';
import { TXESession } from './txe_session.js';

/** Stands in for a session, recording whether it was disposed of. */
class FakeSession {
  public disposed = false;

  processFunction() {
    return Promise.resolve([]);
  }

  dispose() {
    this.disposed = true;
    return Promise.resolve();
  }
}

const asSession = (session: FakeSession) => session as unknown as TXESession;

describe('TXEDispatcher', () => {
  let sharedStore: Awaited<ReturnType<typeof buildSharedContractStore>>;
  let dispatcher: TXEDispatcher;
  let initSession: jest.SpiedFunction<typeof TXESession.init>;
  let nextSessionId = 0;
  let sessionIds: number[];

  beforeAll(async () => {
    sharedStore = await buildSharedContractStore();
  });

  afterAll(async () => {
    await sharedStore.kvStore.delete();
  });

  beforeEach(() => {
    dispatcher = new TXEDispatcher(createLogger('txe:test'), {
      contractStoreSourceDir: sharedStore.kvStore.dataDirectory,
      schnorrClassId: sharedStore.schnorrClassId,
    });
    sessionIds = [];
    // A real session spawns a world state and an AVM simulator, which contract stores don't depend on.
    initSession = jest
      .spyOn(TXESession, 'init')
      .mockImplementation(() => Promise.resolve(asSession(new FakeSession())));
  });

  afterEach(async () => {
    await Promise.all(sessionIds.map(sessionId => dispatcher.disposeSession(sessionId)));
    initSession.mockRestore();
  });

  const newSessionId = () => {
    const sessionId = nextSessionId++;
    sessionIds.push(sessionId);
    return sessionId;
  };

  const callFrom = (sessionId: number) => {
    const call: TXEForeignCallInput = {
      ['session_id']: sessionId,
      function: 'aztec_txe_getNextBlockNumber',
      ['root_path']: '',
      ['package_name']: '',
      inputs: [],
    };
    return dispatcher.resolve_foreign_call(call);
  };

  const sessionContractStores = () => new Set(initSession.mock.calls.map(([contractStore]) => contractStore));

  it('shares one contract store among sessions created at the same time', async () => {
    await Promise.all([callFrom(newSessionId()), callFrom(newSessionId()), callFrom(newSessionId())]);
    expect(initSession).toHaveBeenCalledTimes(3);
    expect(sessionContractStores().size).toBe(1);
  });

  it('shares one contract store among sessions created one after the other', async () => {
    await callFrom(newSessionId());
    await callFrom(newSessionId());
    expect(initSession).toHaveBeenCalledTimes(2);
    expect(sessionContractStores().size).toBe(1);
  });

  it('disposes of a session that is still being created once its creation finishes', async () => {
    const creation = promiseWithResolvers<TXESession>();
    initSession.mockReturnValueOnce(creation.promise);
    const sessionId = newSessionId();
    const call = callFrom(sessionId);

    const disposal = dispatcher.disposeSession(sessionId);
    const session = new FakeSession();
    creation.resolve(asSession(session));

    await Promise.all([call, disposal]);
    expect(session.disposed).toBe(true);
    expect(activeSessionCount()).toBe(0);
  });

  it('disposes of a session whose creation failed', async () => {
    initSession.mockRejectedValueOnce(new Error('creation failed'));
    const sessionId = newSessionId();
    await expect(callFrom(sessionId)).rejects.toThrow('creation failed');

    await dispatcher.disposeSession(sessionId);
    expect(activeSessionCount()).toBe(0);
  });

  // Shutting down cannot be undone, so this runs after every other test.
  it('on shutdown, disposes of every session, aborts creations and refuses new sessions', async () => {
    const created = new FakeSession();
    initSession.mockResolvedValueOnce(asSession(created));
    await callFrom(newSessionId());

    const creation = promiseWithResolvers<TXESession>();
    initSession.mockReturnValueOnce(creation.promise);
    const callBeingCreated = callFrom(newSessionId());

    initSession.mockImplementationOnce(
      (_contractStore, _artifactResolver, _rootPath, _packageName, signal) =>
        new Promise((_, reject) => signal!.addEventListener('abort', () => reject(new Error('creation aborted')))),
    );
    const callNeverCreated = callFrom(newSessionId());
    await retryFastUntil(() => initSession.mock.calls.length === 3, 'both creations to start');

    const shutdown = disposeAllSessions();
    await expect(callFrom(newSessionId())).rejects.toThrow('the TXE is shutting down');
    await expect(callNeverCreated).rejects.toThrow('creation aborted');

    const beingCreated = new FakeSession();
    creation.resolve(asSession(beingCreated));
    await Promise.all([shutdown, callBeingCreated]);

    expect([created.disposed, beingCreated.disposed]).toEqual([true, true]);
    expect(activeSessionCount()).toBe(0);
  });
});
