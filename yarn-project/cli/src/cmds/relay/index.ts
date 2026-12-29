import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { LogFn, Logger } from '@aztec-labs/foundation/log';
import type { RelayFactoryKind } from '@aztec-labs/relay-lib';
import type { TxHash } from '@aztec-labs/stdlib/tx';
import { type Command, InvalidArgumentError, Option } from 'commander';
import { type Hex, isAddress, isHash, parseEther } from 'viem';

import {
  LOCALHOST,
  l1ChainIdOption,
  makeNodeOption,
  parseAztecAddress,
  parseBigint,
  parseField,
  parseOptionalInteger,
  parseTxHash,
  preferSignerFlags,
} from '../../utils/commands.js';

// Not imported, since that would load the library for every command.
const FACTORY_KINDS: RelayFactoryKind[] = ['production', 'development'];

export const l1RpcUrlsOption = new Option('--l1-rpc-urls <string>', 'List of Ethereum host URLs (comma separated)')
  .env('ETHEREUM_HOSTS')
  // Not the value of the environment, which the help would print, and which often has a key.
  .default([`http://${LOCALHOST}:8545`])
  .makeOptionMandatory(true)
  .argParser((arg: string) => arg.split(',').map(url => url.trim()));

export const registryOption = new Option(
  '-r, --registry-address <address>',
  'Registry of the network, to check that the rollup is its own',
)
  .env('REGISTRY_CONTRACT_ADDRESS')
  .argParser(parseL1Address);

export const manifestOption = new Option(
  '--manifest <path>',
  'File with the manifest of the deployment',
).makeOptionMandatory(true);

