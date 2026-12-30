import { InboxAbi, OutboxAbi, RollupAbi } from '@aztec-foundation/l1-artifacts';

import { GUARDED_PROOF_ABI } from '@aztec-labs/ethereum/contracts';
import { type Anvil, startAnvil } from '@aztec-labs/ethereum/test';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { readTestData } from '@aztec-labs/foundation/testing/files';
import {
  IAztecInboxAbi,
  IAztecOutboxAbi,
  IAztecRollupAbi,
  IRelayExecutorAbi,
  IRelayExecutorMetadataAbi,
  IRelayResolverAbi,
  IRelayVaultAbi,
  OxideWithdrawalAdapterAbi,
  RelayProofForwarderAbi,
  RelayRequestHarnessAbi,
  RelayRequestHarnessBytecode,
} from '@aztec-labs/l1-contracts.js';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import {
  type Abi,
  type AbiEvent,
  type AbiFunction,
  type AbiParameter,
  type Hex,
  createPublicClient,
  http,
  toEventSelector,
  toEventSignature,
  toFunctionSelector,
  toFunctionSignature,
} from 'viem';
import { formatAbiItem } from 'viem/utils';

import {
  OXIDE_ADAPTER_ABI,
  RELAY_EXECUTOR_ABI,
  RELAY_EXECUTOR_METADATA_ABI,
  RELAY_PROOF_FORWARDER_ABI,
  RELAY_RESOLVER_ABI,
  RELAY_VAULT_ABI,
} from './abi.js';
import { type RelayDeployment, computeRelayDomain, computeRelayRequestId } from './commitments.js';
import { type RelayCore, type RelayTerms, packRelayTerms, relayCoreToAbi } from './core.js';

type SelectorEntry = { contract: string; signature: string; selector: Hex };

const signatureOf = (item: AbiFunction | AbiEvent) =>
  item.type === 'function' ? toFunctionSignature(item) : toEventSignature(item);

const selectorOf = (item: AbiFunction | AbiEvent) =>
  item.type === 'function' ? toFunctionSelector(item) : toEventSelector(item);

/** Drops the names of Solidity types and the underscore that our Solidity style puts before the names of arguments. */
const normalizeParameter = (parameter: AbiParameter & { indexed?: boolean }): unknown => ({
  name: parameter.name?.replace(/^_/, '') ?? '',
  type: parameter.type,
  indexed: parameter.indexed ?? false,
  components: 'components' in parameter ? parameter.components.map(normalizeParameter) : [],
});

const functionsAndEvents = (abi: Abi) => abi.filter(item => item.type === 'function' || item.type === 'event');

const collectParameterNames = (parameters: readonly AbiParameter[]): string[] =>
  parameters.flatMap(parameter => [
    ...(parameter.name ? [parameter.name] : []),
    ...('components' in parameter ? collectParameterNames(parameter.components) : []),
  ]);

const abiParameterNames = (abi: Abi): string[] =>
  abi.flatMap(item => [
    ...('inputs' in item ? collectParameterNames(item.inputs) : []),
    ...('outputs' in item ? collectParameterNames(item.outputs) : []),
  ]);

const normalizeAbi = (abi: Abi) =>
  Object.fromEntries(
    functionsAndEvents(abi).map(item => [
      signatureOf(item),
      {
        type: item.type,
        inputs: item.inputs.map(normalizeParameter),
        ...(item.type === 'function' && {
          outputs: item.outputs.map(normalizeParameter),
          stateMutability: item.stateMutability,
        }),
      },
    ]),
  );

/** What a caller of each function depends on, by signature. */
const describeFunctions = (abi: Abi) =>
  Object.fromEntries(
    abi
      .filter(item => item.type === 'function')
      .map(item => [
        toFunctionSignature(item),
        { outputs: toFunctionSignature({ ...item, inputs: item.outputs }), stateMutability: item.stateMutability },
      ]),
  );

