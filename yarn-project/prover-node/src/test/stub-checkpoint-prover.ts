import { ARCHIVE_HEIGHT } from '@aztec-labs/constants';
import { makeTuple } from '@aztec-labs/foundation/array';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { DateProvider } from '@aztec-labs/foundation/timer';
import type { CheckpointSubTreeProofs } from '@aztec-labs/prover-client/orchestrator';
import { CommitteeAttestationsAndSigners } from '@aztec-labs/stdlib/block';
import type { ITxProvider } from '@aztec-labs/stdlib/interfaces/server';
import { BlockHeader } from '@aztec-labs/stdlib/tx';
import { mock } from 'jest-mock-extended';

import { CheckpointProver, type CheckpointProverArgs, type CheckpointProverDeps } from '../job/checkpoint-prover.js';

/** Lifecycle a test fixes for a {@link StubCheckpointProver}. */
export type StubCheckpointProverOptions = {
  isFailed?: boolean;
  isCancelled?: boolean;
  /** What `whenSubTreeProofsReady` returns. Never settles by default. */
  subTreeProofs?: Promise<CheckpointSubTreeProofs>;
  /** What `whenConfirmed` returns. Defaults to the real confirmation promise, settled by `confirmedOnL1` and `markConfirmed`. */
  confirmed?: ReturnType<CheckpointProver['whenConfirmed']>;
};

/**
 * A checkpoint prover whose lifecycle is fixed by the test. Its tx gathering never settles, so it never executes nor
 * proves the checkpoint.
 */
export class StubCheckpointProver extends CheckpointProver {
  private stubCancelled: boolean;

  constructor(
    args: Pick<CheckpointProverArgs, 'checkpoint' | 'epochNumber'> & Partial<CheckpointProverArgs>,
    private readonly opts: StubCheckpointProverOptions = {},
  ) {
    const txProvider = mock<ITxProvider>();
    txProvider.getTxsForBlock.mockReturnValue(new Promise(() => {}));
    super(
      {
        verbatimAttestations: CommitteeAttestationsAndSigners.packAttestations([]),
        previousBlockHeader: BlockHeader.empty(),
        l1ToL2Messages: [],
        previousInboxRollingHash: Fr.ZERO,
        previousArchiveSiblingPath: makeTuple(ARCHIVE_HEIGHT, () => Fr.ZERO),
        ...args,
      },
      {
        proverFactory: mock<CheckpointProverDeps['proverFactory']>(),
        chonkCache: mock<CheckpointProverDeps['chonkCache']>(),
        publicProcessorFactory: mock<CheckpointProverDeps['publicProcessorFactory']>(),
        dbProvider: mock<CheckpointProverDeps['dbProvider']>(),
        txProvider,
        dateProvider: new DateProvider(),
        proverId: EthAddress.ZERO,
        metrics: mock<CheckpointProverDeps['metrics']>(),
        txGatheringTimeoutMs: 0,
        deadline: undefined,
        log: createLogger('prover-node:test:stub-checkpoint-prover'),
      },
    );
    this.stubCancelled = opts.isCancelled ?? false;
    // Like the real confirmation promise, a rejection nobody awaits must not surface as unhandled.
    opts.confirmed?.catch(() => {});
  }

  public override isCancelled(): boolean {
    return this.stubCancelled;
  }

  public override isFailed(): boolean {
    return this.opts.isFailed ?? false;
  }

  public override cancel(): void {
    this.stubCancelled = true;
  }

  public override whenSubTreeProofsReady(): Promise<CheckpointSubTreeProofs> {
    return this.opts.subTreeProofs ?? new Promise(() => {});
  }

  public override whenConfirmed(): ReturnType<CheckpointProver['whenConfirmed']> {
    return this.opts.confirmed ?? super.whenConfirmed();
  }

  public override whenDone(): Promise<void> {
    return Promise.resolve();
  }
}
