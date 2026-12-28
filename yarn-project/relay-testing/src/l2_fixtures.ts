import { poseidon2Hash } from '@aztec-labs/foundation/crypto/poseidon';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { TokenContractArtifact } from '@aztec-labs/noir-contracts.js/Token';
import { RelayScenarioAppContractArtifact } from '@aztec-labs/noir-test-contracts.js/RelayScenarioApp';
import { RelayTestBridgeContractArtifact } from '@aztec-labs/noir-test-contracts.js/RelayTestBridge';
import type { RelayDeployment } from '@aztec-labs/relay-lib';
import type { ContractArtifact } from '@aztec-labs/stdlib/abi';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import {
  type ContractInstanceWithAddress,
  getContractInstanceFromInstantiationParams,
} from '@aztec-labs/stdlib/contract';

import type { L1Fixtures } from './l1_fixtures.js';
import { getServerUrlPrefix } from './scenarios.js';

/** What the L2 contracts of a test deployment are for. Their addresses depend on all of it. */
export type L2FixtureParams = {
  /** The account that owns the tokens, and the only one that can make the apps do anything. */
  operator: AztecAddress;
  deployment: Pick<RelayDeployment, 'ledger' | 'vault'>;
  /** The L1 account that gets what the apps withdraw from the ledger. */
  recovery: EthAddress;
  /** Host name of the server of the tests. */
  serverHost: string;
  salt: Fr;
};

/** A contract that anyone can deploy at its address, with `universalDeploy`. */
export type L2Fixture = {
  artifact: ContractArtifact;
  constructorArgs: unknown[];
  instance: ContractInstanceWithAddress;
};

/** The requests that an app can make, besides those that need no target: proofs and withdrawals. */
export type ScenarioAppKind = 'sweep' | 'server' | 'resolver' | 'exit' | 'ledger-only';

/** The token on L2 and its bridge. */
export type L2TokenFixtures = { token: L2Fixture; bridge: L2Fixture };

/**
 * Computes the token on L2 and its bridge. The operator is the first admin of the token, and before any deposit it has
 * to give that up: `set_minter` for the bridge, `set_minter` to take it from itself, and `set_admin` with the bridge,
 * which has no function that uses it. The portal then gets the address of the bridge.
 *
 * That is for good, so each portal has a token of its own, even with the same salt.
 */
export async function computeL2TokenFixtures(
  { operator, salt }: Pick<L2FixtureParams, 'operator' | 'salt'>,
  { portal }: Pick<L1Fixtures, 'portal'>,
): Promise<L2TokenFixtures> {
  const tokenSalt = await poseidon2Hash([salt, portal.address.toField()]);
  const token = await makeFixture(TokenContractArtifact, tokenSalt, [operator, 'Relay Test', 'RT', 18]);
  const config = { operator, token: token.instance.address, portal: portal.address };
  return { token, bridge: await makeFixture(RelayTestBridgeContractArtifact, salt, [config]) };
}

/**
 * Computes an app that can only make one kind of request, besides proofs and withdrawals. Use another salt for another
 * app of the same kind.
 */
export function computeScenarioApp(
  { operator, deployment, recovery, serverHost, salt }: L2FixtureParams,
  kind: ScenarioAppKind,
  { sweep, answers, resolver, portal }: Pick<L1Fixtures, 'sweep' | 'answers' | 'resolver' | 'portal'>,
  { bridge }: Pick<L2TokenFixtures, 'bridge'>,
): Promise<L2Fixture> {
  const targets: Partial<Record<ScenarioAppKind, EthAddress>> = {
    server: answers.address,
    resolver: answers.address,
    exit: portal.address,
  };
  const config = {
    operator,
    ledger: deployment.ledger,
    vault: deployment.vault,
    sweep: kind === 'sweep' ? sweep.address : EthAddress.ZERO,
    target: targets[kind] ?? EthAddress.ZERO,
    resolver: kind === 'resolver' ? resolver.address : EthAddress.ZERO,
    bridge: kind === 'exit' ? bridge.instance.address : AztecAddress.ZERO,
    recovery,
  };
  // An app without a server has a string of zero bytes.
  const urlPrefix = kind === 'server' ? getServerUrlPrefix(serverHost) : '';
  return makeFixture(RelayScenarioAppContractArtifact, salt, [config, urlPrefix]);
}

async function makeFixture(artifact: ContractArtifact, salt: Fr, constructorArgs: unknown[]): Promise<L2Fixture> {
  const instance = await getContractInstanceFromInstantiationParams(artifact, { salt, constructorArgs });
  return { artifact, constructorArgs, instance };
}
