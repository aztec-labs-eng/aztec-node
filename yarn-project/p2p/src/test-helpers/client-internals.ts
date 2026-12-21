import type { P2P } from '../client/interface.js';
import { P2PClient } from '../client/p2p_client.js';
import { LibP2PService } from '../services/libp2p/libp2p_service.js';
import { PeerManager } from '../services/peer-manager/peer_manager.js';
import { ReqResp } from '../services/reqresp/reqresp.js';

/** Returns the concrete client behind a P2P interface. Throws if it is any other implementation. */
export function getP2PClient(p2p: P2P): P2PClient {
  if (!(p2p instanceof P2PClient)) {
    throw new Error(`Expected a P2PClient but got ${p2p.constructor.name}`);
  }
  return p2p;
}

/** Returns the libp2p service a client runs on. Throws if the client runs on any other service. */
export function getLibP2PService(p2p: P2P): LibP2PService {
  const service = getP2PClient(p2p)['p2pService'];
  if (!(service instanceof LibP2PService)) {
    throw new Error(`Expected a LibP2PService but got ${service.constructor.name}`);
  }
  return service;
}

/** Returns the req/resp service a client runs on. Throws if it is a mock one, such as that of a mock gossip network. */
export function getReqResp(p2p: P2P): ReqResp {
  const reqresp = getLibP2PService(p2p)['reqresp'];
  if (!(reqresp instanceof ReqResp)) {
    throw new Error(`Expected a ReqResp but got ${reqresp.constructor.name}`);
  }
  return reqresp;
}

/** Returns the peer manager a client runs on. Throws if it is a dummy one, such as that of a mock gossip network. */
export function getPeerManager(p2p: P2P): PeerManager {
  const peerManager = getLibP2PService(p2p)['peerManager'];
  if (!(peerManager instanceof PeerManager)) {
    throw new Error(`Expected a PeerManager but got ${peerManager.constructor.name}`);
  }
  return peerManager;
}
