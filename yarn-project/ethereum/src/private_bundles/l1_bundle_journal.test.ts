import { timesAsync } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { inspect } from '@aztec-labs/foundation/inspect';
import { jsonParseWithSchema, jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { type Hex, concat, fromRlp, numberToHex, toRlp } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import {
  TEST_CHECK_DATA,
  TEST_EXIT_DATA,
  TEST_GUARDED_PROOF_DATA,
  TEST_PLANNED_PROOF_DATA,
  TEST_PROOF_DATA,
  signBundleTransaction,
  signProposal,
} from '../test/bundle_transactions.js';
import { FakeL1 } from '../test/fake_l1.js';
import { type BundledTransaction, type L1Bundle, L1BundleSchema, isSettledBundle } from './bundle.js';
import { L1BundleJournal, type L1BundleRejection, MAX_BUNDLE_EXITS, type NewL1Bundle } from './l1_bundle_journal.js';
import type { IL1BundleStore } from './store.js';

type Signed = { hash: Hex; serializedTransaction: Hex };

describe('L1BundleJournal', () => {
  const [prover, relayer, other] = [1, 2, 3].map(() => privateKeyToAccount(generatePrivateKey()));
  const [proverAddress, relayerAddress] = [prover, relayer].map(({ address }) => EthAddress.fromString(address));

  let l1: FakeL1;
  let store: MemoryStore;
  let journal: L1BundleJournal;
  let proof: Signed;
  let exit: Signed;
  /** The bundles that the journal of each account has a transaction for. */
  let accountJournals: Set<string>;

  beforeEach(async () => {
    l1 = new FakeL1();
    l1.setTransactionCount(proverAddress, 5);
    l1.setTransactionCount(relayerAddress, 8);
    l1.mine();
    store = new MemoryStore();
    accountJournals = new Set();
    proof = await signBundleTransaction(prover, { data: TEST_PROOF_DATA, nonce: 5 });
    exit = await signBundleTransaction(relayer, { data: TEST_EXIT_DATA, nonce: 8 });
    journal = await open();
    await reconcile();
  });

  afterEach(async () => {
    await journal.stop();
  });

  const open = () => L1BundleJournal.open({ client: l1.client, store, l1ChainId: foundry.id });
  const reconcile = () => journal.reconcile(l1.head);

  /** Opens the journal again from what was stored, as after a crash. */
  const restart = async () => {
    await journal.stop();
    journal = await open();
    await reconcile();
  };

  const recordInAccount = ({ hash }: Signed, bundleId: string, target: bigint) =>
    accountJournals.add(`${hash}-${bundleId}-${target}`);

  const toEntry = ({ serializedTransaction }: Signed) => ({
    serializedTransaction,
    isRecorded: (tx: { hash: Hex; bundleId: string; targetBlockNumber: bigint }) =>
      accountJournals.has(`${tx.hash}-${tx.bundleId}-${tx.targetBlockNumber}`),
  });

  /** Builds a bundle for the next block that is in the journals of its accounts. */
  const makeBundle = (id: string, { proof: required = proof, exits = [exit] } = {}): NewL1Bundle => {
    const targetBlockNumber = l1.head.number + 1n;
    [required, ...exits].forEach(tx => recordInAccount(tx, id, targetBlockNumber));
    const target = { endpointIds: ['A', 'B'], targetBlockNumber, parent: l1.head };
    return { id, ...target, proof: toEntry(required), exits: exits.map(toEntry) };
  };

  const mine = async (...transactions: { tx: Signed; status?: 'success' | 'reverted' }[]) => {
    l1.mine(
      ...transactions.map(({ tx, status }) =>
        tx.hash === exit.hash
          ? { hash: tx.hash, sender: relayerAddress, nonce: 8, status }
          : { hash: tx.hash, sender: proverAddress, nonce: 5, status },
      ),
    );
    return await reconcile();
  };

  const getStates = (id: string) =>
    journal
      .getBundles()
      .find(bundle => bundle.id === id)
      ?.transactions.map(({ state }) => state.type);

  const expectRejection = async (bundle: NewL1Bundle, reason: L1BundleRejection) => {
    const before = await store.loadBundles();
    const err = await journal.record(bundle).then(
      () => undefined,
      err => err,
    );
    expect(err).toMatchObject({ name: 'L1BundleRejectedError', reason });
    const shown = inspect(err) + err.stack;
    [proof, exit].forEach(({ serializedTransaction }) => expect(shown).not.toContain(serializedTransaction.slice(2)));
    await expect(store.loadBundles()).resolves.toEqual(before);
  };

  describe('recording', () => {
    it('has both transactions on disk before it gives out the signed bytes, and gives them only once', async () => {
      const recorded = await journal.record(makeBundle('a'));
      const [stored] = await store.loadBundles();
      expect(stored).toEqual(journal.getBundles()[0]);
      expect(stored).toMatchObject({ endpointIds: ['A', 'B'], targetBlockNumber: 2n, parent: l1.head });
      expect(stored.transactions).toMatchObject([
        { role: 'proof', hash: proof.hash, sender: proverAddress, nonce: 5, maxSpend: 200_000n * 10n ** 11n },
        { role: 'exit', hash: exit.hash, sender: relayerAddress, nonce: 8 },
      ]);

      expect(recorded.takeSignedTransactions()).toEqual([proof, exit].map(tx => tx.serializedTransaction));
      expect(() => recorded.takeSignedTransactions()).toThrow(/already offered/);
    });

    it('does not show or store the signed bytes', async () => {
      const recorded = await journal.record(makeBundle('a'));
      const shown = [inspect(recorded), jsonStringify(recorded.offer), store.raw].join();
      [proof, exit].forEach(({ serializedTransaction }) =>
        expect(shown).not.toContain(serializedTransaction.slice(2, 100)),
      );
    });

    it('gives out nothing if the bundle could not be saved', async () => {
      store.failing = true;
      await expect(journal.record(makeBundle('a'))).rejects.toThrow('disk full');
      expect(journal.getBundles()).toEqual([]);
    });

    it.each(['proof', 'exit'] as const)(
      'rejects a bundle if only the %s is not in the journal of its account',
      async role => {
        const bundle = makeBundle('a');
        const missing = role === 'proof' ? proof : exit;
        accountJournals.delete(`${missing.hash}-a-${bundle.targetBlockNumber}`);
        await expectRejection(bundle, 'not-recorded');
        await restart();
        expect(journal.getBundles()).toEqual([]);
      },
    );

    it('knows the proofs that only count if they prove enough', async () => {
      const guarded = await signBundleTransaction(prover, { data: TEST_GUARDED_PROOF_DATA, nonce: 5 });
      await expect(journal.record(makeBundle('a', { proof: guarded }))).resolves.toBeDefined();
      await expectRejection(makeBundle('b', { proof: exit, exits: [guarded] }), 'proof-misplaced');
    });

    it('rejects an epoch proof among what can be left out', async () => {
      const otherProof = await signBundleTransaction(other, { data: TEST_PROOF_DATA, nonce: 0 });
      await expectRejection(makeBundle('a', { exits: [exit, otherProof] }), 'proof-misplaced');
      await expectRejection(makeBundle('a', { proof: exit, exits: [proof] }), 'proof-misplaced');
      await expectRejection(makeBundle('a', { proof: exit, exits: [] }), 'proof-misplaced');
    });

    it('rejects transactions of the same account, since leaving out one leaves a gap', async () => {
      const next = await signBundleTransaction(relayer, { data: TEST_EXIT_DATA, nonce: 9 });
      await expectRejection(makeBundle('a', { exits: [exit, next] }), 'shared-account');
      const fromProver = await signBundleTransaction(prover, { data: TEST_EXIT_DATA, nonce: 6 });
      await expectRejection(makeBundle('a', { exits: [fromProver] }), 'shared-account');
    });

    it('rejects what is not a signed transaction for this chain', async () => {
      const cut = { ...exit, serializedTransaction: exit.serializedTransaction.slice(0, -10) as Hex };
      await expectRejection(makeBundle('a', { exits: [cut] }), 'invalid-transaction');
      const mainnet = await signBundleTransaction(relayer, { data: TEST_EXIT_DATA, nonce: 8, chainId: 1 });
      await expectRejection(makeBundle('a', { exits: [mainnet] }), 'invalid-transaction');
    });

    it('rejects a target that has passed, and any bundle while it does not know the head', async () => {
      const bundle = makeBundle('a');
      l1.mine();
      await reconcile();
      await expectRejection(bundle, 'target-passed');

      await journal.stop();
      journal = await open();
      await expectRejection(makeBundle('b'), 'not-reconciled');
      await reconcile();
      l1.reorgTo(l1.head.number - 1n);
      await expect(reconcile()).resolves.toMatchObject({ applied: false });
      await expectRejection(makeBundle('b'), 'not-reconciled');
    });

    it('accepts a proof without exits', async () => {
      const { offer } = await journal.record(makeBundle('a', { exits: [] }));
      expect(offer.transactions).toHaveLength(1);
    });

    it('rejects a bundle for no endpoint', async () => {
      await expectRejection({ ...makeBundle('a'), endpointIds: [] }, 'no-endpoints');
    });

    it('accepts as many exits as a bundle can have, and no more', async () => {
      const exits = await timesAsync(MAX_BUNDLE_EXITS + 1, () =>
        signBundleTransaction(privateKeyToAccount(generatePrivateKey()), { data: TEST_EXIT_DATA, nonce: 0 }),
      );
      await expectRejection(makeBundle('a', { exits }), 'too-many-exits');
      const { offer } = await journal.record(makeBundle('a', { exits: exits.slice(1) }));
      expect(offer.transactions.map(({ hash }) => hash)).toEqual([proof, ...exits.slice(1)].map(({ hash }) => hash));
    });
  });

  describe('with a proof that depends on its exits', () => {
    const sign = (data: Hex, nonce: number, overrides = {}) =>
      signBundleTransaction(prover, { data, nonce, ...overrides });

    /** Builds a bundle whose proof has a plan, with a check at the end unless it is told to have none. */
    const makeGuarded = async (id: string, { check, ...overrides }: { check?: Signed; exits?: Signed[] } = {}) => {
      const planned = await sign(TEST_PLANNED_PROOF_DATA, 5);
      const last = check ?? (await sign(TEST_CHECK_DATA, 6));
      const bundle = makeBundle(id, { proof: planned, ...overrides });
      recordInAccount(last, id, bundle.targetBlockNumber);
      return { bundle: { ...bundle, check: toEntry(last) }, planned, check: last };
    };

    it('has the check last, and follows it as the others', async () => {
      const { bundle, planned, check } = await makeGuarded('a');
      const recorded = await journal.record(bundle);
      expect(recorded.offer.transactions.map(({ role }) => role)).toEqual(['proof', 'exit', 'check']);
      expect(recorded.takeSignedTransactions()).toEqual([planned, exit, check].map(tx => tx.serializedTransaction));

      l1.mine({ hash: planned.hash, sender: proverAddress, nonce: 5 });
      await reconcile();
      await restart();
      expect(getStates('a')).toEqual(['mined', 'pending', 'pending']);
      l1.finalize();
      await reconcile();
      await expect(journal.forget(['a'])).rejects.toThrow(/could still be mined/);
    });

    it('rejects the proof without its check, and a check for another proof', async () => {
      const { bundle } = await makeGuarded('a');
      await expectRejection({ ...bundle, check: undefined }, 'check-misplaced');
      await expectRejection({ ...makeBundle('a'), check: bundle.check }, 'check-misplaced');
    });

    it('rejects a bundle where the check would not go with the proof and the exits', async () => {
      const other = '0x00000000000000000000000000000000000000bb';
      const fromRelayer = await signBundleTransaction(relayer, { data: TEST_CHECK_DATA, nonce: 9 });
      const checks = await Promise.all([
        sign(TEST_CHECK_DATA, 7),
        sign(TEST_CHECK_DATA, 6, { to: other }),
        sign(TEST_EXIT_DATA, 6),
      ]);
      for (const check of [...checks, fromRelayer]) {
        await expectRejection((await makeGuarded('a', { check })).bundle, 'check-misplaced');
      }
      await expectRejection((await makeGuarded('a', { exits: [] })).bundle, 'check-misplaced');
      await expectRejection(
        (await makeGuarded('a', { exits: [await sign(TEST_CHECK_DATA, 6)] })).bundle,
        'check-misplaced',
      );
      const { bundle } = await makeGuarded('a');
      accountJournals.delete(`${(await sign(TEST_CHECK_DATA, 6)).hash}-a-${bundle.targetBlockNumber}`);
      await expectRejection(bundle, 'not-recorded');
    });

    it('accepts only one of them for each block', async () => {
      await journal.record((await makeGuarded('a')).bundle);
      const [otherAddress, target] = [EthAddress.fromString(other.address), l1.head.number + 1n];
      l1.setTransactionCount(otherAddress, 0);
      const [planned, check] = await Promise.all([
        signBundleTransaction(other, { data: TEST_PLANNED_PROOF_DATA, nonce: 0 }),
        signBundleTransaction(other, { data: TEST_CHECK_DATA, nonce: 1 }),
      ]);
      const account = privateKeyToAccount(generatePrivateKey());
      const otherExit = await signBundleTransaction(account, { data: TEST_EXIT_DATA, nonce: 0 });
      const bundle = makeBundle('b', { proof: planned, exits: [otherExit] });
      recordInAccount(check, 'b', target);
      await expectRejection({ ...bundle, check: toEntry(check) }, 'second-check');
      const plain = await signBundleTransaction(other, { data: TEST_PROOF_DATA, nonce: 0 });
      await expect(journal.record(makeBundle('c', { proof: plain, exits: [otherExit] }))).resolves.toBeDefined();
    });
  });

  describe('with a proposal of someone else', () => {
    const proposer = privateKeyToAccount(generatePrivateKey());

    it('offers it first with its blobs, and only keeps what identifies it', async () => {
      const proposal = await signProposal(proposer, { nonce: 4 });
      const bundle = { ...makeBundle('a'), proposal: proposal.serializedTransaction };
      const recorded = await journal.record(bundle);
      const sender = EthAddress.fromString(proposer.address);
      expect(recorded.offer.transactions[0]).toEqual({ role: 'proposal', hash: proposal.hash, sender });
      expect(recorded.takeSignedTransactions()).toEqual(
        [proposal, proof, exit].map(({ serializedTransaction }) => serializedTransaction),
      );
      await restart();
      const [stored] = journal.getBundles();
      expect(stored.proposal).toMatchObject({ hash: proposal.hash, sender, nonce: 4 });
      expect(stored.transactions.map(({ role }) => role)).toEqual(['proof', 'exit']);
      expect(store.raw).not.toContain('01'.repeat(100));
    });

    it('settles without it, and never waits for the nonce of its sender', async () => {
      const { serializedTransaction } = await signProposal(proposer);
      await journal.record({ ...makeBundle('a'), proposal: serializedTransaction });
      await mine({ tx: proof }, { tx: exit });
      l1.finalize();
      l1.mine();
      await reconcile();
      expect(journal.getBundles().every(isSettledBundle)).toBe(true);
      await journal.forget(['a']);
      expect(journal.getBundles()).toEqual([]);
    });

    it('rejects one that could not be mined as it is, or is not of someone else', async () => {
      const [good, noBlobs, own] = await Promise.all([
        signProposal(proposer),
        signProposal(proposer, { withBlobs: false }),
        signProposal(prover, { nonce: 6 }),
      ]);
      const other = await signProposal(proposer, { blob: new Uint8Array(131072).fill(2) });
      const cut = good.serializedTransaction.slice(0, -10) as Hex;
      const swapped = replaceWrapper(good.serializedTransaction, other.serializedTransaction);
      for (const proposal of [noBlobs.serializedTransaction, cut, swapped, exit.serializedTransaction]) {
        await expectRejection({ ...makeBundle('a'), proposal }, 'invalid-proposal');
      }
      await expectRejection({ ...makeBundle('a'), proposal: own.serializedTransaction }, 'shared-account');
    });
  });

  it('discards a bundle that nobody got, whose accounts can then be in another one, and only then', async () => {
    const recorded = await journal.record(makeBundle('a'));
    await journal.discard(recorded);
    expect(() => recorded.takeSignedTransactions()).toThrow(/already offered/);
    await restart();
    expect(journal.getBundles()).toEqual([]);

    const sent = await journal.record(makeBundle('b'));
    sent.takeSignedTransactions();
    await expect(journal.discard(sent)).rejects.toThrow(/already offered/);
    await restart();
    expect(journal.getBundles()).toHaveLength(1);
  });

  describe('after a bundle is recorded', () => {
    beforeEach(async () => {
      await journal.record(makeBundle('a'));
    });

    it('accepts the accounts again only after the target, and keeps every bundle of a transaction', async () => {
      await expectRejection(makeBundle('b'), 'account-in-bundle');
      await mine();
      await expectRejection(makeBundle('a'), 'duplicate-id');
      await journal.record(makeBundle('b'));
      await restart();
      expect(journal.getBundlesWith(exit.hash).map(({ id }) => id)).toEqual(['a', 'b']);
    });

    it('follows both transactions through a miss, a restart and a late inclusion of each alone', async () => {
      await mine();
      await restart();
      expect(getStates('a')).toEqual(['pending', 'pending']);

      await mine({ tx: exit, status: 'reverted' });
      expect(getStates('a')).toEqual(['pending', 'mined']);
      await restart();
      await expectRejection(makeBundle('b'), 'nonce-used');

      await mine({ tx: proof });
      expect(getStates('a')).toEqual(['mined', 'mined']);
      expect(journal.getBundles()[0].transactions).toMatchObject([
        { state: { status: 'success', irreversible: false } },
        { state: { status: 'reverted', irreversible: false } },
      ]);
    });

    it('goes back if a reorg takes the block, and settles once it is final', async () => {
      await mine({ tx: proof }, { tx: exit });
      l1.reorgTo(l1.head.number - 1n);
      l1.mine();
      await reconcile();
      expect(getStates('a')).toEqual(['pending', 'pending']);

      const replacement = await signBundleTransaction(prover, { data: TEST_PROOF_DATA, nonce: 5, gas: 1n });
      await mine({ tx: replacement });
      expect(getStates('a')).toEqual(['replaced', 'pending']);
      l1.finalize();
      await reconcile();
      expect(journal.getBundles()[0].transactions[0].state).toMatchObject({ type: 'replaced', irreversible: true });
      await expect(journal.forget(['a'])).rejects.toThrow(/could still be mined/);

      await mine({ tx: exit });
      await expect(journal.forget(['a'])).rejects.toThrow(/could still be mined/);
      l1.finalize();
      await reconcile();
      await journal.forget(['a']);
      await restart();
      expect(journal.getBundles()).toEqual([]);
    });

    it('finds a transaction whose receipt was missing, also if its nonce was already final', async () => {
      l1.hiddenReceipts.add(proof.hash);
      l1.mine({ hash: proof.hash, sender: proverAddress, nonce: 5 });
      l1.mine();
      l1.finalize();
      l1.mine();
      // The first look at a long gap, as after being down.
      await restart();
      expect(getStates('a')).toEqual(['replaced', 'pending']);
      expect(journal.getBundles()[0].transactions[0].state).toMatchObject({ irreversible: false });

      l1.finalize();
      await reconcile();
      l1.hiddenReceipts.clear();
      await reconcile();
      expect(getStates('a')).toEqual(['mined', 'pending']);
    });

    it('keeps a transaction as mined while its block is in the chain, even if its receipt goes missing', async () => {
      await mine({ tx: proof });
      const { state } = journal.getBundles()[0].transactions[0];
      l1.hiddenReceipts.add(proof.hash);
      await mine();
      await restart();
      expect(journal.getBundles()[0].transactions[0].state).toEqual(state);

      l1.finalize();
      await reconcile();
      expect(journal.getBundles()[0].transactions[0].state).toEqual({ ...state, irreversible: true });
    });

    it('does not keep a transaction as mined without a receipt once a reorg takes its block', async () => {
      await mine({ tx: proof });
      l1.hiddenReceipts.add(proof.hash);
      l1.reorgTo(l1.head.number - 1n);
      const replacement = await signBundleTransaction(prover, { data: TEST_PROOF_DATA, nonce: 5, gas: 1n });
      await mine({ tx: replacement });
      expect(getStates('a')).toEqual(['replaced', 'pending']);
    });

    it('starts to count again if a reorg replaces the block where the nonce was seen used', async () => {
      const replacement = await signBundleTransaction(prover, { data: TEST_PROOF_DATA, nonce: 5, gas: 1n });
      await mine({ tx: replacement });
      l1.reorgTo(l1.head.number - 1n);
      l1.mine();
      l1.finalize();
      await mine({ tx: replacement });
      expect(journal.getBundles()[0].transactions[0].state).toMatchObject({ type: 'replaced', irreversible: false });
    });

    it('does not need the state of the final block, which L1 nodes may not have', async () => {
      l1.finalize();
      const { hash } = l1.head;
      const replacement = await signBundleTransaction(prover, { data: TEST_PROOF_DATA, nonce: 5, gas: 1n });
      l1.prunedStates.add(hash);
      await mine({ tx: replacement });
      expect(getStates('a')).toEqual(['replaced', 'pending']);
    });

    it('does not go back after a restart with an RPC that is behind', async () => {
      const replacement = await signBundleTransaction(prover, { data: TEST_PROOF_DATA, nonce: 5, gas: 1n });
      await mine({ tx: replacement });
      l1.reorgTo(l1.head.number - 1n);
      await journal.stop();
      journal = await open();
      await expect(reconcile()).resolves.toMatchObject({ applied: false });
      expect(getStates('a')).toEqual(['replaced', 'pending']);
      await expectRejection(makeBundle('b'), 'not-reconciled');
    });

    it('rejects another transaction for a nonce that one of a bundle used', async () => {
      await mine({ tx: proof }, { tx: exit });
      const again = await signBundleTransaction(prover, { data: TEST_PROOF_DATA, nonce: 5, gas: 1n });
      await expectRejection(makeBundle('b', { proof: again, exits: [] }), 'nonce-used');
    });

    it('changes nothing if L1 cannot be read or changes meanwhile', async () => {
      const before = journal.getBundles();
      l1.mine({ hash: proof.hash, sender: proverAddress, nonce: 5 });
      const { head } = l1;
      l1.missingBlocks.add(head.number);
      await expect(journal.reconcile(head)).rejects.toThrow();
      l1.missingBlocks.clear();
      l1.onReceiptRead = () => {
        l1.reorgTo(head.number - 1n);
        l1.mine();
      };
      await expect(journal.reconcile(head)).rejects.toThrow(/is now/);
      expect(journal.getBundles()).toEqual(before);
    });
  });

  describe('after a proof misses its block many times', () => {
    /** Offers the proof and the exit again for each block, with other fees, and returns what it signed. */
    const missBlocks = async (count: number) => {
      const offers: { proof: Signed; exit: Signed }[] = [];
      for (let i = 0; i < count; i++) {
        const gas = BigInt(100_000 + i);
        const newProof = await signBundleTransaction(prover, { data: TEST_PROOF_DATA, nonce: 5, gas });
        const newExit = await signBundleTransaction(relayer, { data: TEST_EXIT_DATA, nonce: 8, gas });
        await journal.record(makeBundle(`${i}`, { proof: newProof, exits: [newExit] }));
        offers.push({ proof: newProof, exit: newExit });
        l1.mine();
        await reconcile();
      }
      return offers;
    };
    const mineProof = ({ hash }: Signed) => l1.mine({ hash, sender: proverAddress, nonce: 5 });
    const readRequests = async () => {
      l1.requests.length = 0;
      await reconcile();
      return [...l1.requests].sort();
    };
    const getProofStates = () => journal.getBundles().map(({ transactions: [{ state }] }) => state);

    it('reads as much of L1 for each block as after a few misses', async () => {
      await missBlocks(3);
      l1.mine();
      const requests = await readRequests();
      await journal.stop();
      store = new MemoryStore();
      journal = await open();
      await reconcile();
      await missBlocks(50);
      l1.mine();
      await expect(readRequests()).resolves.toEqual(requests);
    });

    it('reads no receipts once it knows which one was mined, until a reorg takes it back', async () => {
      const offers = await missBlocks(50);
      mineProof(offers[7].proof);
      await reconcile();
      const expected = offers.map((_, i) => (i === 7 ? 'mined' : 'replaced'));
      expect(getProofStates().map(({ type }) => type)).toEqual(expected);
      l1.mine();
      expect(await readRequests()).not.toContain('eth_getTransactionReceipt');
      expect(getProofStates().map(({ type }) => type)).toEqual(expected);

      l1.reorgTo(l1.head.number - 2n);
      mineProof(offers[30].proof);
      l1.mine();
      await reconcile();
      expect(getProofStates().map(({ type }) => type)).toEqual(offers.map((_, i) => (i === 30 ? 'mined' : 'replaced')));
      l1.finalize();
      await reconcile();
      expect(getProofStates().every(state => state.type !== 'pending' && state.irreversible)).toBe(true);
    });

    it.each([0, 25, 49])('finds the one of offer %i if its receipt shows up late, with few reads', async i => {
      const offers = await missBlocks(50);
      l1.hiddenReceipts.add(offers[i].proof.hash);
      mineProof(offers[i].proof);
      await reconcile();
      expect(getProofStates().every(({ type }) => type === 'replaced')).toBe(true);
      l1.mine();
      const receipts = (await readRequests()).filter(method => method === 'eth_getTransactionReceipt');
      expect(receipts.length).toBeLessThan(offers.length);

      l1.hiddenReceipts.clear();
      for (let n = 0; n < 5; n++) {
        l1.mine();
        await reconcile();
      }
      expect(getProofStates()[i]).toMatchObject({ type: 'mined', status: 'success' });
    });
  });

  it('does not open if a bundle cannot be read', async () => {
    await journal.record(makeBundle('a'));
    store.corrupt();
    await expect(open()).rejects.toThrow();
  });

  it('does not mix the bundles of two chains', async () => {
    await journal.record(makeBundle('a'));
    const elsewhere = await L1BundleJournal.open({ client: l1.client, store, l1ChainId: 1 });
    expect(elsewhere.getBundles()).toEqual([]);
    await elsewhere.stop();
  });

  it('accepts what it stores', () => {
    const state: BundledTransaction['state'] = {
      type: 'mined',
      irreversible: true,
      blockNumber: 1n,
      blockHash: numberToHex(1, { size: 32 }),
      status: 'success',
      cost: 10n ** 20n,
    };
    const transaction: BundledTransaction = {
      role: 'proof',
      hash: proof.hash,
      sender: proverAddress,
      nonce: 0,
      gasLimit: 1n,
      maxFeePerGas: 1n,
      maxPriorityFeePerGas: 0n,
      maxSpend: 1n,
      state,
    };
    const bundle: L1Bundle = {
      id: 'a',
      l1ChainId: 1,
      endpointIds: ['A'],
      targetBlockNumber: 1n,
      parent: { number: 0n, hash: numberToHex(2, { size: 32 }) },
      transactions: [transaction],
    };
    expect(jsonParseWithSchema(jsonStringify(bundle), L1BundleSchema)).toEqual(bundle);
  });
});

/** Returns a blob transaction with the blobs of another one. */
function replaceWrapper(transaction: Hex, other: Hex): Hex {
  const [payload] = fromRlp(`0x${transaction.slice(4)}`, 'hex') as Hex[];
  const [, ...wrapper] = fromRlp(`0x${other.slice(4)}`, 'hex') as Hex[];
  return concat(['0x03', toRlp([payload, ...wrapper])]);
}

/** Keeps the bundles serialized, as a store on disk does. */
class MemoryStore implements IL1BundleStore {
  public failing = false;
  private readonly bundles = new Map<string, string>();

  public get raw(): string {
    return [...this.bundles.values()].join();
  }

  public corrupt(): void {
    this.bundles.forEach((value, id) => this.bundles.set(id, value.replace('"proof"', '"unknown"')));
  }

  public saveBundles(bundles: L1Bundle[]): Promise<void> {
    if (this.failing) {
      return Promise.reject(new Error('disk full'));
    }
    bundles.forEach(bundle => this.bundles.set(bundle.id, jsonStringify(bundle)));
    return Promise.resolve();
  }

  public async loadBundles(): Promise<L1Bundle[]> {
    return await Promise.all([...this.bundles.values()].map(value => jsonParseWithSchema(value, L1BundleSchema)));
  }

  public deleteBundles(ids: string[]): Promise<void> {
    ids.forEach(id => this.bundles.delete(id));
    return Promise.resolve();
  }

  public close(): Promise<void> {
    return Promise.resolve();
  }
}
