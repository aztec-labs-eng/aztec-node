import { TestERC20Abi, TestERC20Bytecode } from '@aztec-foundation/l1-artifacts';

import { DEPLOYER_ADDRESS } from '@aztec-labs/ethereum/deploy-aztec-l1-contracts';
import type { ViemClient } from '@aztec-labs/ethereum/types';
import { compactArray } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import {
  RelayTestAnswersAbi,
  RelayTestAnswersBytecode,
  RelayTestPortalAbi,
  RelayTestPortalBytecode,
  RelayTestResolverAbi,
  RelayTestResolverBytecode,
  RelayTestSweepAbi,
  RelayTestSweepBytecode,
} from '@aztec-labs/l1-contracts.js';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { type Hex, encodeDeployData, getCreate2Address, keccak256, padHex } from 'viem';

import { getServerUrl } from './scenarios.js';

/** What the L1 contracts of a test deployment are for. Their addresses depend on all of it. */
export type L1FixtureParams = {
  /** The account that mints the token, sets the bridge of the portal, and deposits for the sweeps. */
  operator: EthAddress;
  /** The only account that the sweeps and the exits pay. */
  recipient: EthAddress;
  rollup: EthAddress;
  /** Host name of the server of the tests, which is also the gateway of the resolver. */
  serverHost: string;
  /** Up to 32 bytes. */
  salt: Hex;
};

/** A contract that anyone can deploy at its address, with the deterministic deployment proxy. */
export type L1Fixture = {
  address: EthAddress;
  /** With all its 32 bytes, as the proxy takes it. */
  salt: Hex;
  /** Creation code, with the arguments of the constructor. */
  initCode: Hex;
};

/** The L1 contracts of a test deployment, in the order in which they can be deployed. */
export type L1Fixtures = {
  token: L1Fixture;
  /** Target that can only execute after a deposit. */
  sweep: L1Fixture;
  /** Target that releases the exits of the token. It does nothing until the operator sets its bridge. */
  portal: L1Fixture;
  /** Target of the requests with an argument to resolve. */
  answers: L1Fixture;
  /** Resolves that argument with the server as its gateway. */
  resolver: L1Fixture;
};

/** Computes the L1 contracts of a test deployment. It sends nothing. */
export function computeL1Fixtures({ operator, recipient, rollup, serverHost, ...params }: L1FixtureParams): L1Fixtures {
  const salt = padHex(params.salt, { size: 32 });
  const toFixture = (initCode: Hex): L1Fixture => {
    const address = getCreate2Address({ from: DEPLOYER_ADDRESS, salt, bytecodeHash: keccak256(initCode) });
    return { address: EthAddress.fromString(address), salt, initCode };
  };
  const [operatorHex, recipientHex] = [operator.toString(), recipient.toString()];
  const token = toFixture(
    encodeDeployData({
      abi: TestERC20Abi,
      bytecode: TestERC20Bytecode,
      args: ['Relay Test', 'RT', operatorHex],
    }),
  );
  const tokenHex = token.address.toString();
  const sweep = encodeDeployData({
    abi: RelayTestSweepAbi,
    bytecode: RelayTestSweepBytecode,
    args: [tokenHex, operatorHex, recipientHex],
  });
  const portal = encodeDeployData({
    abi: RelayTestPortalAbi,
    bytecode: RelayTestPortalBytecode,
    args: [tokenHex, recipientHex, operatorHex, rollup.toString()],
  });
  const answers = encodeDeployData({ abi: RelayTestAnswersAbi, bytecode: RelayTestAnswersBytecode });
  const resolver = encodeDeployData({
    abi: RelayTestResolverAbi,
    bytecode: RelayTestResolverBytecode,
    args: [getServerUrl(serverHost)],
  });
  return {
    token,
    sweep: toFixture(sweep),
    portal: toFixture(portal),
    answers: toFixture(answers),
    resolver: toFixture(resolver),
  };
}

/**
 * Returns what is missing in the L1 contracts before any request can use them, or an empty list. An address commits to
 * the code and the arguments of its contract, so the only other thing that can be wrong is the bridge of the portal.
 */
export async function findL1FixtureProblems(
  client: ViemClient,
  fixtures: L1Fixtures,
  bridge: AztecAddress,
): Promise<string[]> {
  const missing = await Promise.all(
    Object.entries(fixtures).map(async ([name, { address }]) =>
      (await client.getCode({ address: address.toString() })) ? undefined : `The ${name} is not deployed at ${address}`,
    ),
  );
  const problems = compactArray(missing);
  if (problems.length > 0) {
    return problems;
  }
  const actual = await client.readContract({
    address: fixtures.portal.address.toString(),
    abi: RelayTestPortalAbi,
    functionName: 'l2Bridge',
  });
  return actual === bridge.toString() ? [] : [`The bridge of the portal is ${actual} instead of ${bridge}`];
}
