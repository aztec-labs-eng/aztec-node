import { type ContractFunctionInteraction, NO_WAIT } from '@aztec-labs/aztec.js/contracts';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { RelayClient } from '@aztec-labs/relay-client';
import type { RelayManifest } from '@aztec-labs/relay-lib';

import type { LiveSession } from './session.js';

/** Creates the client that apps use, with the journal for everything that it sends. */
export function createJournaledClient(
  { client, node, wallet, polling, l1, l2, journal }: Omit<LiveSession, 'relay'>,
  manifest: RelayManifest,
): Promise<RelayClient> {
  return RelayClient.create({
    node,
    l1Client: client,
    wallet,
    manifest,
    pollingIntervalMs: polling.pollingIntervalS * 1000,
    senders: {
      sendL1: (name, { to, data }) => {
        // Each time has a name of its own, so that the next one is not taken for it. One that is not included goes on.
        const others = journal.operations.filter(([other]) => other.startsWith(`${name}:`));
        const open = others.find(([, { included }]) => !included);
        // The witness of a later proof is other, and works as well as the one that was sent.
        const saved = open && journal.getL1Operation(open[0]);
        return l1.send(open?.[0] ?? `${name}:${others.length}`, {
          to: EthAddress.fromString(to),
          data: saved?.data ?? data,
        });
      },
      sendL2: (name, interaction) => sendL2({ l2, journal }, name, interaction),
    },
  });
}

/** Sends the transaction of an interaction with the account of the tests, and waits until a checkpoint has it. */
export async function sendL2(
  { l2, journal }: Pick<LiveSession, 'l2' | 'journal'>,
  name: string,
  interaction: ContractFunctionInteraction,
  cutoff?: number,
) {
  const { to, name: functionName, args } = await interaction.getFunctionCall();
  const content = [to, functionName, ...args].join(' ');
  return await l2.send(
    name,
    content,
    () => interaction.send({ from: journal.config.l2Account, wait: NO_WAIT }),
    cutoff,
  );
}