export function injectCommands(program: Command, log: LogFn, debugLogger: Logger) {
  const group = program
    .command('relay-contracts')
    .description('Deploys the contracts by which L2 contracts pay for L1 calls, and checks deployments.');

  group
    .command('prepare')
    .description(
      'Computes the addresses of a new deployment, and saves all that is needed to deploy it. Only reads from L1. The ' +
        'contracts can never be changed, so check every value.',
    )
    .addOption(l1RpcUrlsOption)
    .addOption(l1ChainIdOption)
    .addOption(
      new Option(
        '--factory <name>',
        'Factory that will deploy the contracts. Use the development one for tests and experiments, since each ' +
          'deployment moves the addresses of the next one, and others may use what comes from the production one',
      )
        .choices(FACTORY_KINDS)
        .makeOptionMandatory(true),
    )
    .requiredOption('--rollup <address>', 'Rollup that the contracts are for', parseL1Address)
    .option('--rollup-version <number>', 'Fails if the rollup has another version', value =>
      parseOptionalInteger(value, 0),
    )
    .requiredOption(
      '--governance <address>',
      'L1 account or contract that can change the fees and add executors. It can never be changed',
      parseL1Address,
    )
    .addOption(registryOption)
    .requiredOption(
      '--manifest <path>',
      'File to create with the manifest. Keep it: the ledger cannot be deployed without it. The compiled ledger is saved ' +
        'next to it, with the suffix .ledger.json',
    )
    .action(async options => {
      const { prepare } = await import('./relay_contracts.js');
      const { l1ChainId: chainId, factory: factoryKind, registryAddress: registry } = options;
      await prepare({ ...options, chainId, factoryKind, registry, log });
    });

  addSignerOptions(
    group
      .command('deploy')
      .description(
        'Deploys the L1 contracts of a manifest, and their factory if the chain does not have it. Run it again after ' +
          'any failure to continue.',
      ),
    'any account with ETH',
  )
    .addOption(l1RpcUrlsOption)
    .addOption(manifestOption)
    .action(async options => {
      const { deploy } = await import('./relay_contracts.js');
      await deploy({ ...options, log, debugLogger });
    });

  addSignerOptions(
    group
      .command('deploy-forwarder')
      .description('Deploys the L1 contract with which provers record their proofs, once the others are deployed.'),
    'any account with ETH',
  )
    .addOption(l1RpcUrlsOption)
    .addOption(manifestOption)
    .action(async options => {
      const { deployForwarder } = await import('./relay_contracts.js');
      await deployForwarder({ ...options, log, debugLogger });
    });

  addSignerOptions(
    group
      .command('deploy-guard')
      .description(
        'Deploys the L1 contract that makes a proof depend on the executions that pay for it, once the proof forwarder ' +
          'is deployed. No node uses it yet.',
      ),
    'any account with ETH',
  )
    .addOption(l1RpcUrlsOption)
    .addOption(manifestOption)
    .action(async options => {
      const { deployGuard } = await import('./relay_contracts.js');
      await deployGuard({ ...options, log, debugLogger });
    });

  addL2SignerOptions(
    group
      .command('deploy-ledger')
      .description('Deploys the ledger of a manifest on L2, once its L1 contracts are final and pass every check.')
      .addOption(l1RpcUrlsOption)
      .addOption(makeNodeOption(true))
      .addOption(registryOption)
      .addOption(manifestOption),
    'The deployment is the same with any account. Without a key, only prints whether the ledger can be deployed',
  ).action(async options => {
    const { deployLedger } = await import('./deploy_ledger.js');
    await deployLedger({ ...options, registry: options.registryAddress, log });
  });

  group
    .command('verify')
    .description(
      'Checks a deployment, and lists what a person has to check. Only reads, so anyone can run it. Fails if anything ' +
        'is not right.',
    )
    .addOption(l1RpcUrlsOption)
    .addOption(makeNodeOption(false).default(undefined))
    .addOption(registryOption)
    .addOption(new Option('--manifest <path>', 'File with the manifest of the deployment').conflicts('vault'))
    .addOption(
      new Option('--vault <address>', 'Vault of the deployment, if there is no manifest of it').argParser(
        parseL1Address,
      ),
    )
    .option(
      '--from-block <number>',
      'L1 block before the deployment, to look for it. Required for a vault that this release does not know',
      parseBigint,
    )
    .option('--new', 'Also fail if fees are scheduled, and do not check the ledger on L2, which is not deployed yet')
    .option('--json', 'Output the checks in JSON format')
    .action(async options => {
      const { verify } = await import('./relay_contracts.js');
      await verify({ ...options, isNew: options.new, registry: options.registryAddress, log });
    });

  injectWithdrawalCommands(program, log);
  injectAppCommands(program, log);
  return program;
}

const WITHDRAWALS_HELP = `
Only the app can withdraw its balance, with a transaction on L2. These commands finish on L1 what it withdrew, and never
act for the app. The vault pays the whole amount to the recipient of the withdrawal, whoever sends the call. The account
that sends it pays its gas in ETH, and gets nothing back.

What to keep of a withdrawal, from before its L2 transaction is sent until the L1 block that finalized it is final:
  - the app, the salt, the amount and the recipient;
  - the hash of the L2 transaction that was included;
  - the deployment: the L1 chain, the rollup version, the ledger and the vault.
A file with all of it is what serializeRelayWithdrawalRecord of @aztec-labs/relay-lib writes. All of it is public. The
event of the ledger in the L2 transaction also has the app, the salt, the amount and the recipient, but only a node that
still has the transaction can tell them, or prove the withdrawal. If a value is missing or wrong, the withdrawal cannot
be finalized until it is found.

Exit codes:
  0  the withdrawal is finalized, or ready to be; for "status", also if it still waits
  1  the command failed, such as for a wrong option, another deployment, or a transaction that failed
  2  "prepare" and "finalize" only: too early, since the withdrawal still waits for its block or its proof
  3  the L2 transaction does not have the withdrawal: it reverted, or some value is wrong
  4  the status is not known: something is missing, an RPC failed, or the RPCs do not agree

A withdrawal is finalized as of the L1 block that the output names. A reorg can undo it, so keep what you have of the
withdrawal until that block is final. Code 0 does not say that it is.`;

