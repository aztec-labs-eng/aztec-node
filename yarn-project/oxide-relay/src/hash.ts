// Modified from yarn-project/oxide-lib-tee/src/content_hash.ts, yarn-project/oxide-lib-tee/src/hash.ts and
// yarn-project/oxide-lib/src/hash.ts of Oxide. See NOTICE.md.
import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { keccak256 } from '@aztec-labs/foundation/crypto/keccak';
import { sha256, sha256ToField } from '@aztec-labs/foundation/crypto/sha256';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { computeL2ToL1MessageHash } from '@aztec-labs/stdlib/hash';
import { L1Actor, L1ToL2Message, L2Actor } from '@aztec-labs/stdlib/messaging';
import type { TxHash } from '@aztec-labs/stdlib/tx';
import { Buffer } from 'buffer';

import {
  PORTAL_CONSTANT_SECRET_HASH,
  TEE_REGISTRY_L2_RECIPIENT,
  TEE_SIG_DOMAIN_WITHDRAWAL_FINALIZED,
} from './constants.js';
import type { PortalDomain, SecpPublicKey, WithdrawalFinalizationData } from './types.js';

const MAX_U128 = (1n << 128n) - 1n;

/** Returns the hash of the message with which the L2 token tells the portal about a withdrawal. */
export function computeWithdrawMessageHash(domain: PortalDomain, data: WithdrawalFinalizationData): Fr {
  assertU128('amount', data.amount);
  assertU128('prover tip', data.proverTip);
  const content = sha256ToField([
    getSelector('withdraw(address,bytes32,uint256,uint256,uint256)'),
    data.executor.toField(),
    sha256ToField([data.userPayload]),
    new Fr(data.amount),
    new Fr(data.proverTip),
    data.randomness,
  ]);
  return computeL2ToL1MessageHash({
    l2Sender: domain.l2Token,
    l1Recipient: domain.l1Portal,
    content,
    rollupVersion: new Fr(domain.rollupVersion),
    chainId: new Fr(domain.l1ChainId),
  });
}

/** Returns the ID by which the portal knows that a withdrawal was paid. */
export function computeWithdrawalId(txHash: TxHash, messageHash: Fr): Buffer32 {
  return Buffer32.fromBuffer(sha256(Buffer.concat([txHash.toBuffer(), messageHash.toBuffer()])));
}

/** Returns what an enclave signs to finalize a withdrawal, which the portal computes too. */
export function computeFinalDigest(
  { teeRegistry }: Pick<PortalDomain, 'teeRegistry'>,
  archiveRoot: Fr,
  withdrawalId: Buffer32,
  messageHash: Fr,
): Buffer32 {
  return Buffer32.fromBuffer(
    sha256(
      Buffer.concat([
        Buffer.from([TEE_SIG_DOMAIN_WITHDRAWAL_FINALIZED]),
        teeRegistry.toBuffer(),
        archiveRoot.toBuffer(),
        withdrawalId.toBuffer(),
        messageHash.toBuffer(),
      ]),
    ),
  );
}

/** Returns the hash of the message with which a registry tells L2 about an enclave. */
export function computeSignerRegistrationMessageHash(
  domain: Pick<PortalDomain, 'teeRegistry' | 'l1ChainId' | 'rollupVersion'>,
  publicKey: SecpPublicKey,
  leafIndex: Fr,
): Fr {
  return new L1ToL2Message(
    new L1Actor(domain.teeRegistry, Number(domain.l1ChainId)),
    new L2Actor(AztecAddress.fromBigIntUnsafe(TEE_REGISTRY_L2_RECIPIENT), Number(domain.rollupVersion)),
    sha256ToField([getSelector('register_signer(bytes32,bytes32)'), publicKey.x.toBuffer(), publicKey.y.toBuffer()]),
    new Fr(PORTAL_CONSTANT_SECRET_HASH),
    leafIndex,
  ).hash();
}

/** Returns the address of a key on L1, by which registries, portals and fleets know an enclave. */
export function computeEnclaveAddress({ x, y }: SecpPublicKey): EthAddress {
  return new EthAddress(keccak256(Buffer.concat([x.toBuffer(), y.toBuffer()])).subarray(12));
}

function getSelector(signature: string): Buffer {
  return keccak256(Buffer.from(signature)).subarray(0, 4);
}

function assertU128(name: string, value: bigint): void {
  if (value < 0n || value > MAX_U128) {
    throw new Error(`The ${name} must fit in 128 bits, got ${value}`);
  }
}
