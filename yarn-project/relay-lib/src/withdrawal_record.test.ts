import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { TxHash } from '@aztec-labs/stdlib/tx';

import { buildProofRequest } from './builders.js';
import type { RelayErrorReason } from './errors.js';
import { createRelayRequestRecord, serializeRelayRequestRecord } from './record.js';
import {
  createRelayWithdrawalRecord,
  parseRelayWithdrawalRecord,
  serializeRelayWithdrawalRecord,
} from './withdrawal_record.js';

const expectReason = (fn: () => unknown, reason: RelayErrorReason, message = /./) =>
  expect(fn).toThrow(
    expect.objectContaining({ name: 'RelayCodecError', reason, message: expect.stringMatching(message) }),
  );

describe('withdrawal records', () => {
  const deployment = {
    l1ChainId: 1,
    rollupVersion: 6,
    ledger: AztecAddress.fromNumberUnsafe(2),
    vault: EthAddress.fromNumber(3),
  };
  const app = AztecAddress.fromNumberUnsafe(4);
  // More than what a number of JSON can hold.
  const withdrawal = { app, salt: new Fr(5), amount: 2n ** 100n + 1n, recipient: EthAddress.fromNumber(6) };
  const txHash = TxHash.fromField(new Fr(7));
  const record = createRelayWithdrawalRecord(deployment, withdrawal, txHash);
  const text = serializeRelayWithdrawalRecord(record);

  type SavedRecord = Record<string, unknown> & { version: number; withdrawal: Record<string, unknown> };

  const change = (changes: (json: SavedRecord) => void) => {
    const json: SavedRecord = JSON.parse(text);
    changes(json);
    return JSON.stringify(json);
  };

  it('survive being saved as text, with any amount', () => {
    expect(parseRelayWithdrawalRecord(text)).toEqual(record);
    expect(typeof JSON.parse(text).withdrawal.amount).toEqual('string');
  });

  it('reject what the ledger would not accept', () => {
    const make = (changes: object) => () =>
      createRelayWithdrawalRecord(deployment, { ...withdrawal, ...changes }, txHash);
    expectReason(make({ amount: 0n }), 'value_out_of_range');
    expectReason(make({ amount: 2n ** 128n }), 'value_out_of_range');
    expectReason(make({ recipient: EthAddress.ZERO }), 'invalid_recipient');
    expectReason(make({ recipient: deployment.vault }), 'invalid_recipient');
    const saved = change(json => (json.withdrawal.recipient = deployment.vault.toString()));
    expectReason(() => parseRelayWithdrawalRecord(saved), 'invalid_recipient');
  });

  it('reject text that is damaged or that is not of a withdrawal', () => {
    expectReason(() => parseRelayWithdrawalRecord(text.slice(0, -1)), 'invalid_record');
    for (const key of ['app', 'salt', 'amount', 'recipient']) {
      expectReason(() => parseRelayWithdrawalRecord(change(json => delete json.withdrawal[key])), 'invalid_record');
    }
    for (const key of ['deployment', 'txHash', 'version']) {
      expectReason(() => parseRelayWithdrawalRecord(change(json => delete json[key])), 'invalid_record');
    }
    for (const amount of [100, '1.5', '0x10', '-1', '']) {
      expectReason(
        () => parseRelayWithdrawalRecord(change(json => (json.withdrawal.amount = amount))),
        'invalid_record',
      );
    }
    const hash = txHash.toString();
    for (const wrongHash of [`${hash}00`, hash.slice(0, -2), hash.slice(2)]) {
      expectReason(() => parseRelayWithdrawalRecord(change(json => (json.txHash = wrongHash))), 'invalid_record');
    }
    const context = { deployment, app, salt: new Fr(1), anchorTimestamp: 1000n };
    const request = buildProofRequest(context, { latencyTip: 1n, latencyDeadline: 2000n });
    const requestText = serializeRelayRequestRecord(createRelayRequestRecord(deployment, request, txHash));
    expectReason(() => parseRelayWithdrawalRecord(requestText), 'invalid_record');
  });

  it('say so if they are from a later release', () => {
    expectReason(
      () => parseRelayWithdrawalRecord(change(json => json.version++)),
      'invalid_record',
      /version 2.*use a later/,
    );
  });
});
