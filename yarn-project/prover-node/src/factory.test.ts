import type { EpochCacheInterface } from '@aztec-labs/epoch-cache';
import { type PrivateTransport, createPrivateBundleTransport } from '@aztec-labs/ethereum/private-bundles';
import { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { SecretValue } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { Checkpoint } from '@aztec-labs/stdlib/checkpoint';
import { EmptyL1RollupConstants } from '@aztec-labs/stdlib/epoch-helpers';
import { type Server, createServer } from 'http';
import { mock } from 'jest-mock-extended';
import type { AddressInfo } from 'net';
import { generatePrivateKey } from 'viem/accounts';
import { foundry } from 'viem/chains';

import type { SameBlockPublishMode } from './config.js';
import { createWatchProposal } from './factory.js';
import type { ProofOffers } from './private-attempts/index.js';

describe('the watcher of pending proposals that a prover node creates', () => {
  let l1: Server;
  let requests: number;
  let constantsRead: number;
  let discretionary: PrivateTransport;

  beforeEach(async () => {
    requests = constantsRead = 0;
    l1 = createServer((_, response) => {
      requests++;
      response.writeHead(500).end();
    });
    await new Promise<void>(resolve => l1.listen(0, '127.0.0.1', resolve));
    discretionary = createPrivateBundleTransport({
      l1ChainId: foundry.id,
      l1RpcUrls: [],
      accounts: [],
      builders: [
        {
          id: 'A',
          url: new SecretValue('https://builder.example'),
          authKey: new SecretValue(generatePrivateKey()),
          uses: ['proof', 'proposal'],
          droppingTxHashes: true,
          blobs: true,
        },
      ],
    });
  });

  afterEach(async () => {
    l1.closeAllConnections();
    await new Promise(resolve => l1.close(resolve));
  });

  const create = (mode: SameBlockPublishMode | undefined, transport?: PrivateTransport) => {
    const { port } = l1.address() as AddressInfo;
    const config = {
      proverNodeSameBlockPublish: mode,
      l1RpcUrls: [`http://127.0.0.1:${port}`],
      l1ChainId: foundry.id,
      rollupAddress: EthAddress.random(),
    };
    const archiver = {
      getL1Constants: () => Promise.resolve((constantsRead++, EmptyL1RollupConstants)),
    };
    const proofOffers = { ...mock<ProofOffers>(), alone: { discretionary: transport } };
    return createWatchProposal(config, { archiver, epochCache: mock<EpochCacheInterface>(), proofOffers });
  };

  it.each<[string, SameBlockPublishMode | undefined, boolean]>([
    ['by default', undefined, true],
    ['if it is off', 'off', true],
    ['without a private route for the proofs that latency tips pay for', 'on', false],
  ])('is not there %s, and nothing is read for it', async (_, mode, hasBuilders) => {
    await expect(create(mode, hasBuilders ? discretionary : undefined)).resolves.toBeUndefined();
    expect({ requests, constantsRead }).toEqual({ requests: 0, constantsRead: 0 });
  });

  it('only asks L1 once a proof waits for a proposal', async () => {
    const watchProposal = await create('on', discretionary);
    const watcher = watchProposal!(await Checkpoint.random(CheckpointNumber(1), { numBlocks: 1 }), () => {});
    expect(requests).toEqual(0);
    watcher.start();
    await retryFastUntil(() => requests > 0, 'a request to L1');
    await watcher.stop();
  });
});
