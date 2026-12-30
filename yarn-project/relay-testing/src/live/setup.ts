import { NO_WAIT } from '@aztec-labs/aztec.js/contracts';
import { ContractDeployer } from '@aztec-labs/aztec.js/deployment';
import { ContractInitializationStatus } from '@aztec-labs/aztec.js/wallet';
import { DEPLOYER_ADDRESS } from '@aztec-labs/ethereum/deploy-aztec-l1-contracts';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { RelayTestPortalAbi } from '@aztec-labs/l1-contracts.js';
import { concatHex, encodeFunctionData } from 'viem';

import { findL1FixtureProblems } from '../l1_fixtures.js';
import type { L2Fixture } from '../l2_fixtures.js';
import { bridgeTestTokens, depositForApp, mintTestTokens } from './actions.js';
import { LiveTestError } from './errors.js';
import { sendL2 } from './journaled_client.js';
import { LIVE_APP_NAMES, type LiveAppName } from './run.js';
import { type LiveSession, assertSameVersion, getL2Contract } from './session.js';

/** Test tokens to mint in each round, and the part of them that goes to L2. They are worth nothing. */
const MINTED_TOKENS = 10n ** 24n;
const BRIDGED_TOKENS = 10n ** 23n;

/** What to deposit once the contracts are there. */
export type LiveDeposits = {
  /** The first one is zero. The same number never deposits twice, so another deposit needs another number. */
  round: number;
  /** AZTEC for each app. */
  amounts: Partial<Record<LiveAppName, bigint>>;
};

/**
 * Deploys all the contracts of a test deployment, and then deposits for its apps. After a failure at any point, call it
 * again with the same values to go on. Before the first deposit, it reads back everything that the contracts were set to.
 */
export async function setUpLiveTest(session: LiveSession, { round, amounts }: LiveDeposits): Promise<void> {
  assertSameVersion(session);
  await deployL1Contracts(session);
  await deployL2Contracts(session);
  await bindTokens(session);
  await assertReady(session);

  await mintTestTokens(session, `mint:${round}`, MINTED_TOKENS);
  await bridgeTestTokens(session, `bridge:${round}`, BRIDGED_TOKENS);
  for (const name of LIVE_APP_NAMES) {
    const amount = amounts[name];
    if (amount) {
      await depositForApp(session, `deposit:${name}:${round}`, session.fixtures.apps[name].instance.address, amount);
    }
  }
}

/** Fails if a contract of a test deployment is missing, or is not set up in the way that the tests need. */
export async function assertReady(session: LiveSession): Promise<void> {
  const { client, node, fixtures, journal } = session;
  const { l1, unlistedResolver, l2, apps } = fixtures;
  const bridge = l2.bridge.instance.address;
  const problems = await findL1FixtureProblems(client, l1, bridge);
  if (!(await client.getCode({ address: unlistedResolver.address.toString() }))) {
    problems.push(`The resolver of the unlisted host is not deployed at ${unlistedResolver.address}`);
  }
  for (const [name, { instance }] of Object.entries({ ...l2, ...apps })) {
    if (!(await node.getContract(instance.address))) {
      problems.push(`The ${name} is not deployed on L2 at ${instance.address}`);
      continue;
    }
    // Anyone can publish a contract without calling its constructor.
    const { initializationStatus } = await session.wallet.getContractMetadata(instance.address);
    if (initializationStatus !== ContractInitializationStatus.INITIALIZED) {
      problems.push(`The ${name} is not initialized on L2 at ${instance.address}`);
    }
  }
  if (problems.length === 0) {
    const { isBridgeMinter, isOperatorMinter, isBridgeAdmin } = await readTokenRoles(session);
    if (!isBridgeMinter || isOperatorMinter || !isBridgeAdmin) {
      problems.push(`Someone other than the bridge can mint token ${l2.token.instance.address}, or the bridge cannot`);
    }
  }
  if (problems.length > 0) {
    throw new LiveTestError(
      'refused',
      `The contracts of L2 account ${journal.config.l2Account} are not ready. ${problems.join('. ')}.`,
    );
  }
}

