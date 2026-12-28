import { BlockNumber, CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { createSafeJsonRpcClient } from '@aztec-labs/foundation/json-rpc/client';
import {
  type NamespacedApiHandlers,
  createNamespacedSafeJsonRpcServer,
  startHttpRpcServer,
} from '@aztec-labs/foundation/json-rpc/server';
import type { P2P } from '@aztec-labs/p2p';
import type { RelayerService } from '@aztec-labs/relayer';
import type { L2Tips } from '@aztec-labs/stdlib/block';
import {
  AztecNodeAdminApiSchema,
  AztecNodeApiSchema,
  AztecNodeDebugApiSchema,
} from '@aztec-labs/stdlib/interfaces/client';
import {
  P2PApiSchema,
  type P2PConnectivity,
  type PendingCollection,
  type RelayerApi,
  RelayerApiSchema,
  type RelayerStatus,
} from '@aztec-labs/stdlib/interfaces/server';
import type { ApiSchemaFor } from '@aztec-labs/stdlib/schemas';
import { mock } from 'jest-mock-extended';

import { registerAztecNodeRpcHandlers } from './register_node_rpc_handlers.js';
import type { AztecNodeService } from './server.js';

type GetChainTipsOnly = { getChainTips(): Promise<L2Tips> };

const GetChainTipsOnlySchema: ApiSchemaFor<GetChainTipsOnly> = {
  getChainTips: AztecNodeApiSchema.getChainTips,
};

let connectivity: P2PConnectivity;

const p2p = mock<P2P>({ getP2PConnectivity: () => Promise.resolve(connectivity) });

const mockNode = mock<AztecNodeService>({
  getChainTips(): Promise<L2Tips> {
    const tipId = {
      block: { number: BlockNumber(1), hash: `0x01` },
      checkpoint: { number: CheckpointNumber(1), hash: `0x01` },
    };
    return Promise.resolve({
      proposed: { number: BlockNumber(1), hash: `0x01` },
      checkpointed: tipId,
      proven: tipId,
      finalized: tipId,
    });
  },
});
mockNode.getP2P.mockReturnValue(p2p);

describe('registerAztecNodeRpcHandlers', () => {
  it('registers aztec namespaces along with legacy aliases', () => {
    const services: NamespacedApiHandlers = {};
    const adminServices: NamespacedApiHandlers = {};

    registerAztecNodeRpcHandlers(mockNode, services, adminServices, { debug: true });

    expect(services.aztec).toEqual([mockNode, AztecNodeApiSchema]);
    expect(services.node).toBe(services.aztec);
    expect(services.p2p[0]).toBe(p2p);
    expect(services.p2p[1]).toBe(P2PApiSchema);
    expect(services.aztecDebug).toEqual([mockNode, AztecNodeDebugApiSchema]);
    expect(services.nodeDebug).toBe(services.aztecDebug);
    expect(adminServices.aztecAdmin).toEqual([mockNode, AztecNodeAdminApiSchema]);
    expect(adminServices.nodeAdmin).toBe(adminServices.aztecAdmin);
  });

  it('skips debug namespaces unless requested', () => {
    const services: NamespacedApiHandlers = {};

    registerAztecNodeRpcHandlers(mockNode, services);

    expect(services.aztecDebug).toBeUndefined();
    expect(services.nodeDebug).toBeUndefined();
  });

  describe('p2p health check', () => {
    const getP2PHealthCheck = (p2pHealthMinPeers?: number) => {
      const services: NamespacedApiHandlers = {};
      registerAztecNodeRpcHandlers(mockNode, services, undefined, { p2pHealthMinPeers });
      const healthCheck = services.p2p[2];
      expect(healthCheck).toBeDefined();
      return healthCheck!;
    };

    it('reports connectivity and stays healthy with no peers by default', async () => {
      connectivity = { enabled: true, connectedPeers: 0 };

      await expect(getP2PHealthCheck()()).resolves.toEqual({
        healthy: true,
        details: { enabled: true, connectedPeers: 0 },
      });
    });

    it('is unhealthy with fewer peers than the configured minimum', async () => {
      connectivity = { enabled: true, connectedPeers: 0 };

      await expect(getP2PHealthCheck(1)()).resolves.toEqual({
        healthy: false,
        details: { enabled: true, connectedPeers: 0 },
      });
    });

    it('is healthy with at least the configured minimum of peers', async () => {
      connectivity = { enabled: true, connectedPeers: 3 };

      await expect(getP2PHealthCheck(3)()).resolves.toEqual({
        healthy: true,
        details: { enabled: true, connectedPeers: 3 },
      });
    });

    it('is healthy when p2p is disabled regardless of the configured minimum', async () => {
      connectivity = { enabled: false, connectedPeers: 0 };

      await expect(getP2PHealthCheck(1)()).resolves.toEqual({
        healthy: true,
        details: { enabled: false, connectedPeers: 0 },
      });
    });
  });

  it('serves the API of the relayer only to admins, and only if the node has one', async () => {
    const status: RelayerStatus = { state: 'running', publishers: [EthAddress.random()], payee: EthAddress.random() };
    const collection: PendingCollection = { completion: 'unknown', isComplete: false, problems: ['L1 is down'] };
    const relayer = mock<RelayerService>({
      getStatus: () => Promise.resolve(status),
      getPendingCollection: () => Promise.resolve(collection),
      collectPending: () => Promise.resolve({ status: 'accepted' }),
    });
    const relayerNode = mock<AztecNodeService>();
    relayerNode.getP2P.mockReturnValue(p2p);
    relayerNode.getRelayer.mockReturnValue(relayer);
    const services: NamespacedApiHandlers = {};
    const adminServices: NamespacedApiHandlers = {};
    registerAztecNodeRpcHandlers(relayerNode, services, adminServices);

    const httpServer = await startHttpRpcServer(createNamespacedSafeJsonRpcServer(adminServices), { port: 0 });
    using resources = new DisposableStack();
    resources.defer(() => httpServer.close());
    const client = createSafeJsonRpcClient<RelayerApi>(`http://127.0.0.1:${httpServer.port}`, RelayerApiSchema, {
      namespaceMethods: 'relayer',
    });
    await expect(client.getStatus()).resolves.toMatchObject(status);
    await expect(client.getPendingCollection()).resolves.toEqual(collection);
    await expect(client.collectPending()).resolves.toEqual({ status: 'accepted' });
    expect(services.relayer).toBeUndefined();

    const otherAdminServices: NamespacedApiHandlers = {};
    registerAztecNodeRpcHandlers(mockNode, {}, otherAdminServices);
    expect(otherAdminServices.relayer).toBeUndefined();
  });

  it('serves node_* methods as aliases of aztec_*', async () => {
    const services: NamespacedApiHandlers = {};
    registerAztecNodeRpcHandlers(mockNode, services);

    const rpcServer = createNamespacedSafeJsonRpcServer(services);
    const httpServer = await startHttpRpcServer(rpcServer, { port: 0 });
    const url = `http://127.0.0.1:${httpServer.port}`;

    const aztecClient = createSafeJsonRpcClient<GetChainTipsOnly>(url, GetChainTipsOnlySchema, {
      namespaceMethods: 'aztec',
    });
    const legacyClient = createSafeJsonRpcClient<GetChainTipsOnly>(url, GetChainTipsOnlySchema, {
      namespaceMethods: 'node',
    });

    const expected = await aztecClient.getChainTips();
    expect(await legacyClient.getChainTips()).toEqual(expected);

    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: jsonStringify({ jsonrpc: '2.0', id: 1, method: 'node_getChainTips', params: [] }),
    });
    const body = (await response.json()) as { result: L2Tips };
    expect(body.result).toEqual(expected);

    httpServer.close();
  });
});
