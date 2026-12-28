import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { LogFn, Logger } from '@aztec-labs/foundation/log';
import type { RelayFactoryKind } from '@aztec-labs/relay-lib';
import { type Command, InvalidArgumentError, Option } from 'commander';
import { isAddress } from 'viem';

import {
  LOCALHOST,
  l1ChainIdOption,
  makeNodeOption,
  parseBigint,
  parseOptionalInteger,
  preferSignerFlags,
} from '../../utils/commands.js';

// Not imported, since that would load the library for every command.
const FACTORY_KINDS: RelayFactoryKind[] = ['production', 'development'];

const l1RpcUrlsOption = new Option('--l1-rpc-urls <string>', 'List of Ethereum host URLs (comma separated)')
  .env('ETHEREUM_HOSTS')
  // Not the value of the environment, which the help would print, and which often has a key.
  .default([`http://${LOCALHOST}:8545`])
  .makeOptionMandatory(true)
  .argParser((arg: string) => arg.split(',').map(url => url.trim()));

const registryOption = new Option(
  '-r, --registry-address <address>',
  'Registry of the network, to check that the rollup is its own',
)
  .env('REGISTRY_CONTRACT_ADDRESS')
  .argParser(parseL1Address);

const manifestOption = new Option('--manifest <path>', 'File with the manifest of the deployment').makeOptionMandatory(
  true,
);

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

  group
    .command('deploy-ledger')
    .description('Deploys the ledger of a manifest on L2, once its L1 contracts are final and pass every check.')
    .addOption(l1RpcUrlsOption)
    .addOption(makeNodeOption(true))
    .addOption(registryOption)
    .addOption(manifestOption)
    .addOption(
      new Option(
        '-sk, --secret-key <string>',
        'Secret key of the L2 account that pays, which does not have to be deployed. The deployment is the same with any ' +
          'account. Without a key, only prints whether the ledger can be deployed',
      ).env('SECRET_KEY'),
    )
    .option(
      '--sponsored-fpc',
      'Pay with the sponsored FPC, on networks that have it, instead of with the Fee Juice of the account',
    )
    .action(async options => {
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

  return program;
}

/** Without defaults, since a deployment should never use a test account by mistake. */
function addSignerOptions(command: Command, account: string): Command {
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
function parseL1Address(value: string): EthAddress {
  if (!isAddress(value)) {
    throw new InvalidArgumentError('It is not an L1 address, or its checksum is wrong.');
  }
  return EthAddress.fromString(value);
}
