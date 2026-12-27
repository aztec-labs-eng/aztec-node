import { createLogger } from '@aztec-labs/foundation/log';
import type { EpochProvingJobEvent } from '@aztec-labs/stdlib/interfaces/server';

import { JobListeners } from './job-listeners.js';

describe('JobListeners', () => {
  let listeners: JobListeners;

  const makeEvent = (uuid: string): EpochProvingJobEvent => ({
    type: 'created',
    job: { uuid, status: 'initialized', epochNumber: 1 },
  });

  /** Lets everything that is already scheduled run. */
  const flush = () => new Promise(resolve => setImmediate(resolve));

  /** Adds a listener that writes down the jobs it hears about. */
  const addRecorder = () => {
    const seen: string[] = [];
    return { seen, remove: listeners.add(({ job }) => void seen.push(job.uuid)) };
  };

  beforeEach(() => {
    listeners = new JobListeners(createLogger('prover-node:test:job-listeners'));
  });

  it('calls no listener before it returns, and keeps the order', async () => {
    const { seen } = addRecorder();
    listeners.notify(makeEvent('a'));
    listeners.notify(makeEvent('b'));
    expect(seen).toEqual([]);
    await flush();
    expect(seen).toEqual(['a', 'b']);
  });

  it('goes on after listeners that throw, reject or never finish', async () => {
    listeners.add(() => {
      throw new Error('thrown');
    });
    listeners.add(() => Promise.reject(new Error('rejected')));
    listeners.add(() => new Promise(() => {}));
    const { seen } = addRecorder();
    listeners.notify(makeEvent('a'));
    listeners.notify(makeEvent('b'));
    await flush();
    expect(seen).toEqual(['a', 'b']);
  });

  it('does not tell a listener what happened before it was added or after it was removed', async () => {
    listeners.notify(makeEvent('before'));
    const { seen, remove } = addRecorder();
    listeners.notify(makeEvent('during'));
    await flush();
    listeners.notify(makeEvent('pending'));
    remove();
    await flush();
    expect(seen).toEqual(['during']);
  });
});
