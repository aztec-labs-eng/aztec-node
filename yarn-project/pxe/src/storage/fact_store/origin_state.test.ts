import { BlockNumber, CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { L2TipId, L2Tips } from '@aztec-labs/stdlib/block';

import { OriginBlockState, classifyOriginBlockState, toFactWithOriginState } from './origin_state.js';

const tipId = (blockNumber: number): L2TipId => ({
  block: { number: BlockNumber(blockNumber), hash: '' },
  checkpoint: { number: CheckpointNumber(0), hash: '' },
});
const tips: L2Tips = {
  proposed: { number: BlockNumber(12), hash: '' },
  checkpointed: tipId(12),
  proven: tipId(10),
  finalized: tipId(5),
};

describe('classifyOriginBlockState', () => {
  it('classifies a block at or below the finalized tip as Finalized', () => {
    expect(classifyOriginBlockState(5, tips)).toBe(OriginBlockState.Finalized);
    expect(classifyOriginBlockState(3, tips)).toBe(OriginBlockState.Finalized);
  });

  it('classifies a block above finalized but at or below proven as Proven', () => {
    expect(classifyOriginBlockState(6, tips)).toBe(OriginBlockState.Proven);
    expect(classifyOriginBlockState(10, tips)).toBe(OriginBlockState.Proven);
  });

  it('classifies a block above the proven tip as Pending', () => {
    expect(classifyOriginBlockState(11, tips)).toBe(OriginBlockState.Pending);
    expect(classifyOriginBlockState(12, tips)).toBe(OriginBlockState.Pending);
  });
});

describe('toFactWithOriginState', () => {
  const factTypeId = new Fr(7);
  const payload = [new Fr(1), new Fr(2)];

  it('annotates a retractable fact with its origin block state', () => {
    const blockHash = new Fr(99);
    const annotated = toFactWithOriginState({ factTypeId, payload, originBlock: { blockNumber: 3, blockHash } }, tips);
    expect(annotated).toEqual({
      factTypeId,
      payload,
      originBlock: { blockNumber: 3, blockHash, blockState: OriginBlockState.Finalized },
    });
  });

  it('leaves a non-retractable fact without an origin block', () => {
    const annotated = toFactWithOriginState({ factTypeId, payload, originBlock: undefined }, tips);
    expect(annotated).toEqual({ factTypeId, payload, originBlock: undefined });
  });
});
