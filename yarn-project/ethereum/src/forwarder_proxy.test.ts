import { createLogger } from '@aztec-labs/foundation/log';
import { mnemonicToAccount } from 'viem/accounts';

import { createForwarderProxyCliClient, deployForwarderProxy } from './forwarder_proxy.js';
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

  it('deploys the forwarder on a chain id viem has no definition for', async () => {
    const client = await createForwarderProxyCliClient(getPrivateKey(), rpcUrl, String(chainId));

    const address = await deployForwarderProxy(client, logger);

    const code = await client.getCode({ address: address.toString() });
    expect(code).toBeDefined();
    expect(code).not.toEqual('0x');
  });

  it.each(['sepolia', '', '0', '-1', '1.5'])('rejects chain id %j', async invalidChainId => {
    await expect(createForwarderProxyCliClient(getPrivateKey(), rpcUrl, invalidChainId)).rejects.toThrow(/chain id/i);
  });
});
