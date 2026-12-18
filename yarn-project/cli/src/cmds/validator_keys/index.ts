import { minimumProofOfPossessionGas } from '@aztec-labs/ethereum/bn254';
import type { LogFn } from '@aztec-labs/foundation/log';
import { Command, Option } from 'commander';

import { parseAztecAddress, parseEthereumAddress, parseHex, parseOptionalInteger } from '../../utils/commands.js';
import { BLS_KEY_DERIVATION_V6 } from './bls_key_derivation.js';
import { defaultBlsPath } from './utils.js';

function coinbaseRouterOption() {
  return new Option(
    '--coinbase-router <address>',
    'Coinbase router address. Adds the router coinbase of each attester to the staker output and, with --provider-id, the attester key signature that registers it with the router',
  ).argParser(parseEthereumAddress);
}

function providerIdOption() {
  return new Option(
    '--provider-id <id>',
    'StakingRegistry provider ID the attesters run for, for providers adding them to their queue. Leave it out for a sequencer staking for itself: it never registers',
  ).argParser(value => parseOptionalInteger(value, 1));
}

function blsKeyDerivationV6Option() {
  return new Option(
    '--bls-key-derivation-v6',
    `Replace any BLS key whose estimated proof-of-possession gas exceeds the budget with the next deterministic candidate from the same mnemonic (BLS key derivation v6, budget ${BLS_KEY_DERIVATION_V6.budget} gas). ETH keys never change. Pass it again to regenerate the same keys.`,
  );
}

function blsKeyDerivationMaxGasOption() {
  return new Option(
    '--bls-key-derivation-max-gas <gas>',
    `Stricter budget for the estimated proof-of-possession verification gas of each BLS key. The L1 limit (GSE proofOfPossessionGasLimit) is 300,000 gas from the v6 upgrade, and governance may change it; the default budget is ${BLS_KEY_DERIVATION_V6.budget}, that cap minus a 10% margin. Must be between ${minimumProofOfPossessionGas(BLS_KEY_DERIVATION_V6.gasModel)} and ${BLS_KEY_DERIVATION_V6.budget}. Without --bls-key-derivation-v6, an over-budget key is an error. Pass the same value again to regenerate the same keys.`,
  ).argParser(value => parseOptionalInteger(value));
}

function skipBlsKeyGasCheckOption() {
  return new Option(
    '--skip-bls-key-gas-check',
    'Keep the first derived BLS key even if its proof-of-possession check could exceed the L1 gas cap (for example, a key already registered).',
  );
}

