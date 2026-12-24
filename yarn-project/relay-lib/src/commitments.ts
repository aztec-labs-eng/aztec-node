import { sha256ToField } from '@aztec-labs/foundation/crypto/sha256';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { computeL2ToL1MessageHash } from '@aztec-labs/stdlib/hash';
import { Buffer } from 'buffer';

import { type RelayCore, relayCoreToFields } from './core.js';
import { RelayCodecError } from './errors.js';
import { assertUint } from './integers.js';

const RELAY_DOMAIN_TAG = 'AZTEC_RELAY_V1';
const WITHDRAWAL_DOMAIN_TAG = 'AZTEC_RELAY_WITHDRAWAL_V1';

/**
 * Secret of the vault-to-ledger messages that credit an app. It is public, so that anyone can deliver a credit. The
 * messages carry the protocol's hash of it, `computeSecretHash(CREDIT_SECRET)`, and not a zero.
 */
export const CREDIT_SECRET = Fr.ZERO;

/** The ledger and vault pair that a request or withdrawal belongs to. Take it from trusted configuration. */
export type RelayDeployment = {
  l1ChainId: number;
  /** Must fit in 32 bits. */
  rollupVersion: number;
  /** The L2 contract that holds the balances of the apps. */
  ledger: AztecAddress;
  /** The L1 contract that settles requests. */
  vault: EthAddress;
};

/** A withdrawal of an app's balance from the ledger to an L1 account. */
export type RelayWithdrawal = {
  app: AztecAddress;
  /** Chosen by the app to tell its withdrawals apart. */
  salt: Fr;
  /** In AZTEC base units (uint128). */
  amount: bigint;
  recipient: EthAddress;
};

/** Computes the domain separator of the relay requests of a deployment. */
export function computeRelayDomain(deployment: RelayDeployment): Fr {
  return computeDomain(RELAY_DOMAIN_TAG, deployment);
}

/** Computes the ID of a relay request, which is also the content of its ledger-to-vault message. */
export function computeRelayRequestId(core: RelayCore, deployment: RelayDeployment): Fr {
  return sha256ToField([computeRelayDomain(deployment), ...relayCoreToFields(core)]);
}

/** Computes the domain separator of the withdrawals of a deployment. */
export function computeWithdrawalDomain(deployment: RelayDeployment): Fr {
  return computeDomain(WITHDRAWAL_DOMAIN_TAG, deployment);
}

/** Computes the ID of a withdrawal, which is also the content of its ledger-to-vault message. */
export function computeWithdrawalId(withdrawal: RelayWithdrawal, deployment: RelayDeployment): Fr {
  const { app, salt, amount, recipient } = withdrawal;
  assertUint(amount, 128, 'amount');
  return sha256ToField([computeWithdrawalDomain(deployment), app, salt, new Fr(amount), recipient.toField()]);
}

/**
 * Computes the L2-to-L1 message leaf by which the ledger sends `content` to the vault.
 * @param content - The ID of a relay request or of a withdrawal.
 */
export function computeLedgerMessageLeaf(content: Fr, deployment: RelayDeployment): Fr {
  return computeL2ToL1MessageHash({
    l2Sender: deployment.ledger,
    l1Recipient: deployment.vault,
    content,
    rollupVersion: uintField(deployment.rollupVersion, 32, 'rollupVersion'),
    chainId: uintField(deployment.l1ChainId, 64, 'l1ChainId'),
  });
}

/**
 * Computes the content of the vault-to-ledger message that credits an app. The secret of the message is
 * {@link CREDIT_SECRET}.
 * @param amount - In AZTEC base units. Must be positive and fit in 128 bits.
 */
export function computeCreditContent(app: AztecAddress, amount: bigint): Fr {
  assertUint(amount, 128, 'amount');
  if (app.isZero() || amount === 0n) {
    throw new RelayCodecError('value_out_of_range', `Cannot credit ${amount} to app ${app}`);
  }
  return sha256ToField([app, new Fr(amount)]);
}

function computeDomain(tag: string, { l1ChainId, rollupVersion, ledger, vault }: RelayDeployment): Fr {
  const paddedTag = Buffer.alloc(32);
  paddedTag.write(tag, 'ascii');
  return sha256ToField([
    paddedTag,
    uintField(l1ChainId, 64, 'l1ChainId'),
    uintField(rollupVersion, 32, 'rollupVersion'),
    ledger,
    vault.toField(),
  ]);
}

function uintField(value: number, bits: number, name: string): Fr {
  assertUint(value, bits, name);
  return new Fr(value);
}
