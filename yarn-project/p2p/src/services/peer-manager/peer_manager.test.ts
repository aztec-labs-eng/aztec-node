import type { EpochCache } from '@aztec-labs/epoch-cache';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import type {
  WorldStateSyncStatus,
  WorldStateSynchronizer,
  WorldStateSynchronizerStatus,
} from '@aztec-labs/stdlib/interfaces/server';
import { PeerErrorSeverity } from '@aztec-labs/stdlib/p2p';
import { Attributes, getTelemetryClient } from '@aztec-labs/telemetry-client';
import { jest } from '@jest/globals';
import type { PeerId } from '@libp2p/interface';
import { peerIdFromString } from '@libp2p/peer-id';
import { createSecp256k1PeerId } from '@libp2p/peer-id-factory';
import { type Multiaddr, multiaddr } from '@multiformats/multiaddr';
import { type ENR, SignableENR } from '@nethermindeth/enr';
import { Buffer } from 'buffer';
import { type MockProxy, mock } from 'jest-mock-extended';

import { type P2PConfig, getP2PDefaultConfig } from '../../config.js';
import { PeerEvent } from '../../types/index.js';
import type { FullLibp2p } from '../../util.js';
import { ReqRespSubProtocol } from '../reqresp/interface.js';
import { GoodByeReason } from '../reqresp/protocols/index.js';
import { ReqResp } from '../reqresp/reqresp.js';
import { ReqRespStatus } from '../reqresp/status.js';
import { PeerManager } from './peer_manager.js';
import { PeerScoreState, PeerScoring } from './peer_scoring.js';