export function injectCommands(program: Command, log: LogFn) {
  const group = program
    .command('validator-keys')
    .aliases(['valKeys', 'valkeys'])
    .description('Manage validator keystores for node operators');

  group
    .command('new')
    .summary('Generate a new validator keystore JSON')
    .description('Generates a new validator keystore with ETH secp256k1 accounts and optional BLS accounts')
    .option('--data-dir <path>', 'Directory to store keystore(s). Defaults to ~/.aztec/keystore')
    .option('--file <name>', 'Keystore file name. Defaults to key1.json (or keyN.json if key1.json exists)')
    .option('--count <N>', 'Number of validators to generate', parseOptionalInteger)
    .option('--publisher-count <N>', 'Number of publisher accounts per validator (default 0)', value =>
      parseOptionalInteger(value, 0),
    )
    .option('--publishers <privateKeys>', 'Comma-separated list of publisher private keys for all validators.', value =>
      value.split(',').map((key: string) => key.trim()),
    )
    .option('--mnemonic <mnemonic>', 'Mnemonic for ETH/BLS derivation')
    .option('--passphrase <str>', 'Optional passphrase for mnemonic')
    .option('--account-index <N>', 'Base account index for ETH/BLS derivation', parseOptionalInteger)
    .option('--address-index <N>', 'Base address index for ETH/BLS derivation', parseOptionalInteger)
    .option(
      '--coinbase <address>',
      'Coinbase ETH address to use when proposing. Defaults to attester address.',
      parseEthereumAddress,
    )
    .option(
      '--funding-account <privateKey|address>',
      'ETH funding account used to top up publisher EOAs. Provide a private key, or an address together with --remote-signer.',
    )
    .option('--remote-signer <url>', 'Default remote signer URL for accounts in this file')
    .option('--ikm <hex>', 'Initial keying material for BLS (alternative to mnemonic)', value => parseHex(value, 32))
    .option('--bls-path <path>', `EIP-2334 path (default ${defaultBlsPath})`)
    .addOption(blsKeyDerivationV6Option())
    .addOption(blsKeyDerivationMaxGasOption())
    .addOption(skipBlsKeyGasCheckOption())
    .addOption(
      new Option('--password <str>', 'Shared password for writing ETH JSON V3 and BLS EIP-2335 keystore files').env(
        'AZTEC_KEYSTORE_PASSWORD',
      ),
    )
    .option('--password-file <path>', 'File containing the shared password for writing keystore files')
    .addOption(
      new Option('--eth-password <str>', 'Password for writing ETH JSON V3 keystore files').env(
        'AZTEC_ETH_KEYSTORE_PASSWORD',
      ),
    )
    .option('--eth-password-file <path>', 'File containing the password for writing ETH JSON V3 keystore files')
    .addOption(
      new Option('--bls-password <str>', 'Password for writing BLS EIP-2335 keystore files').env(
        'AZTEC_BLS_KEYSTORE_PASSWORD',
      ),
    )
    .option('--bls-password-file <path>', 'File containing the password for writing BLS EIP-2335 keystore files')
    .option('--encrypted-keystore-dir <dir>', 'Output directory for encrypted keystore file(s)')
    .option('--json', 'Echo resulting JSON to stdout')
    .option('--staker-output', 'Generate a single staker output JSON file with an array of validator entries')
    .option('--gse-address <address>', 'GSE contract address (required with --staker-output)', parseEthereumAddress)
    .addOption(coinbaseRouterOption())
    .addOption(providerIdOption())
    .option('--l1-rpc-urls <urls>', 'L1 RPC URLs (comma-separated, required with --staker-output)', value =>
      value.split(','),
    )
    .option(
      '-c, --l1-chain-id <number>',
      'L1 chain ID (required with --staker-output)',
      value => parseInt(value),
      31337,
    )
    .requiredOption('--fee-recipient <address>', 'Aztec address that will receive fees', parseAztecAddress)
    .action(async options => {
      const { newValidatorKeystore } = await import('./new.js');

      await newValidatorKeystore(options, log);
    });

  group
    .command('add')
    .summary('Augment an existing validator keystore JSON')
    .description('Adds attester/publisher/BLS entries to an existing keystore using the same flags as new')
    .argument('<existing>', 'Path to existing keystore JSON')
    .option('--data-dir <path>', 'Directory where keystore(s) live. (default: ~/.aztec/keystore)')
    .option('--file <name>', 'Override output file name. (default: key<N>.json)')
    .option('--count <N>', 'Number of validators to add. (default: 1)', parseOptionalInteger)
    .option('--publisher-count <N>', 'Number of publisher accounts per validator (default 0)', value =>
      parseOptionalInteger(value, 0),
    )
    .option('--publishers <privateKeys>', 'Comma-separated list of publisher private keys for all validators.', value =>
      value.split(',').map((key: string) => key.trim()),
    )
    .option('--mnemonic <mnemonic>', 'Mnemonic for ETH/BLS derivation')
    .option('--passphrase <str>', 'Optional passphrase for mnemonic')
    .option('--account-index <N>', 'Base account index for ETH/BLS derivation', parseOptionalInteger)
    .option('--address-index <N>', 'Base address index for ETH/BLS derivation', parseOptionalInteger)
    .option(
      '--coinbase <address>',
      'Coinbase ETH address to use when proposing. Defaults to attester address.',
      parseEthereumAddress,
    )
    .option('--remote-signer <url>', 'Default remote signer URL for accounts in this file')
    .option('--ikm <hex>', 'Initial keying material for BLS (alternative to mnemonic)', value => parseHex(value, 32))
    .option('--bls-path <path>', `EIP-2334 path (default ${defaultBlsPath})`)
    .addOption(blsKeyDerivationV6Option())
    .addOption(blsKeyDerivationMaxGasOption())
    .addOption(skipBlsKeyGasCheckOption())
    .option('--empty', 'Generate an empty skeleton without keys')
    .option(
      '--password <str>',
      'Password for writing keystore files (ETH JSON V3 and BLS EIP-2335). Empty string allowed',
    )
    .option('--encrypted-keystore-dir <dir>', 'Output directory for encrypted keystore file(s)')
    .option('--json', 'Echo resulting JSON to stdout')
    .requiredOption('--fee-recipient <address>', 'Aztec address that will receive fees', parseAztecAddress)
    .action(async (existing: string, options) => {
      const { addValidatorKeys } = await import('./add.js');
      await addValidatorKeys(existing, options, log);
    });

  group
    .command('set-funding-account')
    .summary('Set the funding account of an existing keystore')
    .description(
      'Sets the keystore-level ETH funding account used to top up publisher EOAs, replacing any existing one',
    )
    .argument('<existing>', 'Path to existing keystore JSON')
    .argument(
      '<privateKey|address>',
      'Funding account: a private key, or an address (needs --remote-signer unless the keystore already defines one)',
    )
    .option(
      '--remote-signer <url>',
      'Remote signer URL for the funding account (required with an address unless the keystore already defines one)',
    )
    .option(
      '--password <str>',
      'Password for writing the funding key as an encrypted ETH JSON V3 file. Empty string allowed',
    )
    .option('--encrypted-keystore-dir <dir>', 'Output directory for the encrypted funding key file')
    .option('--json', 'Echo resulting JSON to stdout')
    .action(async (existing: string, fundingAccount: string, options) => {
      const { setFundingAccount } = await import('./set_funding_account.js');
      await setFundingAccount(existing, fundingAccount, options, log);
    });

  group
    .command('staker')
    .summary('Generate staking JSON from keystore')
    .description(
      'Reads a validator keystore and outputs staking data with BLS public keys for each attester (skips mnemonics)',
    )
    .requiredOption('--from <keystore>', 'Path to keystore JSON file')
    .option('--password <password>', 'Password for decrypting encrypted keystores (if not specified in keystore file)')
    .requiredOption('--gse-address <address>', 'GSE contract address', parseEthereumAddress)
    .option('--l1-rpc-urls <urls>', 'L1 RPC URLs (comma-separated)', value => value.split(','), [
      'http://localhost:8545',
    ])
    .option('-c, --l1-chain-id <number>', 'L1 chain ID', value => parseInt(value), 31337)
    .option('--output <file>', 'Output file path (if not specified, JSON is written to stdout)')
    .addOption(coinbaseRouterOption())
    .addOption(providerIdOption())
    .action(async options => {
      const { generateStakerJson } = await import('./staker.js');
      await generateStakerJson(options, log);
    });

  // top-level convenience: aztec generate-bls-keypair
  program
    .command('generate-bls-keypair')
    .description('Generate a BLS keypair with convenience flags')
    .option('--mnemonic <mnemonic>', 'Mnemonic for BLS derivation')
    .option('--ikm <hex>', 'Initial keying material for BLS (alternative to mnemonic)', value => parseHex(value, 32))
    .option('--bls-path <path>', `EIP-2334 path (default ${defaultBlsPath})`)
    .addOption(blsKeyDerivationV6Option())
    .addOption(blsKeyDerivationMaxGasOption())
    .addOption(skipBlsKeyGasCheckOption())
    .option('--g2', 'Derive on G2 subgroup')
    .option('--compressed', 'Output compressed public key')
    .option('--json', 'Print JSON output to stdout')
    .option('--out <file>', 'Write output to file')
    .action(async options => {
      const { generateBlsKeypair } = await import('./generate_bls_keypair.js');
      await generateBlsKeypair(options, log);
    });

  return program;
}
