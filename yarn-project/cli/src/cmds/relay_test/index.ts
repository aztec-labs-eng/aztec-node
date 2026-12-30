import type { LogFn, Logger } from '@aztec-labs/foundation/log';
import { type Command, Option } from 'commander';

import { makeNodeOption, parseOptionalInteger } from '../../utils/commands.js';
import { addSignerOptions, l1RpcUrlsOption, manifestOption, parseL1Address, registryOption } from '../relay/index.js';
import { parseAmount } from './amount.js';

const SEVERAL_EPOCHS_MINUTES = 180;

/**
 * Adds the commands that test relayers on a live network. The help of the program does not list them, since they are for
 * the people who operate the tests.
 */
export function injectCommands(program: Command, log: LogFn, debugLogger: Logger) {
  const group = program
    .command('relay-test', { hidden: true })
    .description(
      'Tests relayers on a live network, with contracts that are only for that. Each command saves what it does in a ' +
        'directory before it does it, so after any failure, run the same command again with the same directory to go on.',
    );

  addSendingOptions(group.command('setup'))
    .description(
      'Deploys the contracts of the tests and their apps, checks them, and deposits AZTEC for the apps. Prints the ' +
        'address of each app, which operators need for their lists.',
    )
    .requiredOption('--server-host <name>', 'Host name of the HTTPS server of the tests')
    .option(
      '--unlisted-host <name>',
      'Host name that is in the list of no relayer, by default a subdomain of the one of the server',
    )
    .option(
      '--recipient <address>',
      'L1 account that gets the test tokens, by default the one that pays',
      parseL1Address,
    )
    .option(
      '--recovery <address>',
      'L1 account that gets the AZTEC that the apps withdraw, by default the one that pays. It can never be changed',
      parseL1Address,
    )
    .option('--salt <number>', 'Another number deploys other contracts, with other addresses', parseInteger, 0)
    .option(
      '--deposit <app=amount...>',
      'AZTEC to deposit for each app, such as vanilla=5 split=10. Without any, it only deploys the contracts',
    )
    .option(
      '--round <number>',
      'The same number never deposits twice. To deposit again, use the next one',
      parseInteger,
      0,
    )
    .action(async options => {
      const { setUp } = await import('./live_tests.js');
      await setUp({ ...options, log, debugLogger });
    });

  addSessionOptions(group.command('balances'))
    .description('Prints what the apps, the accounts and the operators have. Sends nothing.')
    .addOption(makeOperatorsOption())
    .action(async options => {
      const { printBalances } = await import('./live_tests.js');
      await printBalances({ ...options, log, debugLogger });
    });

  addSendingOptions(group.command('wave'))
    .argument('<name>', 'Unique measurement name. Reuse it to resume the same wave')
    .argument('<cases...>', 'One to eight cases in submission order, e.g. vanilla http resolver sweep')
    .description('Submit compatible requests without waiting for individual settlements, then follow them together.')
    .requiredOption('--send-until <utc>', 'UTC cutoff for new requests, e.g. 2026-12-30T16:20:00Z')
    .option('--latency-tip <AZTEC>', 'Amount per tipped case', parseAmount)
    .option('--shared-proof', 'Allow several paid cases to share a proof')
    .addOption(makeOperatorsOption())
    .option('--timeout <minutes>', 'How long to follow after submission', parseMinutes, SEVERAL_EPOCHS_MINUTES)
    .action(async (name, cases, options) => {
      const { runWave } = await import('./live_tests.js');
      await runWave({ ...options, name, cases, log, debugLogger });
    });

  addSendingOptions(group.command('run'))
    .argument('<scenario>', 'vanilla, sweep, http, resolver, exit, proof, expiry or withdrawal')
    .description(
      'Requests something from L2, follows it until it is settled, and saves its report. It goes on ' +
        'with the last run of the same scenario and app, or makes its report again, if the options are the same.',
    )
    .option('--new', 'Start another run, which pays for another request')
    .option('--app <name>', 'App that requests it, if it is not the usual one of the scenario')
    .option(
      '--deadline <minutes>',
      'How long relayers have. By default, 6 hours, or 20 minutes to test the expiry',
      parseMinutes,
    )
    .option('--latency-tip <AZTEC>', 'What to pay for a proof before the deadline', parseAmount)
    .option(
      '--relay-tip <AZTEC>',
      'What to pay to the relayer besides the gas, by default enough to settle',
      parseAmount,
    )
    .option(
      '--amount <number>',
      'Test tokens of a sweep or an exit, or AZTEC of a withdrawal, by default 1',
      parseAmount,
    )
    .option(
      '--deposit-delay <seconds>',
      'In a sweep, how long after the checkpoint of the request its call starts to work',
      parseInteger,
    )
    .option('--server-scenario <name>', 'What the server does, such as ok, delay-3000, fail-2 or wrong-answer')
    .addOption(makeOperatorsOption())
    .option(
      '--timeout <minutes>',
      'How long to follow it. Run it again to go on after it',
      parseMinutes,
      SEVERAL_EPOCHS_MINUTES,
    )
    .action(async (scenario, options) => {
      const { run } = await import('./live_tests.js');
      await run({ ...options, scenario, isNew: options.new, log, debugLogger });
    });

  addSessionOptions(group.command('status'))
    .argument('[id]', 'ID of the request or of the run, by default all of them')
    .description('Prints what no L1 block has yet, and how each request is. Sends nothing.')
    .action(async (id, options) => {
      const { printStatus } = await import('./live_tests.js');
      await printStatus({ ...options, id, log, debugLogger });
    });

  addSessionOptions(group.command('report'))
    .argument('[id]', 'ID of the request or of the run, by default all of them')
    .description('Saves the JSON report of each run, and prints where. Sends nothing.')
    .option('--operator-logs <path...>', 'Files with the JSON logs of the nodes of the operators')
    .action(async (id, options) => {
      const { saveReports } = await import('./live_tests.js');
      await saveReports({ ...options, id, log, debugLogger });
    });

  addSendingOptions(group.command('withdraw'))
    .description('Brings back to L1 all the AZTEC of the apps. It waits for the proof of the network.')
    .option('--timeout <minutes>', 'How long to wait for the proof', parseMinutes, SEVERAL_EPOCHS_MINUTES)
    .action(async options => {
      const { withdraw } = await import('./live_tests.js');
      await withdraw({ ...options, log, debugLogger });
    });

  return program;
}