describe('PeerManager', () => {
  const mockLibP2PNode: any = createMockLibP2PNode();

  const mockPeerDiscoveryService: any = {
    on: jest.fn(),
    off: jest.fn(),
    isBootstrapPeer: jest.fn().mockReturnValue(false),
    runRandomNodesQuery: jest.fn(),
    getKadValues: jest.fn().mockReturnValue([]),
  };

  const mockEpochCache = mock<EpochCache>();

  let mockReqResp: MockProxy<ReqResp>;

  let peerScoring: PeerScoring;

  let peerManager: PeerManager;
  // The function provided to the discovery servive callback will be run here
  let discoveredPeerCallback: (enr: ENR) => Promise<void>;

  beforeEach(() => {
    // Reset all mocks
    jest.clearAllMocks();

    // Setup default mock returns
    mockLibP2PNode.getPeers.mockReturnValue([]);
    mockLibP2PNode.getDialQueue.mockReturnValue([]);
    mockLibP2PNode.getConnections.mockReturnValue([]);

    mockEpochCache.getRegisteredValidators.mockResolvedValue([]);

    // Capture the callback for discovered peers
    mockPeerDiscoveryService.on.mockImplementation((event: string, callback: any) => {
      if ((event as PeerEvent) === PeerEvent.DISCOVERED) {
        discoveredPeerCallback = callback;
      }
    });

    mockReqResp = mock<ReqResp>();

    peerManager = createMockPeerManager('test', mockLibP2PNode, 3);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  const createMockENR = async () => {
    const peerId = await createSecp256k1PeerId();
    const enr = SignableENR.createFromPeerId(peerId);
    // Add required TCP multiaddr
    enr.setLocationMultiaddr(multiaddr('/ip4/127.0.0.1/tcp/8000'));
    return enr.toENR();
  };

  describe('peer management', () => {
    it('should return connected peers', async () => {
      const peerId = await createSecp256k1PeerId();
      mockLibP2PNode.getPeers.mockReturnValue([peerId]);

      const peers = peerManager.getPeers();
      expect(peers).toHaveLength(1);
      expect(peers[0].id).toBe(peerId.toString());
      expect(peers[0].status).toBe('connected');
    });

    it('should return peers in dial queue', async () => {
      const peerId = await createSecp256k1PeerId();
      mockLibP2PNode.getDialQueue.mockReturnValue([
        {
          peerId,
          status: 'queued',
          multiaddrs: [multiaddr('/ip4/127.0.0.1/tcp/8000')],
        },
      ]);

      const peers = peerManager.getPeers(true);
      expect(peers).toHaveLength(1);
      expect(peers[0].id).toBe(peerId.toString());
      expect(peers[0].status).toBe('dialing');
    });

    it('should penalize peers', async () => {
      const peerId = await createSecp256k1PeerId();

      peerManager.penalizePeer(peerId, PeerErrorSeverity.LowToleranceError);

      const score = peerManager.getPeerScore(peerId.toString());
      expect(score).toBeLessThan(0);
    });

    it('should handle heartbeat', async () => {
      // Mock some connected peers
      const connections = [{ remotePeer: 'peer1' }, { remotePeer: 'peer2' }];
      mockLibP2PNode.getConnections.mockReturnValue(connections);

      await peerManager.heartbeat();

      // Verify that discover was called
      expect(mockPeerDiscoveryService.runRandomNodesQuery).toHaveBeenCalled();
    });

    it('should send goodbye to peers on shutdown', async () => {
      const peerId = await createSecp256k1PeerId();
      const peerId2 = await createSecp256k1PeerId();
      mockLibP2PNode.getPeers.mockReturnValue([peerId, peerId2]);

      const goodbyeAndDisconnectPeerSpy = jest.spyOn(peerManager as any, 'goodbyeAndDisconnectPeer');

      await peerManager.stop();

      // Both peers were sent goodbyes on shutdown
      expect(goodbyeAndDisconnectPeerSpy).toHaveBeenCalledWith(peerId, GoodByeReason.SHUTDOWN);
      expect(goodbyeAndDisconnectPeerSpy).toHaveBeenCalledWith(peerId2, GoodByeReason.SHUTDOWN);
    });
  });

  describe('peer timeout functionality', () => {
    const discoverOnce = () => (peerManager as unknown as { discover(): Promise<void> }).discover();
    const timedOutPeersOf = () => (peerManager as unknown as { timedOutPeers: Map<string, unknown> }).timedOutPeers;
    it('should attempt to dial a discovered peer', async () => {
      const enr = await createMockENR();
      await discoveredPeerCallback(enr);

      expect(mockLibP2PNode.dial).toHaveBeenCalled();
    });

    it('should report peer count metric', async () => {
      const recordPeerCountSpy = jest.spyOn((peerManager as any).metrics, 'recordPeerCount');
      const peerId = await createSecp256k1PeerId();

      mockLibP2PNode.getConnections.mockReturnValue([{ remotePeer: peerId }]);

      await discoverOnce();

      await retryFastUntil(() => recordPeerCountSpy.mock.calls.length > 0, 'peer count metric to be recorded');

      expect(recordPeerCountSpy).toHaveBeenCalledWith(1);
    });

    it('should retry failed dials up to MAX_DIAL_ATTEMPTS', async () => {
      const enr = await createMockENR();
      mockLibP2PNode.dial.mockRejectedValue(new Error('Connection failed'));

      // First attempt - adds it to the cache
      await discoveredPeerCallback(enr);
      expect(mockLibP2PNode.dial).toHaveBeenCalledTimes(1);

      // dial peer happens asynchronously, so we need to wait
      await retryFastUntil(() => mockLibP2PNode.dial.mock.calls.length >= 1, 'first dial to complete');

      // Second attempt
      await discoverOnce();
      await retryFastUntil(() => mockLibP2PNode.dial.mock.calls.length >= 2, 'second dial to complete');
      expect(mockLibP2PNode.dial).toHaveBeenCalledTimes(2);

      // Third attempt
      await discoverOnce();
      await retryFastUntil(() => mockLibP2PNode.dial.mock.calls.length >= 3, 'third dial to complete');
      expect(mockLibP2PNode.dial).toHaveBeenCalledTimes(3);

      // After the third attempt, the peer should be removed from
      // the cache, and placed in timeout
      await discoveredPeerCallback(enr);
      expect(mockLibP2PNode.dial).toHaveBeenCalledTimes(3);
    });

    it('removes an exhausted discovered peer from the durable peer store', async () => {
      const enr = await createMockENR();
      const peerId = await enr.peerId();
      mockLibP2PNode.dial.mockRejectedValue(new Error('Connection failed'));

      // First attempt caches the peer for retry; the record must not be dropped yet.
      await discoveredPeerCallback(enr);
      await retryFastUntil(() => mockLibP2PNode.dial.mock.calls.length >= 1, 'first dial to complete');
      expect(mockLibP2PNode.peerStore.delete).not.toHaveBeenCalled();

      // Exhaust the remaining retries.
      await discoverOnce();
      await retryFastUntil(() => mockLibP2PNode.dial.mock.calls.length >= 2, 'second dial to complete');
      await discoverOnce();
      await retryFastUntil(() => mockLibP2PNode.dial.mock.calls.length >= 3, 'third dial to complete');

      // Once retries are exhausted the address-book record is removed, so a stream of
      // unreachable discovered peers cannot grow the durable peerstore without bound.
      await retryFastUntil(
        () => mockLibP2PNode.peerStore.delete.mock.calls.length >= 1,
        'peer store delete to complete',
      );
      expect(mockLibP2PNode.peerStore.delete).toHaveBeenCalledTimes(1);
      expect(mockLibP2PNode.peerStore.delete.mock.calls[0][0].toString()).toBe(peerId.toString());
    });

    it('keeps a preferred peer in the peer store after its dials fail', async () => {
      const enr = await createMockENR();
      const peerId = await enr.peerId();
      peerManager.addPreferredPeer(peerId);
      mockLibP2PNode.dial.mockRejectedValue(new Error('Connection failed'));

      await discoveredPeerCallback(enr);
      await retryFastUntil(() => mockLibP2PNode.dial.mock.calls.length >= 1, 'first dial to complete');
      await discoverOnce();
      await retryFastUntil(() => mockLibP2PNode.dial.mock.calls.length >= 2, 'second dial to complete');
      await discoverOnce();
      await retryFastUntil(() => mockLibP2PNode.dial.mock.calls.length >= 3, 'third dial to complete');
      // The peer is moved to the timeout set just before the delete decision, so waiting for it makes
      // the no-deletion assertion fire after exhaustion handling rather than before it could delete.
      await retryFastUntil(() => timedOutPeersOf().has(peerId.toString()), 'exhaustion handling to complete');

      // A configured preferred peer must survive dial failure so the operator's peer stays durable.
      expect(mockLibP2PNode.peerStore.delete).not.toHaveBeenCalled();
    });

    it('keeps a peer it is still connected to when its dials fail', async () => {
      const enr = await createMockENR();
      const peerId = await enr.peerId();
      mockLibP2PNode.dial.mockRejectedValue(new Error('Connection failed'));
      // An inbound connect or a concurrent rediscovery can hold the peer while our dial fails.
      // Report the connection per-peer while the global count stays empty so dialing still runs.
      mockLibP2PNode.getConnections.mockImplementation((pid?: PeerId) =>
        pid?.toString() === peerId.toString() ? [{ remotePeer: peerId }] : [],
      );

      await discoveredPeerCallback(enr);
      await retryFastUntil(() => mockLibP2PNode.dial.mock.calls.length >= 1, 'first dial to complete');
      await discoverOnce();
      await retryFastUntil(() => mockLibP2PNode.dial.mock.calls.length >= 2, 'second dial to complete');
      await discoverOnce();
      await retryFastUntil(() => mockLibP2PNode.dial.mock.calls.length >= 3, 'third dial to complete');
      await retryFastUntil(() => timedOutPeersOf().has(peerId.toString()), 'exhaustion handling to complete');

      // We hold a live connection, so the record (identity, gossipsub tags, redial addresses) must stay.
      expect(mockLibP2PNode.peerStore.delete).not.toHaveBeenCalled();
    });

    const triggerTimeout = async (enr: ENR) => {
      // First attempt - adds it to the cache
      await discoveredPeerCallback(enr);
      await retryFastUntil(() => mockLibP2PNode.dial.mock.calls.length >= 1, 'first dial to complete');
      // Second attempt - on heartbeat
      await discoverOnce();
      await retryFastUntil(() => mockLibP2PNode.dial.mock.calls.length >= 2, 'second dial to complete');
      // Third attempt - on heartbeat
      await discoverOnce();
    };

    it('should timeout a peer after max dial attempts and ignore it for the timeout period', async () => {
      const enr = await createMockENR();
      mockLibP2PNode.dial.mockRejectedValue(new Error('Connection failed'));

      // Fail three times to trigger timeout
      await triggerTimeout(enr);

      expect(mockLibP2PNode.dial).toHaveBeenCalledTimes(3);

      jest.useFakeTimers();

      // Try to dial immediately after timeout - should be ignored
      mockLibP2PNode.dial.mockClear();
      await discoveredPeerCallback(enr);
      expect(mockLibP2PNode.dial).not.toHaveBeenCalled();

      // Advance time by 4 minutes (less than timeout period)
      jest.advanceTimersByTime(4 * 60 * 1000);
      await discoveredPeerCallback(enr);
      expect(mockLibP2PNode.dial).not.toHaveBeenCalled();

      // Advance time to complete 5 minute timeout
      jest.advanceTimersByTime(1 * 60 * 1000);
      await discoveredPeerCallback(enr);
      expect(mockLibP2PNode.dial).toHaveBeenCalled();
    });

    it('should cleanup expired timeouts during heartbeat', async () => {
      const enr = await createMockENR();
      mockLibP2PNode.dial.mockRejectedValue(new Error('Connection failed'));

      // Fail three times to trigger timeout
      await triggerTimeout(enr);

      // Verify peer is timed out
      mockLibP2PNode.dial.mockClear();
      await discoveredPeerCallback(enr);
      expect(mockLibP2PNode.dial).not.toHaveBeenCalled();

      jest.useFakeTimers();

      // Advance time past timeout period and trigger heartbeat
      jest.advanceTimersByTime(5 * 60 * 1000);
      await peerManager.heartbeat();

      // Peer should now be allowed to dial again
      await discoveredPeerCallback(enr);
      expect(mockLibP2PNode.dial).toHaveBeenCalled();
    });

    it('should include timed out peers in getPeers when includePending is true', async () => {
      const enr = await createMockENR();
      const peerId = await enr.peerId();
      mockLibP2PNode.dial.mockRejectedValue(new Error('Connection failed'));

      // Fail three times to trigger timeout
      for (let i = 0; i < 3; i++) {
        await discoveredPeerCallback(enr);
      }

      const peers = peerManager.getPeers(true);
      const timedOutPeer = peers.find(p => p.id === peerId.toString());
      expect(timedOutPeer).toBeDefined();
      expect(timedOutPeer?.status).toBe('cached');
    });

    it('should not dial a discovered peer that is banned', async () => {
      const enr = await createMockENR();
      const peerId = await enr.peerId();

      // Drive the peer's score below the ban threshold (2 × LowTolerance + 1 × HighTolerance = -102).
      peerManager.penalizePeer(peerId, PeerErrorSeverity.LowToleranceError);
      peerManager.penalizePeer(peerId, PeerErrorSeverity.LowToleranceError);
      peerManager.penalizePeer(peerId, PeerErrorSeverity.HighToleranceError);
      expect(peerManager.isPeerAllowedToConnect(peerId.toString())).toBe(false);

      mockLibP2PNode.dial.mockClear();
      await discoveredPeerCallback(enr);
      expect(mockLibP2PNode.dial).not.toHaveBeenCalled();
    });

    it('should handle multiple peer discoveries and timeouts', async () => {
      const enr1 = await createMockENR();
      const enr2 = await createMockENR();
      const peerId1 = await enr1.peerId();
      const peerId2 = await enr2.peerId();
      mockLibP2PNode.dial.mockRejectedValue(new Error('Connection failed'));

      // Fail peer1 three times
      for (let i = 0; i < 3; i++) {
        await discoveredPeerCallback(enr1);
      }

      // Try peer2 once
      await discoveredPeerCallback(enr2);
      // Wait for async dial operations to settle - dial happens asynchronously after callback
      await retryFastUntil(() => peerManager.getPeers(true).length === 2, 'peers to be added to cache');

      const peers = peerManager.getPeers(true);
      expect(peers).toHaveLength(2);

      const peer1 = peers.find(p => p.id === peerId1.toString());
      const peer2 = peers.find(p => p.id === peerId2.toString());

      expect(peer1?.status).toBe('cached'); // timed out
      expect(peer2?.status).toBe('cached'); // in dial queue
    });

    it('should disconnect from unhealthy peers during heartbeat', async () => {
      // Create two peers with different states
      const bannedPeerId = await createSecp256k1PeerId();
      const disconnectPeerId = await createSecp256k1PeerId();
      const healthyPeerId = await createSecp256k1PeerId();

      // Mock the connections to return our test peers
      mockLibP2PNode.getConnections.mockReturnValue([
        { remotePeer: bannedPeerId },
        { remotePeer: disconnectPeerId },
        { remotePeer: healthyPeerId },
      ]);

      // Set the peer scores to trigger different states
      peerManager.penalizePeer(bannedPeerId, PeerErrorSeverity.LowToleranceError); // Will set score below -100
      peerManager.penalizePeer(bannedPeerId, PeerErrorSeverity.LowToleranceError); // Additional penalty to ensure banned state
      peerManager.penalizePeer(bannedPeerId, PeerErrorSeverity.HighToleranceError);

      peerManager.penalizePeer(disconnectPeerId, PeerErrorSeverity.LowToleranceError); // Will set score between -100 and -50
      peerManager.penalizePeer(disconnectPeerId, PeerErrorSeverity.HighToleranceError);

      // Trigger heartbeat which should call pruneUnhealthyPeers
      await peerManager.heartbeat();
      // We need second heartbeat to actually disconnect  - the first one just marks peers to disconnect
      await peerManager.heartbeat();

      await retryFastUntil(() => mockLibP2PNode.hangUp.mock.calls.length === 2, 'unhealthy peers to be disconnected');

      // Verify that hangUp and a goodbye was sent for both unhealthy peers
      expect(mockLibP2PNode.hangUp).toHaveBeenCalledWith(peerIdFromString(bannedPeerId.toString()));
      expect(mockReqResp.sendRequestToPeer).toHaveBeenCalledWith(
        bannedPeerId,
        ReqRespSubProtocol.GOODBYE,
        Buffer.from([GoodByeReason.BANNED]),
        1000,
      );

      expect(mockLibP2PNode.hangUp).toHaveBeenCalledWith(peerIdFromString(disconnectPeerId.toString()));
      expect(mockReqResp.sendRequestToPeer).toHaveBeenCalledWith(
        disconnectPeerId,
        ReqRespSubProtocol.GOODBYE,
        Buffer.from([GoodByeReason.LOW_SCORE]),
        1000,
      );

      // Verify that hangUp was not called for the healthy peer
      expect(mockLibP2PNode.hangUp).not.toHaveBeenCalledWith(peerIdFromString(healthyPeerId.toString()));

      // Verify hangUp was called exactly twice (once for each unhealthy peer)
      expect(mockLibP2PNode.hangUp).toHaveBeenCalledTimes(2);
    });

    it('should disconnect from low scoring peers above the max peer limit during heartbeat', async () => {
      // Set the maxPeerCount to 3 in the mock peer manager
      peerManager = createMockPeerManager('test', mockLibP2PNode, 3);

      const peerId1 = await createSecp256k1PeerId();
      const peerId2 = await createSecp256k1PeerId();
      const peerId3 = await createSecp256k1PeerId();
      const lowScoringPeerId1 = await createSecp256k1PeerId();
      const lowScoringPeerId2 = await createSecp256k1PeerId();

      // Mock the connections to return our test peers
      mockLibP2PNode.getConnections.mockReturnValue([
        { remotePeer: lowScoringPeerId1 },
        { remotePeer: peerId1 },
        { remotePeer: peerId2 },
        { remotePeer: lowScoringPeerId2 },
        { remotePeer: peerId3 },
      ]);

      // Set the peer scores to trigger different states
      peerManager.penalizePeer(lowScoringPeerId1, PeerErrorSeverity.MidToleranceError);
      peerManager.penalizePeer(lowScoringPeerId2, PeerErrorSeverity.HighToleranceError);
      peerManager.penalizePeer(lowScoringPeerId2, PeerErrorSeverity.HighToleranceError);
      peerManager.penalizePeer(peerId1, PeerErrorSeverity.HighToleranceError);

      // Trigger heartbeat which should remove low scoring peers to satisfy max peer limit
      await peerManager.heartbeat();
      // We need second heartbeat to actually disconnect  - the first one just marks peers to disconnect
      await peerManager.heartbeat();

      await retryFastUntil(() => mockLibP2PNode.hangUp.mock.calls.length === 2, 'low scoring peers to be disconnected');

      // Verify that hangUp and a goodbye was sent for low scoring peers to satisfy max peer limit
      expect(mockLibP2PNode.hangUp).toHaveBeenCalledWith(peerIdFromString(lowScoringPeerId1.toString()));
      expect(mockReqResp.sendRequestToPeer).toHaveBeenCalledWith(
        lowScoringPeerId1,
        ReqRespSubProtocol.GOODBYE,
        Buffer.from([GoodByeReason.MAX_PEERS]),
        1000,
      );

      expect(mockLibP2PNode.hangUp).toHaveBeenCalledWith(peerIdFromString(lowScoringPeerId2.toString()));
      expect(mockReqResp.sendRequestToPeer).toHaveBeenCalledWith(
        lowScoringPeerId2,
        ReqRespSubProtocol.GOODBYE,
        Buffer.from([GoodByeReason.MAX_PEERS]),
        1000,
      );

      // Verify that hangUp was not called for connected peers
      expect(mockLibP2PNode.hangUp).not.toHaveBeenCalledWith(peerIdFromString(peerId1.toString()));
      expect(mockLibP2PNode.hangUp).not.toHaveBeenCalledWith(peerIdFromString(peerId2.toString()));
      expect(mockLibP2PNode.hangUp).not.toHaveBeenCalledWith(peerIdFromString(peerId3.toString()));

      // Verify hangUp was called exactly twice (once for each purged peer to satisfy max peer limit)
      expect(mockLibP2PNode.hangUp).toHaveBeenCalledTimes(2);
    });

    it('should properly clean up peers on stop', async () => {
      mockLibP2PNode.getPeers.mockReturnValue([await createSecp256k1PeerId(), await createSecp256k1PeerId()]);

      await peerManager.stop();

      expect(mockLibP2PNode.removeEventListener).toHaveBeenCalledWith(PeerEvent.CONNECTED, expect.any(Function));
      expect(mockLibP2PNode.removeEventListener).toHaveBeenCalledWith(PeerEvent.DISCONNECTED, expect.any(Function));
      expect(mockPeerDiscoveryService.off).toHaveBeenCalledWith(PeerEvent.DISCOVERED, expect.any(Function));

      // Verify that goodbyes were sent to all peers
      expect(mockReqResp.sendRequestToPeer).toHaveBeenCalledTimes(2);
    });
  });

  describe('trusted peers', () => {
    it('should not prune trusted peers', async () => {
      const peerId = await createSecp256k1PeerId();
      peerManager.addTrustedPeer(peerId);

      // Penalize the peer to give it a low score
      peerManager.penalizePeer(peerId, PeerErrorSeverity.LowToleranceError);
      expect(peerManager.getPeerScore(peerId.toString())).toBeLessThan(0);

      // Mock connections to include the trusted peer
      mockLibP2PNode.getConnections.mockReturnValue([{ remotePeer: peerId }]);

      // Trigger heartbeat which should call pruneUnhealthyPeers
      await peerManager.heartbeat();

      // Give time for async operations to complete
      await retryFastUntil(
        () => mockPeerDiscoveryService.runRandomNodesQuery.mock.calls.length > 0,
        'heartbeat to complete',
      );

      // Verify that hangUp was not called for the trusted peer
      expect(mockLibP2PNode.hangUp).not.toHaveBeenCalled();
    });

    it('should prune untrusted peers and not trusted peers', async () => {
      const untrustedPeerId = await createSecp256k1PeerId();
      const trustedPeerId = await createSecp256k1PeerId();

      peerManager.addTrustedPeer(trustedPeerId);

      // Penalize the untrusted peer to give it a low score
      peerManager.penalizePeer(untrustedPeerId, PeerErrorSeverity.LowToleranceError);
      peerManager.penalizePeer(untrustedPeerId, PeerErrorSeverity.LowToleranceError);

      // Penalize the trusted peer to give it a low score
      peerManager.penalizePeer(trustedPeerId, PeerErrorSeverity.LowToleranceError);
      peerManager.penalizePeer(trustedPeerId, PeerErrorSeverity.LowToleranceError);

      // Mock connections to include both peers
      mockLibP2PNode.getConnections.mockReturnValue([{ remotePeer: untrustedPeerId }, { remotePeer: trustedPeerId }]);

      // Trigger heartbeat which should call pruneUnhealthyPeers
      await peerManager.heartbeat();

      await retryFastUntil(
        () => mockPeerDiscoveryService.runRandomNodesQuery.mock.calls.length > 0,
        'first heartbeat to complete',
      );
      // We need second heartbeat to actually disconnect  - the first one just marks peers to disconnect
      await peerManager.heartbeat();

      // Verify that hangUp was called only for the untrusted peer, not the trusted peer
      expect(mockLibP2PNode.hangUp).toHaveBeenCalledWith(peerIdFromString(untrustedPeerId.toString()));
      expect(mockLibP2PNode.hangUp).not.toHaveBeenCalledWith(peerIdFromString(trustedPeerId.toString()));
      expect(mockLibP2PNode.hangUp).toHaveBeenCalledTimes(1);
    });

    it('should not disconnect trusted peers with low scores', async () => {
      // Create a trusted peer and a regular peer
      const trustedPeerId = await createSecp256k1PeerId();
      const regularPeerId = await createSecp256k1PeerId();

      // Add the trusted peer
      peerManager.addTrustedPeer(trustedPeerId);

      // Mock connections to include both peers
      mockLibP2PNode.getConnections.mockReturnValue([{ remotePeer: trustedPeerId }, { remotePeer: regularPeerId }]);

      // Penalize both peers to give them low scores
      peerManager.penalizePeer(trustedPeerId, PeerErrorSeverity.LowToleranceError);
      peerManager.penalizePeer(trustedPeerId, PeerErrorSeverity.LowToleranceError);
      peerManager.penalizePeer(regularPeerId, PeerErrorSeverity.LowToleranceError);
      peerManager.penalizePeer(regularPeerId, PeerErrorSeverity.LowToleranceError);

      // Trigger heartbeat which should call pruneUnhealthyPeers
      await peerManager.heartbeat();

      await retryFastUntil(
        () => mockPeerDiscoveryService.runRandomNodesQuery.mock.calls.length > 0,
        'first heartbeat to complete',
      );
      // We need second heartbeat to actually disconnect  - the first one just marks peers to disconnect
      await peerManager.heartbeat();

      // Verify that hangUp was called only for the regular peer, not the trusted peer
      expect(mockLibP2PNode.hangUp).toHaveBeenCalledWith(peerIdFromString(regularPeerId.toString()));
      expect(mockLibP2PNode.hangUp).not.toHaveBeenCalledWith(peerIdFromString(trustedPeerId.toString()));
      expect(mockLibP2PNode.hangUp).toHaveBeenCalledTimes(1);
    });

    it('should not remove trusted peers from the cache during pruning', async () => {
      // Create a trusted peer and multiple regular peers
      const trustedPeerId = await createSecp256k1PeerId();

      // Add the trusted peer
      peerManager.addTrustedPeer(trustedPeerId);

      // Create a mock cached peer for the trusted peer
      const trustedEnr = await createMockENR();
      const trustedCachedPeer = {
        peerId: trustedPeerId,
        enr: trustedEnr,
        multiaddrTcp: multiaddr('/ip4/127.0.0.1/tcp/8000'),
        dialAttempts: 0,
        addedUnixMs: Date.now() - 1000, // Added 1 second ago
      };

      // Access the private cachedPeers map using type assertion
      const cachedPeersMap = (peerManager as any).cachedPeers;
      cachedPeersMap.set(trustedPeerId.toString(), trustedCachedPeer);

      // Add many regular peers to the cache to trigger pruning
      for (let i = 0; i < 101; i++) {
        // More than MAX_CACHED_PEERS (100)
        const regularPeerId = await createSecp256k1PeerId();
        const regularEnr = await createMockENR();
        const regularCachedPeer = {
          peerId: regularPeerId,
          enr: regularEnr,
          multiaddrTcp: multiaddr('/ip4/127.0.0.1/tcp/8000'),
          dialAttempts: 0,
          addedUnixMs: Date.now(),
        };
        cachedPeersMap.set(regularPeerId.toString(), regularCachedPeer);
      }

      // Trigger pruning of cached peers
      (peerManager as any).pruneCachedPeers();

      // Verify that the trusted peer is still in the cache
      expect(cachedPeersMap.has(trustedPeerId.toString())).toBe(true);

      // Verify that the cache size is at most MAX_CACHED_PEERS (100)
      expect(cachedPeersMap.size).toBeLessThanOrEqual(100);
    });

    it('should not remove trusted peers from the cache even when all peers are trusted', async () => {
      // Create multiple trusted peers exceeding the MAX_CACHED_PEERS limit
      const trustedPeerIds: PeerId[] = [];
      const cachedPeersMap = (peerManager as any).cachedPeers;

      // Clear the cache first
      cachedPeersMap.clear();

      // Create and add 110 trusted peers (exceeding the MAX_CACHED_PEERS limit of 100)
      for (let i = 0; i < 110; i++) {
        const trustedPeerId = await createSecp256k1PeerId();
        trustedPeerIds.push(trustedPeerId);
        peerManager.addTrustedPeer(trustedPeerId);

        // Create a mock cached peer for each trusted peer
        const trustedEnr = await createMockENR();
        const trustedCachedPeer = {
          peerId: trustedPeerId,
          enr: trustedEnr,
          multiaddrTcp: multiaddr('/ip4/127.0.0.1/tcp/8000'),
          dialAttempts: 0,
          addedUnixMs: Date.now() - i * 100, // Stagger the addition times
        };

        cachedPeersMap.set(trustedPeerId.toString(), trustedCachedPeer);
      }

      // Verify that we have 110 peers in the cache before pruning
      expect(cachedPeersMap.size).toBe(110);

      // Trigger pruning of cached peers
      (peerManager as any).pruneCachedPeers();

      // Verify that all trusted peers are still in the cache (no pruning occurred)
      for (const trustedPeerId of trustedPeerIds) {
        expect(cachedPeersMap.has(trustedPeerId.toString())).toBe(true);
      }

      // Verify that the cache size is still 110 (all trusted peers are kept)
      expect(cachedPeersMap.size).toBe(110);
    });

    it('should return false from isTrustedPeer when trusted peers are not initialized', async () => {
      // Create a new PeerManager instance without initializing trusted peers
      const newPeerManager = createMockPeerManager('test', mockLibP2PNode, 3);

      // Create a peer ID
      const peerId = await createSecp256k1PeerId();

      // Access the private isTrustedPeer method using type assertion
      const isTrustedPeer = (newPeerManager as any).isTrustedPeer.bind(newPeerManager);

      // Verify that isTrustedPeer returns false when trusted peers are not initialized
      expect(isTrustedPeer(peerId)).toBe(false);
    });

    it('should not disconnect trusted peers when max peer count is reached', async () => {
      // Set the maxPeerCount to 3 in the mock peer manager
      peerManager = createMockPeerManager('test', mockLibP2PNode, 3);

      // Mock sendRequestToPeer to return success for goodbye messages
      mockReqResp.sendRequestToPeer.mockResolvedValue({ status: ReqRespStatus.SUCCESS, data: Buffer.alloc(0) });

      // Create 2 trusted peers and 3 regular peers (total 5 peers, exceeding maxPeerCount of 3)
      const trustedPeerId1 = await createSecp256k1PeerId();
      const trustedPeerId2 = await createSecp256k1PeerId();
      const regularPeerId1 = await createSecp256k1PeerId();
      const regularPeerId2 = await createSecp256k1PeerId();
      const regularPeerId3 = await createSecp256k1PeerId();

      // Add the trusted peers
      peerManager.addTrustedPeer(trustedPeerId1);
      peerManager.addTrustedPeer(trustedPeerId2);

      // Add the regular peers
      mockLibP2PNode.getPeers.mockReturnValue([
        regularPeerId1,
        regularPeerId2,
        regularPeerId3,
        trustedPeerId1,
        trustedPeerId2,
      ]);

      // Give different scores to the regular peers
      peerScoring.updateScore(regularPeerId1.toString(), 100); // Higher score
      peerScoring.updateScore(regularPeerId2.toString(), 50); // Medium score
      // Leave regularPeerId3 with default score (lowest)

      // Penalize the trusted peers to give them a low score
      peerManager.penalizePeer(trustedPeerId1, PeerErrorSeverity.LowToleranceError);
      peerManager.penalizePeer(trustedPeerId2, PeerErrorSeverity.LowToleranceError);

      // Mock connections to include all peers
      mockLibP2PNode.getConnections.mockReturnValue([
        { remotePeer: trustedPeerId1 },
        { remotePeer: trustedPeerId2 },
        { remotePeer: regularPeerId1 },
        { remotePeer: regularPeerId2 },
        { remotePeer: regularPeerId3 },
      ]);

      // Mock the pruneUnhealthyPeers method to return the connections unchanged
      // This ensures prioritizePeers gets the correct connections
      jest.spyOn(peerManager as any, 'pruneUnhealthyPeers').mockImplementation(connections => connections);

      // First heartbeat: prioritizePeers marks peers for disconnect (sends goodbye and schedules)
      await peerManager.heartbeat();
      // Wait for the async goodbye messages to complete and peers to be marked for disconnect
      await retryFastUntil(() => mockReqResp.sendRequestToPeer.mock.calls.length === 2, 'goodbye messages to be sent');

      // Second heartbeat: processScheduledDisconnects actually disconnects the marked peers
      await peerManager.heartbeat();
      await retryFastUntil(() => mockLibP2PNode.hangUp.mock.calls.length === 2, 'peers to be disconnected');

      // Verify that hangUp was called for the lowest scoring regular peers
      // Since we have 2 trusted peers and maxPeerCount is 3, we can only keep 1 regular peer
      // So regularPeerId2 and regularPeerId3 should be disconnected
      expect(mockLibP2PNode.hangUp).toHaveBeenCalledWith(peerIdFromString(regularPeerId2.toString()));
      expect(mockLibP2PNode.hangUp).toHaveBeenCalledWith(peerIdFromString(regularPeerId3.toString()));

      // Verify that hangUp was not called for the trusted peers and the highest scoring regular peer
      expect(mockLibP2PNode.hangUp).not.toHaveBeenCalledWith(peerIdFromString(trustedPeerId1.toString()));
      expect(mockLibP2PNode.hangUp).not.toHaveBeenCalledWith(peerIdFromString(trustedPeerId2.toString()));
      expect(mockLibP2PNode.hangUp).not.toHaveBeenCalledWith(peerIdFromString(regularPeerId1.toString()));

      // Verify that goodbye messages were sent to the disconnected peers
      expect(mockReqResp.sendRequestToPeer).toHaveBeenCalledWith(
        regularPeerId2,
        ReqRespSubProtocol.GOODBYE,
        Buffer.from([GoodByeReason.MAX_PEERS]),
        1000,
      );
      expect(mockReqResp.sendRequestToPeer).toHaveBeenCalledWith(
        regularPeerId3,
        ReqRespSubProtocol.GOODBYE,
        Buffer.from([GoodByeReason.MAX_PEERS]),
        1000,
      );
    });
  });

  describe('private peers', () => {
    it('should not prune private peers with low scores', async () => {
      const privatePeerId = await createSecp256k1PeerId();
      const regularPeerId = await createSecp256k1PeerId();

      peerManager.addPrivatePeer(privatePeerId);

      mockLibP2PNode.getConnections.mockReturnValue([{ remotePeer: privatePeerId }, { remotePeer: regularPeerId }]);

      peerManager.penalizePeer(privatePeerId, PeerErrorSeverity.LowToleranceError);
      peerManager.penalizePeer(privatePeerId, PeerErrorSeverity.LowToleranceError);
      peerManager.penalizePeer(regularPeerId, PeerErrorSeverity.LowToleranceError);
      peerManager.penalizePeer(regularPeerId, PeerErrorSeverity.LowToleranceError);

      await peerManager.heartbeat();

      await retryFastUntil(
        () => mockPeerDiscoveryService.runRandomNodesQuery.mock.calls.length > 0,
        'first heartbeat to complete',
      );
      // We need second heartbeat to actually disconnect  - the first one just marks peers to disconnect
      await peerManager.heartbeat();

      expect(mockLibP2PNode.hangUp).toHaveBeenCalledWith(peerIdFromString(regularPeerId.toString()));
      expect(mockLibP2PNode.hangUp).not.toHaveBeenCalledWith(peerIdFromString(privatePeerId.toString()));
      expect(mockLibP2PNode.hangUp).toHaveBeenCalledTimes(1);
    });

    it('should not remove private peers from the cache during pruning', async () => {
      const privatePeerId = await createSecp256k1PeerId();

      peerManager.addPrivatePeer(privatePeerId);

      const privateEnr = await createMockENR();
      const privateCachedPeer = {
        peerId: privatePeerId,
        enr: privateEnr,
        multiaddrTcp: multiaddr('/ip4/127.0.0.1/tcp/8000'),
        dialAttempts: 0,
        addedUnixMs: Date.now() - 1000,
      };

      const cachedPeersMap = (peerManager as any).cachedPeers;
      cachedPeersMap.set(privatePeerId.toString(), privateCachedPeer);

      for (let i = 0; i < 101; i++) {
        const regularPeerId = await createSecp256k1PeerId();
        const regularEnr = await createMockENR();
        const regularCachedPeer = {
          peerId: regularPeerId,
          enr: regularEnr,
          multiaddrTcp: multiaddr('/ip4/127.0.0.1/tcp/8000'),
          dialAttempts: 0,
          addedUnixMs: Date.now(),
        };
        cachedPeersMap.set(regularPeerId.toString(), regularCachedPeer);
      }

      (peerManager as any).pruneCachedPeers();

      expect(cachedPeersMap.has(privatePeerId.toString())).toBe(true);
      expect(cachedPeersMap.size).toBeLessThanOrEqual(100);
    });

    it('should return false from isPrivatePeer when private peers are not initialized', async () => {
      const newPeerManager = createMockPeerManager('test', mockLibP2PNode, 3);

      const peerId = await createSecp256k1PeerId();

      const isPrivatePeer = (newPeerManager as any).isPrivatePeer.bind(newPeerManager);

      expect(isPrivatePeer(peerId)).toBe(false);
    });

    it('should initialize private peers from config', async () => {
      const peerId = await createSecp256k1PeerId();
      const enr = SignableENR.createFromPeerId(peerId);
      enr.setLocationMultiaddr(multiaddr('/ip4/127.0.0.1/tcp/8000'));

      const newPeerManager = createMockPeerManager('test', mockLibP2PNode, 3, [], [enr]);

      await newPeerManager.initializePeers();

      const isPrivatePeer = (newPeerManager as any).isPrivatePeer.bind(newPeerManager);

      expect(isPrivatePeer(peerId)).toBe(true);
    });

    it('should handle a peer being both trusted and private', async () => {
      const trustedAndPrivatePeerId = await createSecp256k1PeerId();

      peerManager.addTrustedPeer(trustedAndPrivatePeerId);
      peerManager.addPrivatePeer(trustedAndPrivatePeerId);

      mockLibP2PNode.getConnections.mockReturnValue([{ remotePeer: trustedAndPrivatePeerId }]);

      mockLibP2PNode.getPeers.mockReturnValue([trustedAndPrivatePeerId]);

      peerManager.penalizePeer(trustedAndPrivatePeerId, PeerErrorSeverity.LowToleranceError);
      peerManager.penalizePeer(trustedAndPrivatePeerId, PeerErrorSeverity.LowToleranceError);
      await peerManager.heartbeat();

      await retryFastUntil(
        () => mockPeerDiscoveryService.runRandomNodesQuery.mock.calls.length > 0,
        'heartbeat to complete',
      );

      expect(mockLibP2PNode.hangUp).not.toHaveBeenCalled();

      const peers = peerManager.getPeers();

      expect(peers.length).toBe(1);
      expect(peers[0].id).toBe(trustedAndPrivatePeerId.toString());
    });
  });

  describe('preferred peers', () => {
    it('should not prune preferred peers with low scores', async () => {
      const preferredPeerId = await createSecp256k1PeerId();
      const regularPeerId = await createSecp256k1PeerId();

      peerManager.addPreferredPeer(preferredPeerId);

      mockLibP2PNode.getConnections.mockReturnValue([{ remotePeer: preferredPeerId }, { remotePeer: regularPeerId }]);

      peerManager.penalizePeer(preferredPeerId, PeerErrorSeverity.LowToleranceError);
      peerManager.penalizePeer(preferredPeerId, PeerErrorSeverity.LowToleranceError);
      peerManager.penalizePeer(regularPeerId, PeerErrorSeverity.LowToleranceError);
      peerManager.penalizePeer(regularPeerId, PeerErrorSeverity.LowToleranceError);

      await peerManager.heartbeat();

      await retryFastUntil(
        () => mockPeerDiscoveryService.runRandomNodesQuery.mock.calls.length > 0,
        'first heartbeat to complete',
      );
      // We need second heartbeat to actually disconnect  - the first one just marks peers to disconnect
      await peerManager.heartbeat();

      expect(mockLibP2PNode.hangUp).toHaveBeenCalledWith(peerIdFromString(regularPeerId.toString()));
      expect(mockLibP2PNode.hangUp).not.toHaveBeenCalledWith(peerIdFromString(preferredPeerId.toString()));
      expect(mockLibP2PNode.hangUp).toHaveBeenCalledTimes(1);
    });

    it('should not remove preferred peers from the cache during pruning', async () => {
      const preferredPeerId = await createSecp256k1PeerId();

      peerManager.addPreferredPeer(preferredPeerId);

      const preferredEnr = await createMockENR();
      const preferredCachePeer = {
        peerId: preferredPeerId,
        enr: preferredEnr,
        multiaddrTcp: multiaddr('/ip4/127.0.0.1/tcp/8000'),
        dialAttempts: 0,
        addedUnixMs: Date.now() - 1000,
      };

      const cachedPeersMap = (peerManager as any).cachedPeers;
      cachedPeersMap.set(preferredPeerId.toString(), preferredCachePeer);

      for (let i = 0; i < 101; i++) {
        const regularPeerId = await createSecp256k1PeerId();
        const regularEnr = await createMockENR();
        const regularCachedPeer = {
          peerId: regularPeerId,
          enr: regularEnr,
          multiaddrTcp: multiaddr('/ip4/127.0.0.1/tcp/8000'),
          dialAttempts: 0,
          addedUnixMs: Date.now(),
        };
        cachedPeersMap.set(regularPeerId.toString(), regularCachedPeer);
      }

      (peerManager as any).pruneCachedPeers();

      expect(cachedPeersMap.has(preferredPeerId.toString())).toBe(true);
      expect(cachedPeersMap.size).toBeLessThanOrEqual(100);
    });

    it('should return false from isPreferredPeer when preferred peers are not initialized', async () => {
      const newPeerManager = createMockPeerManager('test', mockLibP2PNode, 3);

      const peerId = await createSecp256k1PeerId();

      const isPreferredPeer = (newPeerManager as any).isPreferredPeer.bind(newPeerManager);

      expect(isPreferredPeer(peerId)).toBe(false);
    });

    it('should initialize preferred peers from config', async () => {
      const peerId = await createSecp256k1PeerId();
      const enr = SignableENR.createFromPeerId(peerId);
      enr.setLocationMultiaddr(multiaddr('/ip4/127.0.0.1/tcp/8000'));

      const validatorAddress = [EthAddress.random()];
      mockEpochCache.getRegisteredValidators.mockResolvedValue(validatorAddress);
      const newPeerManager = createMockPeerManager('test', mockLibP2PNode, 3, [], [], [enr]);

      newPeerManager.registerThisValidatorAddresses(validatorAddress);
      await newPeerManager.heartbeat();

      const isPreferredPeer = (newPeerManager as any).isPreferredPeer.bind(newPeerManager);

      expect(isPreferredPeer(peerId)).toBe(true);
    });

    describe('updatePreferredPeers', () => {
      const createPreferredPeer = async (port: number, withTcpAddress = true) => {
        const peerId = await createSecp256k1PeerId();
        const enr = SignableENR.createFromPeerId(peerId);
        if (withTcpAddress) {
          enr.setLocationMultiaddr(multiaddr(`/ip4/127.0.0.1/tcp/${port}`));
        }
        return { peerId, enr: enr.encodeTxt() };
      };

      let node: any;
      let manager: PeerManager;

      beforeEach(() => {
        node = createMockLibP2PNode([], []);
        manager = createMockPeerManager('test', node, 3);
      });

      it('adds new preferred peers as direct peers', async () => {
        const peer = await createPreferredPeer(9001);

        await manager.updatePreferredPeers([peer.enr]);

        expect(node.services.pubsub.direct.has(peer.peerId.toString())).toBe(true);

        const [mergedPeerId, mergedData] = node.peerStore.merge.mock.calls[0];
        expect(mergedPeerId.toString()).toEqual(peer.peerId.toString());
        expect(mergedData.multiaddrs.map((addr: Multiaddr) => addr.toString())).toEqual(['/ip4/127.0.0.1/tcp/9001']);
      });

      it('removes peers that are no longer preferred', async () => {
        const kept = await createPreferredPeer(9001);
        const dropped = await createPreferredPeer(9002);

        await manager.updatePreferredPeers([kept.enr, dropped.enr]);
        await manager.updatePreferredPeers([kept.enr]);

        expect(node.services.pubsub.direct.has(kept.peerId.toString())).toBe(true);
        expect(node.services.pubsub.direct.has(dropped.peerId.toString())).toBe(false);
      });

      it('keeps a removed peer connected', async () => {
        node.getConnections.mockImplementation((peerId?: PeerId) => (peerId ? [{ remotePeer: peerId }] : []));
        const dropped = await createPreferredPeer(9002);

        await manager.updatePreferredPeers([dropped.enr]);
        await manager.updatePreferredPeers([]);
        await manager.heartbeat();

        expect(node.hangUp).not.toHaveBeenCalled();
      });

      it('rejects the whole update when an ENR is invalid, leaving the preferred set untouched', async () => {
        const existing = await createPreferredPeer(9001);
        const incoming = await createPreferredPeer(9002);
        await manager.updatePreferredPeers([existing.enr]);

        await expect(manager.updatePreferredPeers([incoming.enr, 'not-an-enr'])).rejects.toThrow();

        expect(node.services.pubsub.direct.has(existing.peerId.toString())).toBe(true);
        expect(node.services.pubsub.direct.has(incoming.peerId.toString())).toBe(false);
      });

      it('rejects an update carrying an ENR without a TCP address', async () => {
        const noTcpAddress = await createPreferredPeer(0, false);

        await expect(manager.updatePreferredPeers([noTcpAddress.enr])).rejects.toThrow('no TCP address');

        expect(node.services.pubsub.direct.size).toBe(0);
      });

      it('re-applies the updated list on the next validator heartbeat', async () => {
        const validatorAddresses = [EthAddress.random()];
        mockEpochCache.getRegisteredValidators.mockResolvedValue(validatorAddresses);
        manager.registerThisValidatorAddresses(validatorAddresses);

        const peer = await createPreferredPeer(9001);
        await manager.updatePreferredPeers([peer.enr]);
        node.services.pubsub.direct.clear();

        await manager.heartbeat();

        expect(node.services.pubsub.direct.has(peer.peerId.toString())).toBe(true);
      });
    });
  });

  describe('connection gating', () => {
    it('should deny connection from a banned peer', async () => {
      const peerId = await createSecp256k1PeerId();
      const peerIdStr = peerId.toString();

      // A peer with no penalties is allowed to connect.
      expect(peerManager.isPeerAllowedToConnect(peerIdStr)).toBe(true);

      // Drive the peer's score below the ban threshold (2 × LowTolerance + 1 × HighTolerance = -102).
      peerManager.penalizePeer(peerId, PeerErrorSeverity.LowToleranceError);
      peerManager.penalizePeer(peerId, PeerErrorSeverity.LowToleranceError);
      peerManager.penalizePeer(peerId, PeerErrorSeverity.HighToleranceError);

      // The connection gater (via isPeerAllowedToConnect) now refuses the banned peer, so it cannot
      // reconnect for the ban duration.
      expect(peerManager.isPeerAllowedToConnect(peerIdStr)).toBe(false);
    });
  });

  describe('disconnect penalty retention', () => {
    // Drive the real DISCONNECTED listener instead of the private handler.
    function fireDisconnect(node: ReturnType<typeof createMockLibP2PNode>, peerId: PeerId): void {
      const call = node.addEventListener.mock.calls.find((c: unknown[]) => c[0] === PeerEvent.DISCONNECTED);
      call[1](new CustomEvent(PeerEvent.DISCONNECTED, { detail: peerId }));
    }

    it('keeps a disconnected non-healthy peer score so a reconnect resumes its penalty', async () => {
      const node = createMockLibP2PNode();
      createMockPeerManager('disc-retain', node, 3);
      const peerId = await createSecp256k1PeerId();
      const peerIdStr = peerId.toString();

      peerScoring.updateScore(peerIdStr, -60); // Disconnect: below disconnect, above ban
      expect(peerScoring.getScoreState(peerIdStr)).toBe(PeerScoreState.Disconnect);

      fireDisconnect(node, peerId);

      // The penalty survives the disconnect, so a reconnecting identity does not start clean.
      expect(peerScoring.getScoreState(peerIdStr)).toBe(PeerScoreState.Disconnect);
      expect(peerScoring.getScore(peerIdStr)).toBeLessThan(0);
    });

    it('removes a healthy peer on disconnect, since it carries no penalty worth keeping', async () => {
      const node = createMockLibP2PNode();
      createMockPeerManager('disc-healthy', node, 3);
      const peerId = await createSecp256k1PeerId();
      const peerIdStr = peerId.toString();

      peerScoring.updateScore(peerIdStr, -1); // still Healthy
      expect(peerScoring.getScoreState(peerIdStr)).toBe(PeerScoreState.Healthy);

      fireDisconnect(node, peerId);
      expect(peerScoring.getScore(peerIdStr)).toBe(0);
    });

    it('keeps a banned identity refused on reconnect after disconnect', async () => {
      const node = createMockLibP2PNode();
      const pm = createMockPeerManager('disc-banned', node, 3);
      const peerId = await createSecp256k1PeerId();

      peerScoring.updateScore(peerId.toString(), -150); // crosses the ban threshold
      expect(pm.isPeerAllowedToConnect(peerId)).toBe(false);

      fireDisconnect(node, peerId);

      // The ban is a separate record, so the peer stays refused.
      expect(pm.isPeerAllowedToConnect(peerId)).toBe(false);
    });
  });

  describe('goodbye metrics', () => {
    it('should record metrics when receiving goodbye messages', async () => {
      const peerId = await createSecp256k1PeerId();

      // Get reference to the counter's add function
      const goodbyeReceivedMetric = jest.spyOn((peerManager as any).metrics.receivedGoodbyes, 'add');

      // Test receiving goodbye for different reasons
      peerManager.goodbyeReceived(peerId, GoodByeReason.BANNED);
      expect(goodbyeReceivedMetric).toHaveBeenCalledWith(1, { [Attributes.P2P_GOODBYE_REASON]: 'banned' });

      peerManager.goodbyeReceived(peerId, GoodByeReason.LOW_SCORE);
      expect(goodbyeReceivedMetric).toHaveBeenCalledWith(1, { [Attributes.P2P_GOODBYE_REASON]: 'low_score' });

      peerManager.goodbyeReceived(peerId, GoodByeReason.SHUTDOWN);
      expect(goodbyeReceivedMetric).toHaveBeenCalledWith(1, { [Attributes.P2P_GOODBYE_REASON]: 'shutdown' });
    });

    it('should record metrics when sending goodbye messages', async () => {
      const peerId = await createSecp256k1PeerId();

      // Get reference to the counter's add function
      const goodbyeSentMetric = jest.spyOn((peerManager as any).metrics.sentGoodbyes, 'add');

      // Mock connections to include our test peer
      mockLibP2PNode.getConnections.mockReturnValue([{ remotePeer: peerId }]);

      // Test sending goodbye for different scenarios

      // Test banned scenario
      peerManager.penalizePeer(peerId, PeerErrorSeverity.LowToleranceError); // Set score below -100
      peerManager.penalizePeer(peerId, PeerErrorSeverity.LowToleranceError);
      peerManager.penalizePeer(peerId, PeerErrorSeverity.HighToleranceError);
      await peerManager.heartbeat();
      expect(goodbyeSentMetric).toHaveBeenCalledWith(1, { [Attributes.P2P_GOODBYE_REASON]: 'banned' });

      // Reset mocks
      mockLibP2PNode.getPeers.mockReturnValue([{ remotePeer: peerId }]);

      // Test shutdown scenario
      await peerManager.stop();
      expect(goodbyeSentMetric).toHaveBeenCalledWith(1, { [Attributes.P2P_GOODBYE_REASON]: 'shutdown' });
    });
  });

  describe('zero connected peers warning', () => {
    // A 1s heartbeat means the once-a-minute throttle spans 60 heartbeats.
    const peerCheckIntervalMS = 1000;
    const heartbeatsPerWarning = 60;
    const zeroPeerHeartbeatsThreshold = 3;

    const createManager = () =>
      createMockPeerManager('zero-peers', mockLibP2PNode, 3, undefined, undefined, undefined, { peerCheckIntervalMS });

    const runHeartbeats = async (manager: PeerManager, count: number) => {
      for (let i = 0; i < count; i++) {
        await manager.heartbeat();
      }
    };

    it('does not warn before the threshold of consecutive zero-peer heartbeats', async () => {
      const manager = createManager();
      const warnSpy = jest.spyOn((manager as any).logger, 'warn');

      await runHeartbeats(manager, zeroPeerHeartbeatsThreshold - 1);

      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('warns once zero peers persists across consecutive heartbeats', async () => {
      const manager = createManager();
      const warnSpy = jest.spyOn((manager as any).logger, 'warn');

      await runHeartbeats(manager, zeroPeerHeartbeatsThreshold);

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('no connected peers'),
        expect.objectContaining({ zeroPeerHeartbeats: zeroPeerHeartbeatsThreshold }),
      );
    });

    it('throttles repeated warnings while peers stay at zero', async () => {
      const manager = createManager();
      const warnSpy = jest.spyOn((manager as any).logger, 'warn');

      await runHeartbeats(manager, zeroPeerHeartbeatsThreshold + heartbeatsPerWarning - 1);
      expect(warnSpy).toHaveBeenCalledTimes(1);

      await runHeartbeats(manager, 1);
      expect(warnSpy).toHaveBeenCalledTimes(2);
    });

    it('does not warn while peers are connected', async () => {
      const manager = createManager();
      const warnSpy = jest.spyOn((manager as any).logger, 'warn');
      mockLibP2PNode.getPeers.mockReturnValue([await createSecp256k1PeerId()]);

      await runHeartbeats(manager, zeroPeerHeartbeatsThreshold + 5);

      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('logs once when connectivity is restored after a warning', async () => {
      const manager = createManager();
      const warnSpy = jest.spyOn((manager as any).logger, 'warn');
      const infoSpy = jest.spyOn((manager as any).logger, 'info');

      await runHeartbeats(manager, zeroPeerHeartbeatsThreshold);
      expect(warnSpy).toHaveBeenCalledTimes(1);

      mockLibP2PNode.getPeers.mockReturnValue([await createSecp256k1PeerId(), await createSecp256k1PeerId()]);
      await runHeartbeats(manager, 3);

      const restoredLogs = infoSpy.mock.calls.filter(([message]) =>
        (message as string).includes('connectivity restored'),
      );
      expect(restoredLogs).toHaveLength(1);
      expect(restoredLogs[0][1]).toEqual(expect.objectContaining({ connectedPeerCount: 2 }));
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });
  });

  function createMockLibP2PNode(peers?: PeerId[], connections?: any[]): any {
    return {
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
      getPeers: jest.fn().mockReturnValue(peers),
      getDialQueue: jest.fn().mockReturnValue([]),
      getConnections: jest.fn().mockReturnValue(connections),
      peerStore: { merge: jest.fn(), delete: jest.fn() },
      dial: jest.fn().mockImplementation(() => Promise.resolve()),
      hangUp: jest.fn(),
      services: { pubsub: { direct: new Set() } },
    };
  }

  function createMockPeerManager(
    name: string,
    node: FullLibp2p,
    maxPeerCount: number,
    trustedPeers?: SignableENR[],
    privatePeers?: SignableENR[],
    preferredPeers?: SignableENR[],
    additionalConfig: Partial<P2PConfig> = {},
    protocolVersion = 'Version 1.2',
    latestBlockHash = '0x1234567890abcdef',
    epochCache = mockEpochCache,
  ): PeerManager {
    const config = {
      ...getP2PDefaultConfig(),
      ...additionalConfig,
      trustedPeers: trustedPeers ? trustedPeers.map(peer => peer.encodeTxt()) : [],
      privatePeers: privatePeers ? privatePeers.map(peer => peer.encodeTxt()) : [],
      preferredPeers: preferredPeers ? preferredPeers.map(peer => peer.encodeTxt()) : [],
      maxPeerCount: maxPeerCount,
    };
    peerScoring = new PeerScoring(config);
    const mockWorldStateSynchronizer = {
      status: () =>
        Promise.resolve({
          syncSummary: {
            latestBlockHash,
            latestBlockNumber: 100,
            finalizedBlockNumber: 90,
            oldestHistoricBlockNumber: 43,
            treesAreSynched: true,
          } as WorldStateSyncStatus,
        } as WorldStateSynchronizerStatus),
    };

    return new PeerManager(
      node,
      mockPeerDiscoveryService,
      config,
      getTelemetryClient(),
      createLogger(name),
      peerScoring,
      mockReqResp,
      mockWorldStateSynchronizer as WorldStateSynchronizer,
      protocolVersion,
      epochCache,
    );
  }
});
