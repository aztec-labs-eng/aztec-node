import { BlockNumber, CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { type JsonRpcTestContext, createJsonRpcTestSetup } from '@aztec-labs/foundation/json-rpc/test';
import { z } from 'zod';

import { type EpochProvingJob, type ProverNodeApi, ProverNodeApiSchema } from './prover-node.js';

describe('ProvingNodeApiSchema', () => {
  let handler: MockProverNode;
  let context: JsonRpcTestContext<ProverNodeApi>;

  const tested = new Set<string>();

  beforeEach(async () => {
    handler = new MockProverNode();
    context = await createJsonRpcTestSetup<ProverNodeApi>(handler, ProverNodeApiSchema);
  });

  afterEach(() => {
    tested.add(/^ProvingNodeApiSchema\s+([^(]+)/.exec(expect.getState().currentTestName!)![1]);
    context.httpServer.close();
  });

  afterAll(() => {
    const all = Object.keys(ProverNodeApiSchema);
    expect([...tested].sort()).toEqual(all.sort());
  });

  it('getJobs', async () => {
    const jobs = await context.client.getJobs();
    const expected = await handler.getJobs();
    expect(jobs).toEqual(expected);
  });

  it('getJobs(from a server that does not send the range)', async () => {
    const jobs = [{ uuid: 'uuid1', status: 'awaiting-root' as const, epochNumber: 10 }];
    handler.jobs = jobs;
    await expect(context.client.getJobs()).resolves.toEqual(jobs);
  });

  it('getJobs(to a client that does not know the range)', async () => {
    const oldOutput = z.array(z.object({ uuid: z.string(), status: z.string(), epochNumber: z.number() }));
    const response = JSON.parse(jsonStringify(await handler.getJobs()));
    const expected = handler.jobs.map(({ uuid, status, epochNumber }) => ({ uuid, status, epochNumber }));
    expect(oldOutput.parse(response)).toEqual(expected);
  });

  it('startProof', async () => {
    await expect(context.client.startProof(BlockNumber(1))).resolves.toBe('job-1');
    await expect(context.client.startProof(BlockNumber(1), 0)).resolves.toBe('job-1-0');
    await expect(context.client.startProof(BlockNumber(1), 5)).resolves.toBe('job-1-5');
    await expect(context.client.startProof(BlockNumber(1), -1)).rejects.toThrow();
    await expect(context.client.startProof(BlockNumber(1), 1.5)).rejects.toThrow();

    // Verify backward compatibility with 1-argument JSON-RPC payloads omitting the optional second arg.
    const response = await fetch(context.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'startProof', params: [1] }),
    });
    expect(await response.json()).toEqual({ jsonrpc: '2.0', id: 1, result: 'job-1' });
  });
});

class MockProverNode implements ProverNodeApi {
  public jobs: EpochProvingJob[] = [
    { uuid: 'uuid1', status: 'initialized', epochNumber: 10 },
    { uuid: 'uuid2', status: 'awaiting-checkpoints', epochNumber: 10 },
    { uuid: 'uuid3', status: 'awaiting-root', epochNumber: 10 },
    { uuid: 'uuid3b', status: 'awaiting-predecessor', epochNumber: 10 },
    { uuid: 'uuid4', status: 'publishing-proof', epochNumber: 10 },
    { uuid: 'uuid5', status: 'completed', epochNumber: 10 },
    { uuid: 'uuid6', status: 'superseded', epochNumber: 10 },
    { uuid: 'uuid7', status: 'failed', epochNumber: 10 },
    { uuid: 'uuid8', status: 'awaiting-root', epochNumber: 10, kind: 'full' },
    {
      uuid: 'uuid9',
      status: 'awaiting-root',
      epochNumber: 10,
      kind: 'partial',
      fromCheckpoint: CheckpointNumber(3),
      toCheckpoint: CheckpointNumber(5),
      endArchiveRoot: Fr.random(),
    },
  ];

  getJobs(): Promise<EpochProvingJob[]> {
    return Promise.resolve(this.jobs);
  }

  startProof(epochNumber: number, minCheckpoint?: number): Promise<string> {
    expect(typeof epochNumber).toBe('number');
    if (minCheckpoint !== undefined) {
      expect(typeof minCheckpoint).toBe('number');
      return Promise.resolve(`job-${epochNumber}-${minCheckpoint}`);
    }
    return Promise.resolve(`job-${epochNumber}`);
  }
}
