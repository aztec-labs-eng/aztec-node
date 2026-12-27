import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { flipSignature } from '@aztec-labs/foundation/crypto/secp256k1-signer';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { sleep } from '@aztec-labs/foundation/sleep';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash } from '@aztec-labs/stdlib/block';
import { PrivateLog } from '@aztec-labs/stdlib/logs';
import { type IndexedTxEffect, TxHash } from '@aztec-labs/stdlib/tx';
import { Buffer } from 'buffer';

import { EnclaveRejected, PermanentError, PortalError } from './errors.js';
import { FakeEnclave, FixtureChain, getFixtureDomain, getFixtureWithdrawal, readOxideFixtures } from './test/index.js';
import {
  TEEMetadata,
  type WithdrawalFinalizationOutput,
  type WithdrawalInTx,
  withdrawalFinalizationOutputSchema,
} from './types.js';
import { buildWithdrawalFinalizationInput, verifyWithdrawalFinalization, verifyWithdrawalInTx } from './withdrawal.js';

describe('withdrawal', () => {
  const fixtures = readOxideFixtures();
  const [, fixture] = fixtures.withdrawals;
  const domain = getFixtureDomain(fixtures);
  const archiveRoot = Fr.fromHexString(fixture.archive.root);
  const withdrawal: WithdrawalInTx = getFixtureWithdrawal(fixture);
  let effect: IndexedTxEffect;

  beforeEach(async () => {
    effect = (await new FixtureChain(fixture).getTxEffect(withdrawal.txHash))!;
  });

  describe('of a transaction', () => {
    it.each([
      ['amount', { amount: withdrawal.finalizationData.amount + 1n }],
      ['tip', { proverTip: withdrawal.finalizationData.proverTip - 1n }],
      ['executor', { executor: EthAddress.fromNumber(1) }],
      ['randomness', { randomness: new Fr(1) }],
      ['payload', { userPayload: Buffer.from('another') }],
    ])('is not one with another %s', async (_name, change) => {
      const finalizationData = { ...withdrawal.finalizationData, ...change };
      await expect(verifyWithdrawalInTx(domain, { ...withdrawal, finalizationData }, effect)).rejects.toThrow(
        PermanentError,
      );
    });

    it.each([
      ['portal', { l1Portal: EthAddress.fromNumber(1) }],
      ['token', { l2Token: AztecAddress.fromNumberUnsafe(1) }],
      ['chain', { l1ChainId: 1n }],
      ['rollup', { rollupVersion: 1n }],
    ])('is not one for another %s', async (_name, change) => {
      await expect(verifyWithdrawalInTx({ ...domain, ...change }, withdrawal, effect)).rejects.toThrow(PermanentError);
    });

    it.each([
      ['no executor', { executor: EthAddress.ZERO }, 'no executor'],
      ['a tip above its amount', { amount: 1n, proverTip: 2n }, 'above its amount'],
    ])('cannot have %s', async (_name, change, message) => {
      const finalizationData = { ...withdrawal.finalizationData, ...change };
      await expect(verifyWithdrawalInTx(domain, { ...withdrawal, finalizationData }, effect)).rejects.toThrow(message);
    });

    it('needs both the authorization and the message', async () => {
      const { data } = effect;
      const { privateLogs, l2ToL1Msgs } = data;
      data.l2ToL1Msgs = l2ToL1Msgs.slice(1);
      await expect(verifyWithdrawalInTx(domain, withdrawal, effect)).rejects.toThrow('did not send');
      data.l2ToL1Msgs = l2ToL1Msgs;
      data.privateLogs = [];
      await expect(verifyWithdrawalInTx(domain, withdrawal, effect)).rejects.toThrow('did not authorize');
      data.privateLogs = privateLogs;
      await expect(verifyWithdrawalInTx(domain, withdrawal, effect)).resolves.toBeDefined();
    });

    it('needs the metadata of exactly one operation', async () => {
      const { data } = effect;
      // The fixtures have it in the third log.
      const [notes, nullifiers, metadata, hashes] = data.privateLogs;
      data.privateLogs = [notes, nullifiers, hashes];
      await expect(verifyWithdrawalInTx(domain, withdrawal, effect)).rejects.toThrow('found 0');
      data.privateLogs = [metadata, metadata, hashes];
      await expect(verifyWithdrawalInTx(domain, withdrawal, effect)).rejects.toThrow('found 2');
      data.privateLogs = [new PrivateLog(metadata.fields, 6), hashes];
      await expect(verifyWithdrawalInTx(domain, withdrawal, effect)).rejects.toThrow('only 5 fields');
    });

    it('does not take the effects of another one', async () => {
      const other = { ...withdrawal, txHash: TxHash.random() };
      await expect(verifyWithdrawalInTx(domain, other, effect)).rejects.toThrow('instead of');
    });
  });

  it('needs an archive that has its blocks', async () => {
    const verified = await verifyWithdrawalInTx(domain, withdrawal, effect);
    const build = buildWithdrawalFinalizationInput(new FixtureChain(fixture), verified, new Fr(1));
    await expect(build).rejects.toThrow('is not in archive');
    await expect(build).rejects.toThrow(PortalError);
  });

  it('needs a later archive if this one has neither of its blocks, whichever is looked up first', async () => {
    const verified = await verifyWithdrawalInTx(domain, withdrawal, effect);
    const { anchorBlockHash } = verified.metadata;
    const chain = new FixtureChain(fixture);
    chain.getBlockHashMembershipWitness = async (_, blockHash) => {
      if (!blockHash.equals(anchorBlockHash)) {
        await sleep(50);
      }
      return undefined;
    };
    await expect(buildWithdrawalFinalizationInput(chain, verified, new Fr(1))).rejects.toThrow(PortalError);
  });

  it('needs to be built on a block of the chain', async () => {
    const verified = await verifyWithdrawalInTx(domain, withdrawal, effect);
    const { pubKeyXHi, pubKeyXLo, pubKeyYHi, pubKeyYLo, registrationLeafIndex } = verified.metadata;
    const other = BlockHash.random();
    const metadata = new TEEMetadata(pubKeyXHi, pubKeyXLo, pubKeyYHi, pubKeyYLo, other, registrationLeafIndex);
    const build = buildWithdrawalFinalizationInput(new FixtureChain(fixture), { ...verified, metadata }, archiveRoot);
    await expect(build).rejects.toThrow(PermanentError);
  });

  it('needs an enclave that was registered', async () => {
    const chain = new FixtureChain(fixture);
    const verified = await verifyWithdrawalInTx(domain, withdrawal, effect);
    const other = { ...verified, domain: { ...domain, teeRegistry: EthAddress.fromNumber(1) } };
    await expect(buildWithdrawalFinalizationInput(chain, other, archiveRoot)).rejects.toThrow(PermanentError);
  });

  describe('that an enclave signed', () => {
    const enclave = EthAddress.fromString(fixtures.enclave.address);
    const signed = withdrawalFinalizationOutputSchema.parse(JSON.parse(fixture.expected.response).result);
    const messageHash = Fr.fromHexString(fixture.messageHash);

    const verify = (output: WithdrawalFinalizationOutput, root = archiveRoot, signer = enclave) =>
      verifyWithdrawalFinalization({ domain, txHash: withdrawal.txHash, messageHash }, root, signer, output);

    it('is valid as it is', () => {
      expect(() => verify(signed)).not.toThrow();
    });

    it('is rejected if it is for something else', () => {
      expect(() => verify({ ...signed, withdrawalId: Buffer32.random() })).toThrow(EnclaveRejected);
      expect(() => verify({ ...signed, finalDigest: Buffer32.random() })).toThrow(EnclaveRejected);
      expect(() => verify(signed, new Fr(1))).toThrow(EnclaveRejected);
    });

    it('is rejected if another enclave signed it', async () => {
      const other = await FakeEnclave.create();
      expect(() => verify(signed, archiveRoot, other.address)).toThrow('not of the enclave');
    });

    it('is rejected with a signature that the portal does not take', () => {
      expect(() => verify({ ...signed, signature: flipSignature(signed.signature) })).toThrow('not of the enclave');
    });
  });
});