/** Adds what every command needs to know which deployment it is about, and whose. */
function addSessionOptions(command: Command): Command {
  return addSignerOptions(command, 'the L1 account of the tests')
    .addOption(l1RpcUrlsOption)
    .addOption(makeNodeOption(true))
    .addOption(manifestOption)
    .addOption(registryOption)
    .requiredOption('--directory <path>', 'Where the tests save what they do. It has no keys')
    .requiredOption(
      '--account <address>',
      'L2 account of the tests, as aztec-wallet create-account printed it. It fails if the key gives another one',
    )
    .addOption(
      new Option('--account-type <name>', 'Type of the L2 account')
        .choices(['schnorr', 'schnorr_initializerless'])
        .default('schnorr'),
    )
    .addOption(
      new Option('--l2-signing-key <string>', 'Signing key of the L2 account')
        .env('L2_SIGNING_KEY')
        .makeOptionMandatory(true),
    );
}

function addSendingOptions(command: Command): Command {
  return addSessionOptions(command)
    .option('--mainnet', 'Required if the deployment is on L1 mainnet, with both limits')
    .option('--max-eth <ETH>', 'Most ETH that all that is in the directory can cost', parseAmount)
    .option('--max-aztec <AZTEC>', 'Most AZTEC that all the deposits in the directory can add up to', parseAmount);
}

function makeOperatorsOption(): Option {
  return new Option(
    '--operators <path>',
    'JSON file with the L1 accounts of each operator by its name, such as {"a":{"accounts":["0x.."],"payee":"0x..",' +
      '"proverId":"0x.."}}',
  );
}

function parseInteger(value: string): number {
  return parseOptionalInteger(value, 0)!;
}

function parseMinutes(value: string): number {
  return parseOptionalInteger(value, 1)!;
}
