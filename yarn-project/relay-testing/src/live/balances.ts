import { asyncMap } from '@aztec-labs/foundation/async-map';
import { sumBigint } from '@aztec-labs/foundation/bigint';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { RELAY_VAULT_ABI } from '@aztec-labs/relay-lib';

import { getAppBalance, getAztecToken, getL1Balance } from './actions.js';
import type { LiveAppName, LiveOperators } from './run.js';
import { type LiveSession, assertSameVersion } from './session.js';

/**
 * Returns the balances that a run can change, by name: the ones of its app, the vault, the accounts that get tokens, and
 * each operator. All are in AZTEC, except the ones whose name says ETH or tokens.
 */
export async function readBalances(
  session: LiveSession,
  app: LiveAppName,
  operators: LiveOperators,
): Promise<Record<string, bigint>> {
  assertSameVersion(session);
  const { client, fixtures, journal, deployment } = session;
  const { l1Account, recipient, recovery } = journal.config;
  const aztec = await getAztecToken(session);
  const appAddress = fixtures.apps[app].instance.address;
  const vault = { address: deployment.vault.toString(), abi: RELAY_VAULT_ABI } as const;
  const getEth = (account: EthAddress) => client.getBalance({ address: account.toString() });
  const getClaimable = (account: EthAddress) =>
    client.readContract({ ...vault, functionName: 'claimable', args: [account.toString()] });

  const balances: Record<string, bigint> = {
    app: await getAppBalance(session, appAddress),
    appInVault: await client.readContract({ ...vault, functionName: 'pendingCredits', args: [appAddress.toString()] }),
    vault: await getL1Balance(session, aztec, deployment.vault),
    recovery: await getL1Balance(session, aztec, recovery),
    recipientTokens: await getL1Balance(session, fixtures.l1.token.address, recipient),
    testerEth: await getEth(l1Account),
  };
  for (const [name, { accounts, payee, proverId }] of Object.entries(operators)) {
    balances[`${name}.eth`] = sumBigint(await asyncMap(accounts, getEth));
    for (const [role, account] of Object.entries({ payee, proverId })) {
      if (account) {
        balances[`${name}.${role}`] = await getL1Balance(session, aztec, account);
        balances[`${name}.${role}InVault`] = await getClaimable(account);
      }
    }
  }
  return balances;
}
