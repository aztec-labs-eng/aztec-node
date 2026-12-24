import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type JsonRpcTestContext, createJsonRpcTestSetup } from '@aztec-labs/foundation/json-rpc/test';

import { AztecAddress } from '../aztec-address/index.js';
import { type RelayerApi, RelayerApiSchema, type RelayerStatus } from './relayer.js';

describe('RelayerApiSchema', () => {
  const accounts = { publishers: [EthAddress.random(), EthAddress.random()], payee: EthAddress.random() };

  let status: RelayerStatus;
  let context: JsonRpcTestContext<RelayerApi>;

  beforeEach(async () => {
    const handler: RelayerApi = { getStatus: () => Promise.resolve(status) };
    context = await createJsonRpcTestSetup<RelayerApi>(handler, RelayerApiSchema);
  });

  afterEach(() => {
    context.httpServer.close();
  });

  it('returns the status of a relayer that has not verified its deployment', async () => {
    status = { ...accounts, state: 'retrying', lastError: { message: 'L1 is down', timestamp: 1_800_000_000_000 } };
    await expect(context.client.getStatus()).resolves.toEqual(status);
  });

  it('returns the status of a running relayer', async () => {
    const deployment = {
      l1ChainId: 1,
      rollupVersion: 2,
      ledger: await AztecAddress.random(),
      vault: EthAddress.random(),
    };
    status = { ...accounts, state: 'running', deployment };
    await expect(context.client.getStatus()).resolves.toEqual(status);
  });
});