describe('L1 contracts', () => {
  it.each<[string, Abi, Abi]>([
    ['executor', IRelayExecutorAbi, RELAY_EXECUTOR_ABI],
    ['executorMetadata', IRelayExecutorMetadataAbi, RELAY_EXECUTOR_METADATA_ABI],
    ['vault', IRelayVaultAbi, RELAY_VAULT_ABI],
    ['resolver', IRelayResolverAbi, RELAY_RESOLVER_ABI],
  ])('have the ABI and selectors that the codec uses for the %s', (contract, actual, expected) => {
    expect(normalizeAbi(actual)).toEqual(normalizeAbi(expected));

    const selectors: { entries: SelectorEntry[] } = JSON.parse(
      readTestData('yarn-project/relay-lib/fixtures/v1/abi_selectors.json').toString(),
    );
    const actualSelectors = functionsAndEvents(actual).map(item => [signatureOf(item), selectorOf(item)]);
    const expectedSelectors = selectors.entries
      .filter(entry => entry.contract === contract)
      .map(entry => [entry.signature, entry.selector]);
    expect(Object.fromEntries(actualSelectors)).toEqual(Object.fromEntries(expectedSelectors));
  });

  it('have the ABI that the codec uses for the adapter for Oxide', () => {
    expect(normalizeAbi(OxideWithdrawalAdapterAbi)).toEqual(normalizeAbi(OXIDE_ADAPTER_ABI));
  });

  it('have the ABI that the codec uses for the proof forwarder, and submit proofs as the rollup does', () => {
    const submit = RollupAbi.filter(item => item.type === 'function' && item.name === 'submitEpochRootProof');
    expect(submit).toHaveLength(1);
    expect(normalizeAbi(RelayProofForwarderAbi)).toEqual(
      normalizeAbi([...RELAY_PROOF_FORWARDER_ABI, ...submit, ...GUARDED_PROOF_ABI]),
    );
  });

  it.each<[string, Abi, Abi]>([
    ['executor', IRelayExecutorAbi, RELAY_EXECUTOR_ABI],
    ['proof forwarder', RelayProofForwarderAbi, RELAY_PROOF_FORWARDER_ABI],
  ])('have the errors that the codec knows for the %s', (_name, actual, expected) => {
    const describeErrors = (abi: Abi) =>
      abi
        .filter(item => item.type === 'error')
        .map(item => formatAbiItem(item))
        .sort();
    expect(describeErrors(actual)).toEqual(describeErrors(expected));
  });

  it('generates normalized, minimal relay-lib ABIs without extra members', () => {
    const relayAbis: Abi[] = [
      RELAY_EXECUTOR_ABI,
      RELAY_EXECUTOR_METADATA_ABI,
      RELAY_VAULT_ABI,
      RELAY_PROOF_FORWARDER_ABI,
      OXIDE_ADAPTER_ABI,
      RELAY_RESOLVER_ABI,
    ];
    for (const abi of relayAbis) {
      expect(abi.filter(item => item.type === 'constructor')).toEqual([]);
      expect(abiParameterNames(abi).filter(name => name.startsWith('_'))).toEqual([]);
    }
    const abisWithoutErrors: Abi[] = [
      RELAY_EXECUTOR_METADATA_ABI,
      RELAY_VAULT_ABI,
      OXIDE_ADAPTER_ABI,
      RELAY_RESOLVER_ABI,
    ];
    for (const abi of abisWithoutErrors) {
      expect(abi.filter(item => item.type === 'error')).toEqual([]);
    }
    const forwarderAbi: Abi = RELAY_PROOF_FORWARDER_ABI;
    const forwarderFunctions = forwarderAbi.filter(item => item.type === 'function').map(item => item.name);
    expect(forwarderFunctions).not.toContain('submitEpochRootProof');
    expect(forwarderFunctions).not.toContain('submitEpochRootProofGuarded');
  });

  it.each<[string, Abi, Abi]>([
    ['rollup', IAztecRollupAbi, RollupAbi],
    ['Inbox', IAztecInboxAbi, InboxAbi],
    ['Outbox', IAztecOutboxAbi, OutboxAbi],
  ])('only call functions that the %s has', (_name, used, deployed) => {
    expect(describeFunctions(deployed)).toMatchObject(describeFunctions(used));
  });

  describe('request library', () => {
    const deployment: RelayDeployment = {
      l1ChainId: 31337,
      rollupVersion: 6,
      ledger: AztecAddress.fromBigIntUnsafe(Fr.MODULUS - 2n),
      vault: EthAddress.fromString('0xffeeddccbbaa99887766554433221100ffeeddcc'),
    };
    const terms: RelayTerms = {
      maxTotalGasLimit: 0xf1000001,
      maxArgsLen: 0xf2000002,
      maxAztecPerGas: 0xf300000000000003n,
      maxPriorityAztecPerGas: 0xf400000000000004n,
      executionAuthorityId: 0xf005,
      relayTip: 0xf6000000000000000006n,
      deadline: 0xf700000007n,
      latencyTip: 0xf8000000000000000008n,
      latencyDeadline: 0xf900000009n,
    };
    const core: RelayCore = {
      app: AztecAddress.fromBigIntUnsafe(Fr.MODULUS - 1n),
      salt: new Fr(Fr.MODULUS - 3n),
      payloadHash: new Fr((1n << 248n) - 1n),
      ...packRelayTerms(terms),
    };

    let anvil: Anvil;
    let client: ReturnType<typeof createPublicClient>;

    beforeAll(async () => {
      const started = await startAnvil({ port: 0 });
      anvil = started.anvil;
      client = createPublicClient({ transport: http(started.rpcUrl) });
    });

    afterAll(async () => {
      await anvil?.stop();
    });

    it('agrees with the codec when it runs on L1', async () => {
      const harness = { abi: RelayRequestHarnessAbi, code: RelayRequestHarnessBytecode } as const;
      const request = relayCoreToAbi(core);

      const domain = await client.readContract({
        ...harness,
        functionName: 'computeDomain',
        args: [
          BigInt(deployment.l1ChainId),
          BigInt(deployment.rollupVersion),
          deployment.ledger.toString(),
          deployment.vault.toString(),
        ],
      });
      expect(domain).toEqual(computeRelayDomain(deployment).toString());

      const requestId = await client.readContract({
        ...harness,
        functionName: 'computeRequestId',
        args: [domain, request],
      });
      expect(requestId).toEqual(computeRelayRequestId(core, deployment).toString());

      const unpacked = await client.readContract({ ...harness, functionName: 'unpackTerms', args: [request] });
      expect(unpacked).toEqual({
        ...terms,
        deadline: Number(terms.deadline),
        latencyDeadline: Number(terms.latencyDeadline),
      });
    });
  });
});
