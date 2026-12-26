import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { type Hex, concat, numberToHex, padHex, toFunctionSelector, zeroHash } from 'viem';

import { PortalError } from './errors.js';
import { type L1Call, isWithdrawalSpent, readPortalState, verifyEnclaveKeys } from './portal.js';
import { FakeEnclave } from './test/index.js';

describe('portal', () => {
  const portal = EthAddress.fromNumber(0x1000);
  const teeRegistry = EthAddress.fromNumber(0x2000);
  const word = (value: number) => numberToHex(value, { size: 32 });
  let values: Record<string, Hex>;
  let call: L1Call;

  beforeEach(() => {
    values = {
      'ROLLUP()': word(1),
      'ROLLUP_VERSION()': word(2),
      'OUTBOX()': word(3),
      'L2_TOKEN()': word(4),
      'TEE_REGISTRY()': padHex(teeRegistry.toString()),
      '$frozen()': word(0),
    };
    call = (_to, data) => {
      const signature = Object.keys(values).find(name => toFunctionSelector(name) === data.slice(0, 10));
      return Promise.resolve(signature === undefined ? undefined : values[signature]);
    };
  });

  const state = {
    rollup: EthAddress.fromNumber(1),
    rollupVersion: 2n,
    outbox: EthAddress.fromNumber(3),
    l2Token: AztecAddress.fromNumberUnsafe(4),
    teeRegistry,
  };

  it('has the state of a live one', async () => {
    expect(await readPortalState(call, portal)).toEqual(state);
  });

  it('has the state of a frozen one', async () => {
    Object.assign(values, {
      '$frozen()': word(1),
      '$freezeArchive()': word(5),
      '$freezeCheckpointNumber()': word(6),
      '$freezeEpochNumber()': word(7),
      '$freezeCheckpointCount()': word(8),
    });
    const freeze = { archiveRoot: new Fr(5), checkpointNumber: 6n, epochNumber: 7n, checkpointCount: 8n };
    expect(await readPortalState(call, portal)).toEqual({ ...state, freeze });
  });

  it('knows what it has paid', async () => {
    values['$isWithdrawalSpent(bytes32)'] = word(1);
    expect(await isWithdrawalSpent(call, portal, Buffer32.random())).toBe(true);
    values['$isWithdrawalSpent(bytes32)'] = word(0);
    expect(await isWithdrawalSpent(call, portal, Buffer32.random())).toBe(false);
  });

  it.each<[string, Record<string, Hex>]>([
    ['returns nothing', { 'ROLLUP()': '0x' }],
    ['returns less than a word', { 'ROLLUP()': '0x01' }],
    ['returns a boolean that is not one', { '$frozen()': word(2) }],
    ['has a token out of the field', { 'L2_TOKEN()': numberToHex(2n ** 256n - 1n) }],
    ['is frozen at no archive', { '$frozen()': word(1) }],
  ])('is invalid if it %s', async (_name, change) => {
    Object.assign(values, change);
    await expect(readPortalState(call, portal)).rejects.toThrow(PortalError);
  });

  it('is invalid if it reverts', async () => {
    delete values['OUTBOX()'];
    await expect(readPortalState(call, portal)).rejects.toThrow(PortalError);
  });

  describe('registry', () => {
    let enclave: FakeEnclave;

    const register = ({ publicKeyX, publicKeyY, encPubKeyX, encPubKeyY }: FakeEnclave['keys']) => {
      values['$teeKeys(address)'] = concat([publicKeyX, publicKeyY, encPubKeyX, encPubKeyY].map(key => key.toString()));
      values['$registrationMessages(address)'] = concat([word(9), word(0)]);
    };

    beforeEach(async () => {
      enclave = await FakeEnclave.create();
      register(enclave.keys);
    });

    it('has the keys of an enclave', async () => {
      const { address, keys } = enclave;
      expect(await verifyEnclaveKeys(call, { teeRegistry }, keys)).toEqual({ address, keys });
    });

    it.each(['publicKeyX', 'publicKeyY', 'encPubKeyX', 'encPubKeyY'] as const)(
      'does not have one with another %s',
      async name => {
        const keys = { ...enclave.keys, [name]: Buffer32.random() };
        await expect(verifyEnclaveKeys(call, { teeRegistry }, keys)).rejects.toThrow(PortalError);
      },
    );

    it('does not have one that was not announced to L2', async () => {
      values['$registrationMessages(address)'] = concat([zeroHash, zeroHash]);
      await expect(verifyEnclaveKeys(call, { teeRegistry }, enclave.keys)).rejects.toThrow(PortalError);
    });
  });
});
