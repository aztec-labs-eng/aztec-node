import type { L1Attempt } from '@aztec-labs/ethereum/l1-attempts';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { RelayDeployment } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { numberToHex } from 'viem';

import { RequestReservations, getExecutionWorkKey } from './request-reservations.js';
import type { RelayRequest } from './request.js';
import { makeCapturedRequest } from './test/requests.js';

describe('RequestReservations', () => {
  const sender = EthAddress.random();
  const deployment: RelayDeployment = {
    l1ChainId: 31337,
    rollupVersion: 7,
    ledger: AztecAddress.fromNumberUnsafe(2),
    vault: EthAddress.random(),
  };
  const missed = { type: 'missed', targetBlockHash: numberToHex(1, { size: 32 }) } as const;

  let request: RelayRequest;
  let id: Fr;
  let attempts: L1Attempt[];
  let isJournalOpen: boolean;
  let reservations: RequestReservations;

  beforeEach(() => {
    const { core, messageHash, txHash, ...captured } = makeCapturedRequest(deployment);
    id = captured.id;
    const flags = { attempted: false, isTipSelected: false, expired: false };
    request = { id, core, messageHash, txHash, payload: { status: 'awaiting' }, ...flags };
    attempts = [];
    isJournalOpen = true;
    const setRetained = (attempted: boolean) => {
      request = { ...request, attempted };
      return Promise.resolve(request);
    };
    const requests = {
      retain: () => setRetained(true),
      retainPending: () => setRetained(true),
      release: () => setRetained(false).then(() => {}),
    };
    const getAttempts = () => {
      if (!isJournalOpen) {
        throw new Error('The journal is closed');
      }
      return attempts;
    };
    reservations = new RequestReservations({ requests }, { attempts: { getAttempts } });
  });

  const makeAttempt = (state: L1Attempt['state'], retired = false): L1Attempt => ({
    hash: numberToHex(attempts.length + 1, { size: 32 }),
    generation: 1,
    l1ChainId: deployment.l1ChainId,
    deployment: { ...deployment, ledger: deployment.ledger.toString() },
    route: { type: 'private', endpointIds: ['TEST'] },
    role: 'execution',
    work: [{ key: getExecutionWorkKey(id), retired }],
    payee: sender,
    sender,
    nonce: 0,
    gasLimit: 1n,
    maxFeePerGas: 1n,
    maxPriorityFeePerGas: 1n,
    maxSpend: 1n,
    target: { blockNumber: 1n },
    state,
  });

  it('gives a request to one part of the relayer at a time', async () => {
    const reservation = reservations.tryReserve(id);
    expect(reservation).toBeDefined();
    expect(reservations.tryReserve(id)).toBeUndefined();
    expect(reservations.tryReserve(Fr.random())).toBeDefined();
    await reservation!.end();
    expect(reservations.tryReserve(id)).toBeDefined();
  });

  it('takes the mark away at the end if nothing was signed', async () => {
    const reservation = reservations.tryReserve(id)!;
    await expect(reservation.mark()).resolves.toMatchObject({ id, attempted: true });
    await reservation.end();
    expect(request.attempted).toBe(false);
  });

  it('keeps the mark of an earlier attempt if it did not get to mark the request itself', async () => {
    request = { ...request, attempted: true };
    await reservations.tryReserve(id)!.end();
    expect(request.attempted).toBe(true);
  });

  it('keeps the mark and frees the request if it cannot know what was signed', async () => {
    const reservation = reservations.tryReserve(id)!;
    await reservation.mark();
    isJournalOpen = false;
    await expect(reservation.end()).rejects.toThrow('closed');
    expect(request.attempted).toBe(true);
    expect(reservations.isReserved(id)).toBe(false);
  });

  it.each<{ name: string; makeAttempts: () => L1Attempt[]; isPending: boolean }>([
    { name: 'can land in its block', makeAttempts: () => [makeAttempt({ type: 'live' })], isPending: true },
    { name: 'missed its block', makeAttempts: () => [makeAttempt(missed)], isPending: false },
    { name: 'cannot be tried again', makeAttempts: () => [makeAttempt(missed, true)], isPending: true },
    {
      name: 'missed its block, but another one did not',
      makeAttempts: () => [makeAttempt(missed), makeAttempt({ type: 'live' })],
      isPending: true,
    },
  ])('lets a request be executed only if no transaction is pending: one $name', async ({ makeAttempts, isPending }) => {
    attempts = makeAttempts();
    const reservation = reservations.tryReserve(id)!;
    await expect(reservation.mark().then(marked => marked === undefined)).resolves.toBe(isPending);
    await reservation.end();
    expect(request.attempted).toBe(true);
  });
});