/** Adds the commands that finalize the withdrawals of apps. */
function injectWithdrawalCommands(program: Command, log: LogFn): void {
  const group = program
    .command('relay-withdrawals')
    .description('Finalizes on L1 what an app withdrew from its balance in the relay ledger.')
    .addHelpText('after', WITHDRAWALS_HELP);

  addWithdrawalOptions(group.command('status').description('Tells how a withdrawal is. Only reads.'))
    .option('--json', 'Output the status in JSON format')
    .action(async options => {
      const { printWithdrawalStatus } = await import('./withdrawals.js');
      await printWithdrawalStatus({ ...options, log });
    });

  addWithdrawalOptions(
    group
      .command('prepare')
      .description(
        'Prints the L1 call that finalizes a withdrawal, as JSON with its chainId, to, data and value, for any account ' +
          'to sign. If there is nothing to send, prints how the withdrawal is instead. Only reads.',
      ),
  ).action(async options => {
    const { prepareWithdrawal } = await import('./withdrawals.js');
    await prepareWithdrawal({ ...options, log });
  });

  addSignerOptions(
    addWithdrawalOptions(
      group
        .command('finalize')
        .description(
          'Simulates the L1 call that finalizes a withdrawal, and sends it once. Run it again after any failure: it ' +
            'sends nothing if the withdrawal is finalized, by anyone.',
        ),
    ),
    'any account with ETH, which pays the gas',
  ).action(async options => {
    const { finalizeWithdrawal } = await import('./withdrawals.js');
    await finalizeWithdrawal({ ...options, log });
  });
}

function addWithdrawalOptions(command: Command): Command {
  const values = ['app', 'salt', 'amount', 'recipient', 'txHash'];
  return command
    .addOption(l1RpcUrlsOption)
    .addOption(makeNodeOption(true))
    .addOption(
      new Option('--withdrawal <path>', 'File with what was kept of the withdrawal, instead of its values').conflicts(
        values,
      ),
    )
    .option('--app <address>', 'L2 contract that withdrew', parseAztecAddress)
    .option('--salt <field>', 'Salt of the withdrawal, and not of a request to finalize it', parseField)
    .option('--amount <integer>', 'Amount of the withdrawal, in base units', parseAmount)
    .option('--recipient <address>', 'L1 account that the vault pays', parseL1Address)
    .option('--tx-hash <hash>', 'L2 transaction that has the withdrawal', parseWholeTxHash)
    .addOption(
      new Option(
        '--manifest <path>',
        'File with the manifest of the deployment that the withdrawal was made in, which has no default',
      ).conflicts('vault'),
    )
    .addOption(
      new Option('--vault <address>', 'Vault of that deployment, if this release knows it').argParser(parseL1Address),
    )
    .option(
      '--from-block <number>',
      'L1 block before the deployment of the vault, to look for the payment in its events if the node does not have the ' +
        'transaction. By default, the one of the manifest',
      parseBigint,
    );
}

const APPS_HELP = `
The balance of an app is in one deployment, which --manifest or --vault name. A file of a request or a deposit has its own,
so they are only needed with it if this release does not know that deployment. Each command says which one it uses.

Amounts in options are in AZTEC, such as 1000 or 1.5. The output has both AZTEC and base units, and only base units with
--json. "relay-withdrawals" takes base units.

What each command needs, besides an L1 RPC and an L2 node:
  balance, status  nothing: they only read
  fund             an L1 account with ETH and the AZTEC, and an L2 account to deliver the deposit
  settle           an L1 account with ETH
  recover-credits  an L1 account with ETH if the vault owes something, and an L2 account to deliver
  recover-funds    an L1 account with ETH, and an L2 account to deliver
With --dry-run they need no account, and send nothing. Any account can settle, send and deliver for any app.

All of them can be run again after any failure. The exception is "fund --app", which makes another deposit each time: go on
with the file that it saves, or with the hash of its transaction. Whoever has that file can send that deposit.

Exit codes:
  0  done, or nothing to do. For "balance", "status" and with --dry-run, that all is known
  1  the command failed, or some request could not be settled
  2  something has to wait: a message, a block, a proof, a deadline, or an account that was not given
  3  there is no such deposit or request: its transaction failed, or another one took its place
  4  something is not known: an RPC failed, is behind, or does not have old data`;

