import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { computeContractAddressFromInstance } from '@aztec-labs/stdlib/contract';
import { PublicKeys } from '@aztec-labs/stdlib/keys';

import { computeRelayDomain } from './commitments.js';
import { OXIDE_WITHDRAWAL_ADAPTER_ADDRESS } from './deployment.js';
import {
  type RelayManifest,
  getLedgerInstance,
  parseRelayManifest,
  serializeRelayManifest,
  toRelayDeployment,
} from './manifest.js';
import { makeRelayManifest } from './test/manifests.js';

type ManifestJson = Record<string, unknown> & {
  deploymentIndex: number;
  transaction: { blockNumber: number };
  executors: { authorityId: number; address: string }[];
  ledgerInstance: Record<string, unknown>;
};

describe('relay manifest', () => {
  let manifest: RelayManifest;

  beforeEach(async () => {
    manifest = await makeRelayManifest();
  });

  const parseWith = (change: (json: ManifestJson) => void) => {
    const json = JSON.parse(serializeRelayManifest(manifest));
    change(json);
    return parseRelayManifest(jsonStringify(json));
  };

  it('keeps every value through JSON', async () => {
    expect(await parseRelayManifest(serializeRelayManifest(manifest))).toEqual(manifest);
  });

  it('keeps the optional values and further executors', async () => {
    manifest = {
      ...manifest,
      executors: [...manifest.executors, { authorityId: 3, address: EthAddress.random() }],
      proofForwarder: EthAddress.random(),
      submissionGuard: EthAddress.random(),
      oxideAdapter: OXIDE_WITHDRAWAL_ADAPTER_ADDRESS,
    };
    expect(await parseRelayManifest(serializeRelayManifest(manifest))).toEqual(manifest);
  });

  it('can be read before there is a transaction', async () => {
    const { transaction: _transaction, ...prepared } = manifest;
    expect(await parseRelayManifest(serializeRelayManifest(prepared))).toEqual(prepared);
  });

  it('identifies the requests of the deployment', () => {
    const { l1ChainId, rollupVersion, ledger, vault } = manifest;
    expect(computeRelayDomain(toRelayDeployment(manifest))).toEqual(
      computeRelayDomain({ l1ChainId, rollupVersion, ledger, vault }),
    );
  });

  it('has all that a wallet needs to register the ledger', async () => {
    const { address, ...instance } = getLedgerInstance(await parseRelayManifest(serializeRelayManifest(manifest)));
    expect(await computeContractAddressFromInstance(instance)).toEqual(address);
    expect(address).toEqual(manifest.ledger);
  });

  const other = EthAddress.random().toString();
  it.each<[string, (json: ManifestJson) => void, RegExp]>([
    ['another vault', json => (json.vault = other), /the vault is/],
    ['another factory', json => (json.factory = other), /the factory is .* but the production one/],
    ['another kind of factory', json => (json.factoryKind = 'development'), /but the development one/],
    ['another code of the factory', json => (json.factoryCodeHash = Fr.ONE.toString()), /the factory is/],
    ['an unknown factory', json => (json.factoryKind = 'other'), /wrong or unknown fields: factoryKind$/],
    ['another deployment', json => json.deploymentIndex++, /the vault is/],
    ['another first executor', json => (json.executors[0].address = other), /its first executor/],
    ['no executors', json => (json.executors = []), /its first executor/],
    [
      'a repeated authority',
      json => json.executors.push({ authorityId: 0, address: other }),
      /not in ascending order of authority ID/,
    ],
    ['another ledger', json => (json.ledger = AztecAddress.fromNumberUnsafe(5).toString()), /the ledger is/],
    ['another ledger class', json => (json.ledgerInstance.originalContractClassId = Fr.ONE.toString()), /ledger is/],
    ['a ledger for another vault', json => (json.ledgerInstance.immutablesHash = Fr.ONE.toString()), /for the vault/],
    ['a ledger that only one account can deploy', json => (json.ledgerInstance.deployer = Fr.ONE.toString()), /anyone/],
    ['a ledger to initialize', json => (json.ledgerInstance.initializationHash = Fr.ONE.toString()), /initialization/],
    ['a ledger with another salt', json => (json.ledgerInstance.salt = Fr.ONE.toString()), /salt of the ledger/],
    [
      'a ledger with other keys',
      json => (json.ledgerInstance.publicKeys = { ...PublicKeys.default(), npkMHash: Fr.ONE }),
      /public keys/,
    ],
    ['another Oxide adapter', json => (json.oxideAdapter = other), /adapter for Oxide/],
    ['contracts that existed before', json => (json.transaction.blockNumber = 100), /cannot be from block 100/],
    ['another version of the format', json => (json.version = 3), /wrong or unknown fields: version$/],
    ['a manifest of RelayDeployer', json => (json.version = 1), /RelayDeployer. Prepare another one$/],
    ['a missing value', json => delete json.governance, /wrong or unknown fields: governance$/],
    ['a zero address', json => (json.rollup = EthAddress.ZERO.toString()), /wrong or unknown fields: rollup$/],
    ['an unknown value', json => (json.valut = other), /wrong or unknown fields: valut$/],
  ])('rejects %s', async (_name, change, message) => {
    await expect(parseWith(change)).rejects.toMatchObject({
      reason: 'invalid_manifest',
      message: expect.stringMatching(message),
    });
  });

  it.each([
    ['is not JSON', 'test test test junk'],
    ['is JSON of something else', '{"mnemonic":"test test test junk"}'],
    ['has a wrong value', '{"vault":"test test test junk"}'],
  ])('does not quote a file that %s', async (_name, text) => {
    const error = await parseRelayManifest(text).catch(err => err);
    expect(error.reason).toEqual('invalid_manifest');
    expect(error.message).not.toContain('junk');
  });
});
