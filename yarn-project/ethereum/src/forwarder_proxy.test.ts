import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { Buffer } from 'buffer';
import { mnemonicToAccount } from 'viem/accounts';

import { DEPLOYER_ADDRESS } from './deploy_aztec_l1_contracts.js';
import { createForwarderProxyCliClient, deployForwarderProxy } from './forwarder_proxy.js';
import { EthCheatCodes } from './test/eth_cheat_codes.js';
import { describeWithAnvil } from './test/l1_hardfork.js';
import { startAnvil } from './test/start_anvil.js';

const MNEMONIC = 'test test test test test test test test test test test junk';
const logger = createLogger('ethereum:test:forwarder_proxy');

function getPrivateKey(): string {
  const privateKey = mnemonicToAccount(MNEMONIC).getHdKey().privateKey;
  if (!privateKey) {
    throw new Error('Failed to derive private key');
  }
  return Buffer.from(privateKey).toString('hex');
}

describeWithAnvil('createForwarderProxyCliClient', () => {
  const chainId = 1337;
  let rpcUrl: string;
  let stop: () => Promise<void>;

  beforeAll(async () => {
    ({ rpcUrl, stop } = await startAnvil({ port: 0, chainId }));
  });

  afterAll(async () => {
    await stop();
  });

  it('deploys the forwarder on a chain id other than mainnet, sepolia or anvil', async () => {
    const client = await createForwarderProxyCliClient(getPrivateKey(), rpcUrl, String(chainId));

    const address = await deployForwarderProxy(client, logger);

    const code = await client.getCode({ address: address.toString() });
    expect(code).toBeDefined();
    expect(code).not.toEqual('0x');

    // Anvil predeploys the CREATE2 factory; without it, a salted deploy from this now-used account would leave no code.
    await new EthCheatCodes([rpcUrl], new DateProvider()).etch(EthAddress.fromString(DEPLOYER_ADDRESS), '0x');
    const second = await deployForwarderProxy(client, logger);
    expect(second).not.toEqual(address);
    expect(await client.getCode({ address: second.toString() })).toBeDefined();
  });

  it.each(['sepolia', '', '0', '-1', '1.5'])('rejects chain id %j', async invalidChainId => {
    await expect(createForwarderProxyCliClient(getPrivateKey(), rpcUrl, invalidChainId)).rejects.toThrow(/chain id/i);
  });
});