/** Adds the commands with which the team of an app takes care of its balance. */
function injectAppCommands(program: Command, log: LogFn): void {
  const group = program
    .command('relay')
    .description('Funds the balance with which an app pays relayers, and recovers what its requests did not use.')
    .addHelpText('after', APPS_HELP);

  addL2SignerOptions(
    addSignerOptions(
      addAppOptions(
        group
          .command('fund')
          .description('Deposits AZTEC for an app, and delivers it to its balance on L2. Nobody can take it back.'),
      ),
      'the account that has the AZTEC, and pays the gas in ETH',
    ),
    'It delivers the deposit, for which any account works. Without a key, this stops once the deposit is on L1',
  )
    .option('--app <address>', 'L2 contract that makes the requests', parseAztecAddress)
    .option('--amount <decimal>', 'Amount to deposit, in AZTEC', parseAztecAmount)
    .option('--save <path>', 'New file for the record of the deposit. By default, one in the current directory')
    .addOption(
      new Option('--resume <path>', 'File of a deposit to go on with, instead of making one').conflicts([
        'app',
        'amount',
        'depositTx',
        'dryRun',
      ]),
    )
    .addOption(
      new Option('--deposit-tx <hash>', 'L1 transaction of a deposit to go on with, instead of making one')
        .argParser(parseL1TxHash)
        .conflicts(['app', 'amount', 'dryRun']),
    )
    .addOption(timeoutOption())
    .option('--dry-run', 'Only print what would be deposited')
    .action(async options => {
      const { fund } = await import('./apps.js');
      await fund({ ...options, log });
    });

  addAppOptions(group.command('balance').description('Tells where the AZTEC of an app is. Only reads.'))
    .requiredOption('--app <address>', 'L2 contract that makes the requests', parseAztecAddress)
    .option('--requests <directory>', 'Directory with files of its requests, to tell what they hold')
    .addOption(fromBlockOption())
    .action(async options => {
      const { printAppBalance } = await import('./apps.js');
      await printAppBalance({ ...options, log });
    });

  addAppOptions(group.command('status').description('Tells how each part of a request is. Only reads.'))
    .option('--request <path>', 'File of the request')
    .addOption(
      new Option('--tx-hash <hash>', 'L2 transaction, to tell how all its requests are')
        .argParser(parseWholeTxHash)
        .conflicts('request'),
    )
    .action(async options => {
      const { printRequestStatus } = await import('./apps.js');
      await printRequestStatus({ ...options, log });
    });

  addRecoveryOptions(
    group
      .command('recover-credits')
      .description('Sends to an app what the vault owes it, and delivers all that the vault sent it.'),
  )
    .requiredOption('--app <address>', 'L2 contract that makes the requests', parseAztecAddress)
    .action(async options => {
      const { recoverCredits } = await import('./apps.js');
      await recoverCredits({ ...options, log });
    });

  addSignerOptions(
    addAppOptions(
      group
        .command('settle')
        .description('Settles requests, after which the vault owes the app what they did not use.'),
    ),
    'any account with ETH, which pays the gas',
  )
    .requiredOption('--request <paths...>', 'Files of the requests')
    .option('--dry-run', 'Only print which ones can be settled')
    .action(async options => {
      const { settle } = await import('./apps.js');
      await settle({ ...options, log });
    });

  addRecoveryOptions(
    group
      .command('recover-funds')
      .description('Settles the requests of an app, and brings to its balance all that they did not use.'),
  )
    .requiredOption('--app <address>', 'L2 contract that made the requests', parseAztecAddress)
    .requiredOption('--requests <directory>', 'Directory whose .json files are all of requests')
    .action(async options => {
      const { recoverFunds } = await import('./apps.js');
      await recoverFunds({ ...options, log });
    });
}

