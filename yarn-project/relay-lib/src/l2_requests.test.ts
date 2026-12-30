import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { RevertCode } from '@aztec-labs/stdlib/avm';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { PublicLog } from '@aztec-labs/stdlib/logs';

import { computeLedgerMessageLeaf, computeRelayRequestId, computeWithdrawalId } from './commitments.js';
import { type RelayCore, packRelayTerms, relayCoreToFields } from './core.js';
import { findIssuedRequests, findPayloadFields, indexDebitCalls } from './l2_requests.js';
import { RELAY_REQUESTED_EVENT_SELECTOR_V1, RELAY_WITHDRAWAL_REQUESTED_EVENT_SELECTOR_V1 } from './ledger.js';
import { type TestDebitCall, makeLedgerEvent, makeRelayTx, makeRequestEffects } from './test/index.js';

describe('requests of an L2 transaction', () => {
  const ledger = AztecAddress.fromNumberUnsafe(2);
  const deployment = { l1ChainId: 1, rollupVersion: 6, ledger, vault: EthAddress.fromNumber(3) };
  const other = AztecAddress.fromNumberUnsafe(99);
  const payloadFields = [new Fr(1), new Fr(2)];

  const makeCore = (overrides: Partial<RelayCore> = {}): RelayCore => ({
    app: AztecAddress.fromNumberUnsafe(4),
    salt: Fr.random(),
    payloadHash: new Fr(7),
    ...packRelayTerms({
      maxTotalGasLimit: 300_000,
      maxArgsLen: 4096,
      maxAztecPerGas: 100n,
      maxPriorityAztecPerGas: 10n,
      executionAuthorityId: 0,
      relayTip: 200n,
      deadline: 5000n,
      latencyTip: 0n,
      latencyDeadline: 0n,
    }),
    ...overrides,
  });

  const getId = (core: RelayCore) => computeRelayRequestId(core, deployment);

  describe('from its effects', () => {
    it('finds the requests of several apps, with the position of their messages', async () => {
      const cores = [makeCore(), makeCore({ app: other }), makeCore()];
      const [a, b, c] = await Promise.all(cores.map(core => makeRequestEffects(core, deployment)));
      const publicLogs = [a.log, new PublicLog(other, [new Fr(1)]), b.log, c.log];
      const l2ToL1Msgs = [Fr.random(), c.message, a.message, b.message];

      const { requests, rejected } = await findIssuedRequests({ publicLogs, l2ToL1Msgs }, deployment);
      expect(rejected).toEqual([]);
      expect(requests).toEqual([
        { id: getId(cores[0]), core: cores[0], messageHash: a.message, messageIndex: 2 },
        { id: getId(cores[1]), core: cores[1], messageHash: b.message, messageIndex: 3 },
        { id: getId(cores[2]), core: cores[2], messageHash: c.message, messageIndex: 1 },
      ]);
    });

    it.each([
      ['another contract emitted the event', { ledger: other }],
      ['the message is for another vault', { vault: EthAddress.fromNumber(4) }],
      ['the message is for another version of the rollup', { rollupVersion: 7 }],
    ])('finds nothing if %s', async (_, overrides) => {
      const core = makeCore();
      const { log, message } = await makeRequestEffects(core, { ...deployment, ...overrides });
      const { requests } = await findIssuedRequests({ publicLogs: [log], l2ToL1Msgs: [message] }, deployment);
      expect(requests).toEqual([]);
    });

    it('rejects an event without its message, and one that is malformed, but not the others', async () => {
      const [valid, unmatched] = [makeCore(), makeCore()];
      const [{ log, message }, { log: unmatchedLog }] = await Promise.all(
        [valid, unmatched].map(core => makeRequestEffects(core, deployment)),
      );
      const makeEvent = (fields: Fr[]) => makeLedgerEvent(ledger, RELAY_REQUESTED_EVENT_SELECTOR_V1, fields);
      const publicLogs = [
        unmatchedLog,
        await makeEvent(relayCoreToFields(valid).slice(1)),
        await makeEvent([...relayCoreToFields(valid).slice(0, 4), new Fr(Fr.MODULUS - 1n)]),
        new PublicLog(ledger, []),
        log,
      ];
      const { requests, rejected } = await findIssuedRequests({ publicLogs, l2ToL1Msgs: [message] }, deployment);
      expect(requests.map(({ core }) => core)).toEqual([valid]);
      expect(rejected.map(({ reason }) => reason)).toEqual([
        'message_not_found',
        'wrong_field_count',
        'unused_bits_set',
      ]);
    });

    it('ignores withdrawals', async () => {
      const withdrawal = { app: other, salt: new Fr(1), amount: 5n, recipient: EthAddress.fromNumber(6) };
      const event = [other.toField(), new Fr(1), new Fr(5), withdrawal.recipient.toField()];
      const effects = {
        publicLogs: [await makeLedgerEvent(ledger, RELAY_WITHDRAWAL_REQUESTED_EVENT_SELECTOR_V1, event)],
        l2ToL1Msgs: [computeLedgerMessageLeaf(computeWithdrawalId(withdrawal, deployment), deployment)],
      };
      await expect(findIssuedRequests(effects, deployment)).resolves.toEqual({ requests: [], rejected: [] });
    });
  });

  describe('from its public calls', () => {
    const findFor = async (core: RelayCore, calls: TestDebitCall[], revertCode?: RevertCode) => {
      const { tx, effects } = await makeRelayTx(deployment, calls, revertCode && { revertCode });
      return findPayloadFields({ id: getId(core) }, tx, effects, deployment);
    };

    it.each(['setup', 'app'] as const)('finds the payload in the %s phase', async phase => {
      const core = makeCore();
      const calls = [{ core: makeCore() }, { core, payloadFields, phase }];
      await expect(findFor(core, calls)).resolves.toEqual(payloadFields);
    });

    it('finds the payload in the setup phase if a later phase reverted', async () => {
      const core = makeCore();
      const calls: TestDebitCall[] = [
        { core, payloadFields: [new Fr(9)], phase: 'app' },
        { core, payloadFields, phase: 'setup' },
      ];
      await expect(findFor(core, calls, RevertCode.REVERTED)).resolves.toEqual(payloadFields);
    });

    it.each<[string, Partial<TestDebitCall>, RevertCode?]>([
      ['another contract made it', { msgSender: other }],
      ['it is for another contract', { contract: other }],
      ['its phase reverted', { phase: 'app' }, RevertCode.REVERTED],
      ['it is in the teardown', { phase: 'teardown' }],
      ['it is for another request', { core: makeCore() }],
    ])('ignores a call if %s', async (_, overrides, revertCode = RevertCode.OK) => {
      const core = makeCore();
      const calls = [{ core, payloadFields, ...overrides }];
      await expect(findFor(core, calls, revertCode)).rejects.toMatchObject({ reason: 'missing_payload' });
    });

    it('indexes the first matching debit call per request ID and respects phase reverts', async () => {
      const [first, second] = [makeCore(), makeCore()];
      const [firstId, secondId] = [getId(first), getId(second)];
      const { tx, effects } = await makeRelayTx(deployment, [
        { core: first, payloadFields: [new Fr(1)], phase: 'setup' },
        { core: first, payloadFields: [new Fr(2)], phase: 'app' },
        { core: second, payloadFields: [new Fr(3)], phase: 'app' },
      ]);

      const okIndex = indexDebitCalls(tx, effects, deployment);
      expect(okIndex.get(firstId.toString())?.payloadFields).toEqual([new Fr(1)]);
      expect(okIndex.get(secondId.toString())?.payloadFields).toEqual([new Fr(3)]);

      const revertedIndex = indexDebitCalls(tx, { revertCode: RevertCode.REVERTED }, deployment);
      expect(revertedIndex.get(firstId.toString())?.payloadFields).toEqual([new Fr(1)]);
      expect(revertedIndex.get(secondId.toString())).toBeUndefined();
    });
  });
});