async function deployL1Contracts({ client, l1, fixtures }: LiveSession): Promise<void> {
  for (const [name, { address, salt, initCode }] of Object.entries({
    ...fixtures.l1,
    unlistedResolver: fixtures.unlistedResolver,
  })) {
    if (!(await client.getCode({ address: address.toString() }))) {
      await l1.send(`deploy:l1:${name}`, {
        to: EthAddress.fromString(DEPLOYER_ADDRESS),
        data: concatHex([salt, initCode]),
      });
    }
  }
}

async function deployL2Contracts(session: LiveSession): Promise<void> {
  const { token, bridge } = session.fixtures.l2;
  // One after the other, since each class is published only once.
  for (const [name, fixture] of Object.entries({ token, bridge, ...session.fixtures.apps })) {
    if (!(await session.node.getContract(fixture.instance.address))) {
      await deployL2Contract(session, `deploy:l2:${name}`, fixture);
    }
  }
}

async function deployL2Contract({ l2, wallet, journal }: LiveSession, name: string, fixture: L2Fixture): Promise<void> {
  const { artifact, constructorArgs, instance } = fixture;
  const deployment = new ContractDeployer(artifact, wallet).deploy(constructorArgs, {
    salt: instance.salt,
    universalDeploy: true,
  });
  const address = await deployment.getAddress();
  if (!address.equals(instance.address)) {
    throw new Error(`Contract ${artifact.name} would be deployed at ${address} and not at ${instance.address}`);
  }
  const from = journal.config.l2Account;
  await l2.send(name, `deploy ${address}`, () => deployment.send({ from, wait: NO_WAIT }));
}

/** Gives the token on L2 to its bridge for good, and then tells the portal which one its bridge is. */
async function bindTokens(session: LiveSession): Promise<void> {
  const { client, l1, fixtures, journal } = session;
  const { l2Account } = journal.config;
  const bridge = fixtures.l2.bridge.instance.address;
  const { set_minter: setMinter, set_admin: setAdmin } = getL2Contract(session, fixtures.l2.token).methods;
  const roles = await readTokenRoles(session);
  if (!roles.isBridgeMinter) {
    await sendL2(session, 'token:add-minter', setMinter(bridge, true));
  }
  if (roles.isOperatorMinter) {
    await sendL2(session, 'token:remove-minter', setMinter(l2Account, false));
  }
  if (!roles.isBridgeAdmin) {
    await sendL2(session, 'token:set-admin', setAdmin(bridge));
  }

  const portal = { address: fixtures.l1.portal.address.toString(), abi: RelayTestPortalAbi } as const;
  // If there is another bridge already, what follows notices.
  if (BigInt(await client.readContract({ ...portal, functionName: 'l2Bridge' })) === 0n) {
    const args = [bridge.toString()] as const;
    await l1.send('initialize-portal', {
      to: fixtures.l1.portal.address,
      data: encodeFunctionData({ ...portal, functionName: 'initialize', args }),
    });
  }
}

async function readTokenRoles(session: LiveSession) {
  const { l2Account: from } = session.journal.config;
  const bridge = session.fixtures.l2.bridge.instance.address;
  const { is_minter: isMinter, get_admin: getAdmin } = getL2Contract(session, session.fixtures.l2.token).methods;
  const [{ result: isBridgeMinter }, { result: isOperatorMinter }, { result: admin }] = await Promise.all([
    isMinter(bridge).simulate({ from }),
    isMinter(from).simulate({ from }),
    getAdmin().simulate({ from }),
  ]);
  return {
    isBridgeMinter: Boolean(isBridgeMinter),
    isOperatorMinter: Boolean(isOperatorMinter),
    isBridgeAdmin: BigInt(admin) === bridge.toBigInt(),
  };
}
