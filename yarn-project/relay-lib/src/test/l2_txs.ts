import { DomainSeparator } from '@aztec-labs/constants';
import { randomInt } from '@aztec-labs/foundation/crypto/random';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EventSelector } from '@aztec-labs/stdlib/abi';
import { RevertCode } from '@aztec-labs/stdlib/avm';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { computeLogTag } from '@aztec-labs/stdlib/hash';
import { PublicLog } from '@aztec-labs/stdlib/logs';
import { mockTx } from '@aztec-labs/stdlib/testing';
import { type BlockHeader, HashedValues, Tx, TxEffect } from '@aztec-labs/stdlib/tx';

import { type RelayDeployment, computeLedgerMessageLeaf, computeRelayRequestId } from '../commitments.js';
import { type RelayCore, computeReservation, relayCoreToFields, unpackRelayTerms } from '../core.js';
import { RELAY_DEBIT_SELECTOR_V1, RELAY_REQUESTED_EVENT_SELECTOR_V1 } from '../ledger.js';

/** A call to the debit function of the ledger. By default it is one that the ledger makes, in the setup phase. */
export type TestDebitCall = {
  core: RelayCore;
  /** Fields after the core, which do not have to be a valid payload. */
  payloadFields?: Fr[];
  phase?: 'setup' | 'app' | 'teardown';
  contract?: AztecAddress;
  msgSender?: AztecAddress;
};

/** Returns an event as the ledger emits it. */
export async function makeLedgerEvent(ledger: AztecAddress, selector: EventSelector, fields: Fr[]): Promise<PublicLog> {
  return new PublicLog(ledger, [await computeLogTag(selector.toField(), DomainSeparator.EVENT_LOG_TAG), ...fields]);
}

/** Returns the event and the message with which the ledger issues a request. */
export async function makeRequestEffects(
  core: RelayCore,
  deployment: RelayDeployment,
): Promise<{ log: PublicLog; message: Fr }> {
  return {
    log: await makeLedgerEvent(deployment.ledger, RELAY_REQUESTED_EVENT_SELECTOR_V1, relayCoreToFields(core)),
    message: computeLedgerMessageLeaf(computeRelayRequestId(core, deployment), deployment),
  };
}

/**
 * Returns a transaction with some debit calls, and its effects. By default, the effects are the ones of calls that all
 * succeed, whoever makes them.
 */
export async function makeRelayTx(
  deployment: RelayDeployment,
  calls: TestDebitCall[],
  {
    anchorBlockHeader,
    ...effectOverrides
  }: { anchorBlockHeader?: BlockHeader } & Partial<Pick<TxEffect, 'revertCode' | 'publicLogs' | 'l2ToL1Msgs'>> = {},
): Promise<{ tx: Tx; effects: TxEffect }> {
  const getCalls = (wanted: TestDebitCall['phase']) => calls.filter(({ phase = 'setup' }) => phase === wanted);
  const [setup, app, teardown] = [getCalls('setup'), getCalls('app'), getCalls('teardown')];
  const { data, chonkProof } = await mockTx(randomInt(2 ** 40), {
    numberOfNonRevertiblePublicCallRequests: setup.length,
    numberOfRevertiblePublicCallRequests: app.length,
    hasPublicTeardownCallRequest: teardown.length > 0,
    anchorBlockHeader,
  });

  const requests = [
    ...data.getNonRevertiblePublicCallRequests(),
    ...data.getRevertiblePublicCallRequests(),
    ...(teardown.length > 0 ? [data.getTeardownPublicCallRequest()!] : []),
  ];
  const publicFunctionCalldata: HashedValues[] = [];
  for (const [i, { core, payloadFields = [], contract, msgSender }] of [...setup, ...app, ...teardown].entries()) {
    const [appField, ...rest] = relayCoreToFields(core);
    const calldata = await HashedValues.fromCalldata([
      RELAY_DEBIT_SELECTOR_V1.toField(),
      appField,
      new Fr(computeReservation(unpackRelayTerms(core))),
      ...rest,
      ...payloadFields,
    ]);
    publicFunctionCalldata.push(calldata);
    requests[i].contractAddress = contract ?? deployment.ledger;
    requests[i].msgSender = msgSender ?? deployment.ledger;
    requests[i].calldataHash = calldata.hash;
  }
  const tx = await Tx.create({ data, chonkProof, contractClassLogFields: [], publicFunctionCalldata });

  const issued = await Promise.all(calls.map(({ core }) => makeRequestEffects(core, deployment)));
  const effects = TxEffect.from({
    ...TxEffect.empty(),
    txHash: tx.txHash,
    revertCode: RevertCode.OK,
    publicLogs: issued.map(({ log }) => log),
    l2ToL1Msgs: issued.map(({ message }) => message),
    ...effectOverrides,
  });
  return { tx, effects };
}