function addAppOptions(command: Command): Command {
  return command
    .addOption(l1RpcUrlsOption)
    .addOption(makeNodeOption(true))
    .addOption(new Option('--manifest <path>', 'File with the manifest of the deployment').conflicts('vault'))
    .addOption(
      new Option('--vault <address>', 'Vault of the deployment, if this release knows it').argParser(parseL1Address),
    )
    .option('--json', 'Output only the result, in JSON format');
}

function addRecoveryOptions(command: Command): Command {
  return addL2SignerOptions(
    addSignerOptions(addAppOptions(command), 'any account with ETH, which pays the gas'),
    'It delivers the credits, for which any account works. Without a key, they stay on their way',
  )
    .addOption(fromBlockOption())
    .addOption(timeoutOption())
    .option('--dry-run', 'Only print what there is to recover');
}

const fromBlockOption = () =>
  new Option(
    '--from-block <number>',
    'L1 block from before the first credit that can be missing. By default, the one of the deployment',
  ).argParser(parseBigint);

const timeoutOption = () =>
  new Option('--timeout <seconds>', 'How long to wait for the messages from L1. Then run this again to go on')
    .default(900)
    .argParser(value => parseOptionalInteger(value, 0));

/** The account with which a command sends transactions on L2. */
function addL2SignerOptions(command: Command, purpose: string): Command {
  return command
    .addOption(
      new Option(
        '-sk, --secret-key <string>',
        `Secret key of the L2 account that pays, which does not have to be deployed. ${purpose}`,
      ).env('SECRET_KEY'),
    )
    .option(
      '--sponsored-fpc',
      'Pay with the sponsored FPC, on networks that have it, instead of with the Fee Juice of the account',
    );
}

/** Reads an amount of AZTEC with decimals, and returns it in base units. */
function parseAztecAmount(value: string): bigint {
  if (!/^\d+(\.\d{1,18})?$/.test(value) || parseEther(value) === 0n) {
    throw new InvalidArgumentError('It is not an amount of AZTEC, such as 1000 or 1.5, with 18 decimals at most.');
  }
  return parseEther(value);
}

function parseL1TxHash(value: string): Hex {
  if (!isHash(value)) {
    throw new InvalidArgumentError('It does not have 32 bytes in hexadecimal, after 0x.');
  }
  return value;
}

/** Rejects anything but digits, since an amount with a decimal point would be in other units. */
function parseAmount(value: string): bigint {
  if (!/^\d+$/.test(value)) {
    throw new InvalidArgumentError('It is not a whole number of base units.');
  }
  return BigInt(value);
}

/** Rejects a hash that is cut or has something else after it, which could be read as another one. */
function parseWholeTxHash(value: string): TxHash {
  if (!/^0x[0-9a-f]{64}$/i.test(value)) {
    throw new InvalidArgumentError('It does not have 32 bytes in hexadecimal, after 0x.');
  }
  return parseTxHash(value);
}

/** Without defaults, since a deployment should never use a test account by mistake. */
export function addSignerOptions(command: Command, account: string): Command {
  return command
    .addOption(new Option('-pk, --private-key <string>', `Private key of ${account}`).env('PRIVATE_KEY'))
    .addOption(new Option('-m, --mnemonic <string>', `Mnemonic of ${account}`).env('MNEMONIC'))
    .option(
      '-i, --mnemonic-index <number>',
      'Index of the account in the mnemonic',
      value => parseOptionalInteger(value, 0),
      0,
    )
    .hook('preAction', (_, actionCommand) => preferSignerFlags(actionCommand));
}

/** Rejects a mistyped address if it has a checksum, which is the only way to notice. */
export function parseL1Address(value: string): EthAddress {
  if (!isAddress(value)) {
    throw new InvalidArgumentError('It is not an L1 address, or its checksum is wrong.');
  }
  return EthAddress.fromString(value);
}
