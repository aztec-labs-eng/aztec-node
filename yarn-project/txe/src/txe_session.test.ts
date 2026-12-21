import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { Point } from '@aztec-labs/foundation/curves/grumpkin';
import type { Logger } from '@aztec-labs/foundation/log';
import type { KeyStore } from '@aztec-labs/key-store';
import type { AztecAsyncKVStore } from '@aztec-labs/kv-store';
import type {
  AddressStore,
  CapsuleStore,
  ContractStore,
  FactStore,
  MessagingSecretSourcesStore,
  MessagingSecretStrategy,
  NoteStore,
  PrivateEventStore,
  PxeCaches,
  RecipientTaggingStore,
  SenderTaggingStore,
  StagedWriteCoordinator,
} from '@aztec-labs/pxe/server';
import { EphemeralArrayService, Option } from '@aztec-labs/pxe/simulator';
import { mock } from 'jest-mock-extended';

import type { ITxeExecutionOracle } from './oracle/interfaces.js';
import { TXE_ORACLE_REGISTRY } from './oracle/txe_oracle_registry.js';
import type { TXEStateMachine } from './state_machine/index.js';
import type { TXEOracleFunctionName } from './txe_session.js';
import { TXESession } from './txe_session.js';
import type { TXEAccountStore } from './utils/txe_account_store.js';
import type { TXEArtifactResolver } from './utils/txe_artifact_resolver.js';

describe('TXESession.processFunction', () => {
  let session: TXESession;

  const makeSession = (oracleHandler: Partial<ITxeExecutionOracle>) =>
    new TXESession({
      logger: mock<Logger>(),
      sessionStore: mock<AztecAsyncKVStore>(),
      stateMachine: mock<TXEStateMachine>(),
      oracleHandler: mock<ITxeExecutionOracle>(oracleHandler),
      contractStore: mock<ContractStore>(),
      noteStore: mock<NoteStore>(),
      keyStore: mock<KeyStore>(),
      addressStore: mock<AddressStore>(),
      accountStore: mock<TXEAccountStore>(),
      senderTaggingStore: mock<SenderTaggingStore>(),
      recipientTaggingStore: mock<RecipientTaggingStore>(),
      messagingSecretSourcesStore: mock<MessagingSecretSourcesStore>(),
      caches: mock<PxeCaches>(),
      capsuleStore: mock<CapsuleStore>(),
      factStore: mock<FactStore>(),
      privateEventStore: mock<PrivateEventStore>(),
      stagedWriteCoordinator: mock<StagedWriteCoordinator>(),
      operationContributors: [],
      currentChangeSetId: 'test-change-set',
      chainId: new Fr(1),
      version: new Fr(1),
      nextBlockTimestamp: 0n,
      topLevelEphemeralArrayService: new EphemeralArrayService(),
      artifactResolver: mock<TXEArtifactResolver>(),
      rootPath: '',
      packageName: '',
    });

  beforeAll(() => {
    session = makeSession({});
  });

  it('rejects calling a function that does not exist on RPCTranslator with the expected error message', () => {
    const invalidName = 'notARealFunction' as unknown as TXEOracleFunctionName;

    expect(() => session.processFunction(invalidName, [])).toThrow(`Unknown oracle 'notARealFunction'.`);
  });

  it('rejects calling internal translator helpers (handlerAs*) with the expected error message', () => {
    const illegalNames = [
      'handlerAsMisc',
      'handlerAsUtility',
      'handlerAsUtilityOrTxe',
      'handlerAsPrivate',
      'handlerAsAvm',
      'handlerAsTxe',
    ];

    for (const name of illegalNames) {
      // @ts-expect-error the name is not a TXE oracle
      expect(() => session.processFunction(name, [])).toThrow(`Unknown oracle '${name}'.`);
    }
  });

  it("rejects calling the translator's constructor with the expected error message", () => {
    const invalidName = 'constructor' as unknown as TXEOracleFunctionName;

    expect(() => session.processFunction(invalidName, [])).toThrow(`Unknown oracle 'constructor'.`);
  });

  it('serves the retired aztec_txe_setTaggingSecretStrategies name with the messaging secret strategies handler', async () => {
    const received: Option<MessagingSecretStrategy>[][] = [];
    const txeSession = makeSession({
      isTxe: true,
      setMessagingSecretStrategies: (...strategies: Option<MessagingSecretStrategy>[]) => {
        received.push(strategies);
      },
    });
    const unconstrainedStrategy = Option.some<MessagingSecretStrategy>({
      type: 'arbitrary-secret',
      secret: await Point.random(),
    });
    const constrainedStrategy = Option.none<MessagingSecretStrategy>();
    const [unconstrainedParam, constrainedParam] = TXE_ORACLE_REGISTRY.aztec_txe_setTaggingSecretStrategies.params;
    const inputs = [
      ...unconstrainedParam.type.serialization!.fn(unconstrainedStrategy),
      ...constrainedParam.type.serialization!.fn(constrainedStrategy),
    ].map(field => field.toString());

    await txeSession.processFunction('aztec_txe_setTaggingSecretStrategies', inputs);

    expect(received).toEqual([[unconstrainedStrategy, constrainedStrategy]]);
  });
});
