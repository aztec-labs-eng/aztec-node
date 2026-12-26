import { times } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import type { Hex } from 'viem';

import { PayeeScreener } from './payee-screener.js';
import type { ServiceVerdict } from './screening-service.js';

const HOUR_S = 3600;

describe('PayeeScreener', () => {
  const payee = EthAddress.random();
  const dateProvider = new ManualDateProvider();

  let asked: Hex[];
  let refusedElsewhere: Set<string>;
  let answer: (address: Hex, signal?: AbortSignal) => Promise<ServiceVerdict>;
  let screener: PayeeScreener;

  beforeEach(() => {
    asked = [];
    refusedElsewhere = new Set();
    answer = () => Promise.resolve({ status: 'accepted' });
    screener = new PayeeScreener({
      service: {
        screen: (_, [address], signal) => {
          asked.push(address);
          return answer(address, signal);
        },
        isRefused: address => refusedElsewhere.has(address),
      },
      dateProvider,
      log: createLogger('relayer:test:payee-screener'),
    });
    screener.start();
  });

  afterEach(async () => {
    await screener.stop();
  });

  const check = async (...payees: EthAddress[]) => {
    screener.check(payees);
    await retryFastUntil(() => !screener.isChecking, 'the answers', 10, 0.005);
  };

  it('needs an answer, which is only good for some time', async () => {
    expect(screener.getStatus(payee)).toEqual('unknown');
    await check(payee, payee);
    expect(screener.getStatus(payee)).toEqual('accepted');
    expect(asked).toEqual([payee.toString()]);
    dateProvider.advanceTime(HOUR_S);
    expect(screener.getStatus(payee)).toEqual('unknown');
  });

  it('leaves some time to sign what was chosen while the payee was accepted', async () => {
    expect(screener.canStillPay(payee)).toBe(false);
    await check(payee);
    while (screener.getStatus(payee) === 'accepted') {
      dateProvider.advanceTime(1);
    }
    expect(screener.canStillPay(payee)).toBe(true);
    dateProvider.advanceTime(HOUR_S);
    expect(screener.canStillPay(payee)).toBe(false);
  });

  it('stops paying as soon as the service refuses the payee to an execution', async () => {
    await check(payee);
    refusedElsewhere.add(payee.toString());
    expect(screener.getStatus(payee)).toEqual('held-back');
    expect(screener.canStillPay(payee)).toBe(false);
  });

  it.each<[string, typeof answer]>([
    ['a refusal', address => Promise.resolve({ status: 'refused', address })],
    ['a failure', () => Promise.reject(new Error('No answer'))],
  ])('waits longer to ask again after each time that it gets %s', async (_, bad) => {
    answer = bad;
    const waits: number[] = [];
    for (let i = 0; i < 12; i++) {
      await check(payee);
      let minutes = 0;
      for (; screener.getStatus(payee) === 'held-back'; minutes++) {
        await check(payee);
        dateProvider.advanceTime(60);
      }
      waits.push(minutes);
    }
    expect(asked).toHaveLength(12);
    expect(waits[0]).toBeGreaterThan(1);
    expect(waits[1]).toBeGreaterThan(waits[0]);
    // It never gives up.
    expect(waits.at(-1)).toEqual(waits.at(-2));

    answer = () => Promise.resolve({ status: 'accepted' });
    await check(payee);
    expect(screener.getStatus(payee)).toEqual('accepted');
  });

  it('does not let one payee decide about another', async () => {
    const other = EthAddress.random();
    answer = address =>
      address === payee.toString() ? Promise.reject(new Error('No answer')) : Promise.resolve({ status: 'accepted' });
    await check(payee, other);
    expect(screener.getStatus(payee)).toEqual('held-back');
    expect(screener.getStatus(other)).toEqual('accepted');
  });

  it('asks about a few at once, and gets to all of them', async () => {
    let [open, maxOpen] = [0, 0];
    answer = async () => {
      maxOpen = Math.max(maxOpen, ++open);
      await new Promise(resolve => setImmediate(resolve));
      open--;
      return { status: 'accepted' };
    };
    const payees = times(50, () => EthAddress.random());
    await check(...payees);
    expect(asked.length).toBeLessThan(payees.length);
    await check(...payees);
    await check(...payees);
    expect(payees.every(payee => screener.getStatus(payee) === 'accepted')).toBe(true);
    expect(maxOpen).toBeLessThan(10);
  });

  it('stops while the service does not answer, and learns nothing from that', async () => {
    answer = (_, signal) =>
      new Promise((_, reject) => signal!.addEventListener('abort', () => reject(new Error('Stopped')), { once: true }));
    screener.check([payee]);
    await retryFastUntil(() => asked.length > 0, 'the question', 10, 0.005);
    await screener.stop();
    expect(screener.getStatus(payee)).toEqual('unknown');
    screener.check([payee]);
    expect(asked).toHaveLength(1);
  });
});
