import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type RelayRequestContext, computeRelayRequestId } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { computeL2ToL1MessageHash } from '@aztec-labs/stdlib/hash';
import { Buffer } from 'buffer';

import {
  type TestTerms,
  buildExitRequest,
  buildResolverAnswerRequest,
  buildServerAnswerRequest,
  buildSweepRequest,
} from './requests.js';

const TARGET = EthAddress.fromNumber(0x5678);
const NOW = 1_800_000_000n;

describe('requests of the test app', () => {
  const context: RelayRequestContext = {
    deployment: {
      l1ChainId: 1,
      rollupVersion: 6,
      ledger: AztecAddress.fromBigIntUnsafe(3n),
      vault: EthAddress.fromNumber(0x1234),
    },
    app: AztecAddress.fromBigIntUnsafe(4n),
    salt: new Fr(5),
    anchorTimestamp: NOW,
  };
  const terms: TestTerms = {
    maxAztecPerGas: 10n,
    maxPriorityAztecPerGas: 1n,
    relayTip: 200n,
    deadline: NOW + 3600n,
  };
  const question = { answers: TARGET, question: new Fr(7), scenario: 'fail-2' } as const;

  // The tests of the app on L2 have the same hashes.
  it('builds the sweep that the app requests', () => {
    const request = buildSweepRequest(context, { sweep: TARGET, runId: new Fr(7), minimum: 1000n }, terms);
    expect(request.core.payloadHash.toBigInt()).toBe(0x19ca026a62c4fcbfa7118153a23af5ab5f72ffe8f2e57668e4c4590eede5ffn);
    expect(request.id).toEqual(computeRelayRequestId(request.core, context.deployment));
  });

  it('builds the request to a server that the app makes', () => {
    const request = buildServerAnswerRequest(context, { ...question, serverHost: 'relay.test' }, terms);
    expect(request.core.payloadHash.toBigInt()).toBe(0x8586bde346113f443a76a6193aa153a13bea75b7efa6b1750ee0f9b8804dn);
  });

  it('builds the request to a resolver that the app makes', () => {
    const resolver = EthAddress.fromNumber(0x9abc);
    const request = buildResolverAnswerRequest(context, { ...question, resolver }, terms);
    expect(request.core.payloadHash.toBigInt()).toBe(0xb80027fc40644c55cd5e3c0cad2bee04cea00dd63272c70a272ff9691502f9n);
  });

  it('builds the exit that the app requests, with the message of the bridge', () => {
    const bridge = AztecAddress.fromBigIntUnsafe(9n);
    const withTip = { ...terms, latencyTip: 40n, latencyDeadline: terms.deadline };
    const { payload, terms: actual } = buildExitRequest(context, { portal: TARGET, bridge, amount: 1000n }, withTip);
    const message = computeL2ToL1MessageHash({
      l2Sender: bridge,
      l1Recipient: TARGET,
      // The one that the tests of the bridge and of the portal have for this exit
      content: new Fr(0x001a9bcaec971b7254244e5a18102bce56b7842b5cfc0193db93bd3da6c01e96n),
      rollupVersion: new Fr(6),
      chainId: new Fr(1),
    });
    expect(payload?.messages).toEqual([{ hash: message }]);
    expect(payload?.fixedArgs).toEqual(Buffer.concat([new Fr(5), new Fr(1000), new Fr(96)].map(f => f.toBuffer())));
    expect(actual).toMatchObject({ latencyTip: 40n, latencyDeadline: terms.deadline });
  });

  it('does not build what the app or the bridge reject', () => {
    const buildSweep = (minimum: bigint) =>
      buildSweepRequest(context, { sweep: TARGET, runId: new Fr(7), minimum }, terms);
    const buildExit = (amount: bigint) =>
      buildExitRequest(context, { portal: TARGET, bridge: AztecAddress.fromBigIntUnsafe(9n), amount }, terms);
    buildSweep(0n);
    buildExit(2n ** 128n - 1n);
    expect(() => buildSweep(2n ** 128n)).toThrow('out of range');
    expect(() => buildSweep(-1n)).toThrow('out of range');
    expect(() => buildExit(2n ** 128n)).toThrow('out of range');
    expect(() => buildExit(0n)).toThrow('out of range');
  });
});
