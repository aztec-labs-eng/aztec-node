import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';

import { ExpectedProofs } from './expected-proofs.js';
import { TestL2Chain } from './test/l2_chain.js';
import { TestProverJobs } from './test/prover_jobs.js';

describe('ExpectedProofs', () => {
  let jobs: TestProverJobs;
  let expected: ExpectedProofs;

  beforeEach(() => {
    const chain = new TestL2Chain({ getRoots: () => Promise.resolve([]) });
    times(5, () => chain.addTx([]));
    jobs = new TestProverJobs(chain);
    expected = new ExpectedProofs(jobs);
  });

  const getRanges = () => expected.getProofs().map(({ toCheckpoint, status }) => [toCheckpoint, status]);

  it('has the jobs from before it started, and then follows them until they end', () => {
    const first = jobs.prove(4);
    expected.start();
    expect(getRanges()).toEqual([[4, 'awaiting-root']]);
    const second = jobs.prove(2);
    jobs.update(first, 'publishing-proof');
    expect(getRanges()).toEqual([
      [2, 'awaiting-root'],
      [4, 'publishing-proof'],
    ]);
    jobs.end(second, 'failed');
    jobs.end(first);
    expect(getRanges()).toEqual([]);
  });

  it('forgets a job that was replaced', () => {
    expected.start();
    const old = jobs.prove(4);
    jobs.end(old, 'cancelled');
    jobs.prove(3, {}, old);
    expect(getRanges()).toEqual([[3, 'awaiting-root']]);
  });

  it('ignores the jobs that are over when it starts', () => {
    jobs.prove(4, { status: 'completed' });
    expected.start();
    expect(getRanges()).toEqual([]);
  });

  it.each(['fromCheckpoint', 'toCheckpoint', 'endArchiveRoot'])('ignores a job without %s', field => {
    expected.start();
    jobs.prove(4, { [field]: undefined });
    expect(getRanges()).toEqual([]);
  });

  it('counts two jobs for the same checkpoints as the one that is ahead, and others with another archive apart', () => {
    expected.start();
    jobs.update(jobs.prove(4), 'publishing-proof');
    jobs.prove(4);
    expect(getRanges()).toEqual([[4, 'publishing-proof']]);
    jobs.prove(4, { endArchiveRoot: Fr.random() });
    expect(new Set(expected.getProofs().map(({ key }) => key)).size).toBe(2);
  });

  it('can leave out the proofs that the prover may give up', () => {
    expected.start();
    jobs.prove(2, { isDiscretionary: true });
    jobs.prove(3, { isDiscretionary: true });
    jobs.prove(3);
    expect(getRanges()).toHaveLength(2);
    expect(expected.getProofs({ isMandatory: true }).map(({ toCheckpoint }) => toCheckpoint)).toEqual([3]);
  });

  it('starts over after a restart, and does not listen while it is stopped', () => {
    expected.start();
    jobs.prove(4);
    expected.stop();
    expect(getRanges()).toEqual([]);
    expect(jobs.listenerCount).toBe(0);
    expected.start();
    expect(getRanges()).toEqual([[4, 'awaiting-root']]);
  });
});
