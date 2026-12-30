import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { ProofRecordingStatuses } from '@aztec-labs/stdlib/interfaces/server';
import { Attributes, Metrics } from '@aztec-labs/telemetry-client';
import { InMemoryMetrics } from '@aztec-labs/telemetry-client/test';

import { RelayerConfigError } from './errors.js';
import { createPublishedProofCounter, createRelayerTelemetry } from './metrics.js';
import { computeRelayerId, resolveRelayerId } from './relayer-identity.js';

describe('relayer identity', () => {
  const node = { l1ChainId: 1, rollupAddress: EthAddress.random() };
  const relayer = {
    vault: EthAddress.random(),
    payee: EthAddress.random(),
    proverIds: [EthAddress.random(), EthAddress.random()],
  };

  it('is the same for the nodes of an operator, whatever the order of its provers', () => {
    const id = computeRelayerId(node, relayer);
    expect(computeRelayerId({ ...node }, { ...relayer, proverIds: relayer.proverIds.toReversed() })).toEqual(id);
    expect(resolveRelayerId(id)).toEqual(id);
  });

  it('is another one for another network, vault, payee or prover', () => {
    const ids = [
      computeRelayerId(node, relayer),
      computeRelayerId({ ...node, l1ChainId: 2 }, relayer),
      computeRelayerId({ ...node, rollupAddress: EthAddress.random() }, relayer),
      computeRelayerId(node, { ...relayer, vault: EthAddress.random() }),
      computeRelayerId(node, { ...relayer, payee: EthAddress.random() }),
      computeRelayerId(node, { ...relayer, proverIds: relayer.proverIds.slice(1) }),
    ];
    expect(new Set(ids).size).toEqual(ids.length);
  });

  it.each(['', ' ', 'my relayer', '-a', 'a"b', 'a\nb', 'a'.repeat(65)])('cannot be %j', id => {
    expect(() => resolveRelayerId(id)).toThrow(RelayerConfigError);
  });
});

describe('published proof metrics', () => {
  it('initializes zero series on the Relayer meter with the relayer id and counts each status', async () => {
    const telemetry = new InMemoryMetrics();
    try {
      const { id, telemetry: relayerTelemetry } = createRelayerTelemetry(
        telemetry,
        {
          id: 'my-relayer',
          payee: EthAddress.random(),
          settlement: { maxGasPrice: 10n ** 11n, maxAgeS: 0, minAmountWei: 0n, proverIds: [] },
        },
        { address: EthAddress.random() },
        { l1ChainId: 1, rollupAddress: EthAddress.random() },
      );
      const counter = createPublishedProofCounter(relayerTelemetry);
      const collectCounts = async () =>
        Object.fromEntries(
          (await telemetry.collect())[Metrics.RELAYER_PROOF_RECORDING_COUNT.name].map(({ value, attributes }) => {
            expect(attributes[Attributes.RELAYER_ID]).toEqual(id);
            return [attributes[Attributes.STATUS], value];
          }),
        );

      expect(await collectCounts()).toEqual(Object.fromEntries(ProofRecordingStatuses.map(status => [status, 0])));

      counter.countPublished('forwarded');
      counter.countPublished('bypassed');
      counter.countPublished('forwarded');
      expect(await collectCounts()).toEqual({ forwarded: 2, failed: 0, bypassed: 1 });
    } finally {
      await telemetry.stop();
    }
  });
});
