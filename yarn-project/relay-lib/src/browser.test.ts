import { fileURLToPath } from 'url';
import { runInContext } from 'vm';

import { loadInBrowser } from './test/browser.js';

const MAKE_WITHDRAWAL = `
  const { AztecAddress, EthAddress, Fr } = library;
  const deployment = {
    l1ChainId: 1,
    rollupVersion: 6,
    ledger: AztecAddress.fromNumberUnsafe(2),
    vault: EthAddress.fromNumber(3),
  };
  const context = { deployment, app: AztecAddress.fromNumberUnsafe(4), salt: new Fr(5), anchorTimestamp: 1000n };
  const withdrawal = { app: context.app, salt: new Fr(6), amount: 7n, recipient: EthAddress.fromNumber(8) };
`;

const REQUEST_SCRIPT = `
  ${MAKE_WITHDRAWAL}
  const terms = { targetGas: 300000, maxAztecPerGas: 1n, maxPriorityAztecPerGas: 1n, relayTip: 1n, deadline: 2000n };
  const { core, payloadFields } = library.buildFinalizeWithdrawalRequest(context, withdrawal, terms);
  library.decodeRequestPayload(core, payloadFields).fixedArgs.length;
`;

/** Makes a record, and reads its status with an L1 client that does not answer. */
const STATUS_SCRIPT = `(async () => {
  ${MAKE_WITHDRAWAL}
  const made = library.createRelayWithdrawalRecord(deployment, withdrawal, library.TxHash.fromField(new Fr(9)));
  const record = library.parseRelayWithdrawalRecord(library.serializeRelayWithdrawalRecord(made));
  const l1 = { getChainId: () => Promise.reject(new Error('Offline')) };
  const status = await library.getWithdrawalStatus(record, { l1, node: {} });
  return { ...status, text: library.describeWithdrawalStatus(record, status) };
})()`;

describe('browser bundle', () => {
  it('makes requests and reads withdrawals without anything from Node.js', async () => {
    const { page, nodeImports } = await loadInBrowser(
      `
        export * from './index.ts';
        export * from './client/index.ts';
        export { Fr } from '@aztec-labs/foundation/curves/bn254';
        export { EthAddress } from '@aztec-labs/foundation/eth-address';
        export { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
        export { TxHash } from '@aztec-labs/stdlib/tx';
      `,
      fileURLToPath(new URL('.', import.meta.url)),
    );
    expect(nodeImports).toEqual([]);
    expect(runInContext(REQUEST_SCRIPT, page)).toBe(160);
    const status = await runInContext(STATUS_SCRIPT, page);
    expect(status).toMatchObject({
      status: 'unknown',
      reason: 'l1-failed',
      text: expect.stringMatching(/may be paid/),
    });
  });
});
