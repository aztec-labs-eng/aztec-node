import type { ViemClient } from '@aztec-labs/ethereum/types';
import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { makeEthSignDigest, recoverAddress } from '@aztec-labs/foundation/crypto/secp256k1-signer';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { Signature } from '@aztec-labs/foundation/eth-signature';
import { LocalSigner } from '@aztec-labs/node-keystore';

import { mock } from 'jest-mock-extended';
import { hashMessage, recoverMessageAddress } from 'viem';

import { SELF_PROVIDER_ID, addRouterRegistrations, getRegistrationMessage, signRegistrations } from './coinbase_router.js';

describe('coinbase router registration', () => {
  const router = EthAddress.random();
  const message = Buffer32.random();
  let signers: LocalSigner[];
  let coinbases: Map<string, EthAddress>;

  beforeEach(() => {
    signers = [new LocalSigner(Buffer32.random()), new LocalSigner(Buffer32.random())];
    coinbases = new Map(signers.map(s => [s.address.toString().toLowerCase(), EthAddress.random()]));
  });

  /** A router that knows provider 7, returns `message` for any provider and a fixed coinbase per attester. */
  function mockRouter() {
    const client = mock<ViemClient>();
    client.readContract.mockImplementation((({ functionName, args }: { functionName: string; args: unknown[] }) => {
      switch (functionName) {
        case 'adminOf':
          return Promise.resolve((args[0] === 7n ? EthAddress.random() : EthAddress.ZERO).toString());
        case 'coinbaseOf':
          return Promise.resolve(coinbases.get(String(args[0]).toLowerCase())!.toString());
        default:
          return Promise.resolve(message.toString());
      }
    }) as any);
    return client;
  }

  const signer = (signature: `0x${string}`) =>
    recoverAddress(makeEthSignDigest(message), Signature.fromString(signature));

  it('signs a personal message that recovers to each attester, in the order given', async () => {
    const attesters = [signers[1].address.toString(), signers[0].address.toString()];

    const signatures = await signRegistrations(attesters, signers, message);

    expect(signatures.map(signer)).toEqual([signers[1].address, signers[0].address]);
  });

  it('produces what a standard personal_sign over the 32 message bytes produces', async () => {
    const [signature] = await signRegistrations([signers[0].address.toString()], signers, message);

    const recovered = await recoverMessageAddress({ message: { raw: message.toString() }, signature });

    expect(EthAddress.fromString(recovered)).toEqual(signers[0].address);
    expect(hashMessage({ raw: message.toString() })).toEqual(makeEthSignDigest(message).toString());
  });

  it('refuses an attester it holds no key for', async () => {
    await expect(signRegistrations([EthAddress.random().toString()], signers, message)).rejects.toThrow(/No key found/);
  });

  it('reads the message from the router for a solo sequencer without needing a provider', async () => {
    await expect(getRegistrationMessage(mockRouter(), { router, providerId: SELF_PROVIDER_ID })).resolves.toEqual(
      message,
    );
  });

  it('fails early for a provider the router does not know', async () => {
    await expect(getRegistrationMessage(mockRouter(), { router, providerId: 8 })).rejects.toThrow(
      /Provider 8 is not registered/,
    );
  });

  it("adds each attester's signed registration and router coinbase to its staker output entry", async () => {
    const outputs: { attester: string; coinbaseRouter?: any }[] = signers.map(s => ({ attester: s.address.toString() }));

    await addRouterRegistrations(outputs, signers, mockRouter(), { router, providerId: 7 });

    for (const [i, output] of outputs.entries()) {
      expect(signer(output.coinbaseRouter.signature)).toEqual(signers[i].address);
      expect(output.coinbaseRouter).toMatchObject({
        router: router.toString(),
        providerId: 7,
        coinbase: coinbases.get(signers[i].address.toString().toLowerCase())!.toString(),
      });
    }
  });
});
