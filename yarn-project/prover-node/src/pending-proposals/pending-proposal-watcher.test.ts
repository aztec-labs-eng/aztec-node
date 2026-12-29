import { RollupAbi } from '@aztec-foundation/l1-artifacts';

import { Blob, getBlobsPerL1Block, getPrefixedEthBlobCommitments } from '@aztec-labs/blob-lib';
import type { EpochCache } from '@aztec-labs/epoch-cache';
import { computeSignedTransactionHash, serializeSignedTransaction } from '@aztec-labs/ethereum/blob-tx';
import { MULTI_CALL_3_ADDRESS, type ViemHeader } from '@aztec-labs/ethereum/contracts';
import { type Anvil, EthCheatCodes, startAnvil } from '@aztec-labs/ethereum/test';
import { CheckpointNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { times, timesAsync } from '@aztec-labs/foundation/collection';
import { Secp256k1Signer } from '@aztec-labs/foundation/crypto/secp256k1-signer';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { sleep } from '@aztec-labs/foundation/sleep';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { CommitteeAttestation, CommitteeAttestationsAndSigners } from '@aztec-labs/stdlib/block';
import { Checkpoint, computeCheckpointPayloadDigest } from '@aztec-labs/stdlib/checkpoint';
import { type Server, createServer } from 'http';
import type { AddressInfo } from 'net';
import {
  type Hex,
  bytesToHex,
  createPublicClient,
  custom,
  encodeFunctionData,
  isHex,
  multicall3Abi,
  toHex,
} from 'viem';
import { type PrivateKeyAccount, generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { PendingProposalWatcher, createPendingProposalClient } from './pending-proposal-watcher.js';
import type { PendingProposal } from './pending-proposal.js';

/** Returns what is in the first storage slot, whatever the call is. */
const ARCHIVE_BYTECODE = '0x5f545f5260205ff3';

describe('pending proposals', () => {
  const rollup = EthAddress.random();
  const committee = times(4, () => Secp256k1Signer.random());

  let anvil: Anvil;
  let rpcUrl: string;
  let cheatCodes: EthCheatCodes;
  let proposer: PrivateKeyAccount;
  let checkpoint: Checkpoint;
  let watcher: PendingProposalWatcher;
  let found: (Hex | undefined)[];
  let getCommittee: EpochCache['getCommitteeForEpoch'];
  /** What the L1 node answers instead of the truth, by method. */
  let lies: { [method: string]: ((answer: unknown) => unknown) | undefined };
  let requests: string[];
  let unanswered: number;

  beforeAll(async () => {
    ({ anvil, rpcUrl } = await startAnvil({ l1BlockTime: 3600 }));
    cheatCodes = new EthCheatCodes([rpcUrl], new DateProvider());
    await cheatCodes.etch(rollup, ARCHIVE_BYTECODE);
  });

  afterAll(() => anvil.stop());

  beforeEach(async () => {
    [lies, requests, found, unanswered] = [{}, [], [], 0];
    getCommittee = () =>
      Promise.resolve({
        state: 'members',
        committee: committee.map(({ address }) => address),
        epoch: EpochNumber(0),
        seed: 0n,
        isEscapeHatchOpen: false,
      });
    await useNewProposer();
    checkpoint = await Checkpoint.random(CheckpointNumber(7), { feeAssetPriceModifier: -30n });
    await setParent(checkpoint.header.lastArchiveRoot);
    watcher = makeWatcher();
  });

  afterEach(async () => {
    await watcher.stop();
    // Those of other tests would fill the pending block with their blobs.
    await cheatCodes.rpcCall('anvil_dropAllTransactions', []);
  });

  const useNewProposer = async () => {
    proposer = privateKeyToAccount(generatePrivateKey());
    await cheatCodes.setBalance(proposer.address, 10n ** 20n);
  };

  const setParent = (archive: Fr) => cheatCodes.store(rollup, 0n, archive.toBigInt());

  const makeWatcher = () => {
    const { transport: l1 } = createPendingProposalClient({ l1RpcUrls: [rpcUrl], l1ChainId: foundry.id });
    const transport = custom(
      {
        request: async (args: { method: string; params?: unknown }) => {
          requests.push(args.method);
          unanswered++;
          try {
            const answer: unknown = await l1.request(args);
            const lie = lies[args.method];
            return lie ? await lie(answer) : answer;
          } finally {
            unanswered--;
          }
        },
      },
      { retryCount: 0 },
    );
    const client = createPublicClient({ chain: foundry, transport });
    return new PendingProposalWatcher(checkpoint, {
      client,
      rollup,
      l1ChainId: foundry.id,
      epochDuration: 32,
      epochCache: { getCommitteeForEpoch: epoch => getCommittee(epoch) },
      onChange: proposal => found.push(proposal?.hash),
      pollIntervalMs: 20,
    });
  };

  const attest = (attested: Checkpoint, signers: Secp256k1Signer[]) => {
    const signatureContext = { chainId: foundry.id, rollupAddress: rollup };
    const digest = computeCheckpointPayloadDigest({
      header: attested.header,
      archiveRoot: attested.archive.root,
      feeAssetPriceModifier: attested.feeAssetPriceModifier,
      signatureContext,
    });
    const attestations = committee.map(signer =>
      signers.includes(signer)
        ? new CommitteeAttestation(signer.address, signer.sign(digest))
        : CommitteeAttestation.fromAddress(signer.address),
    );
    return new CommitteeAttestationsAndSigners(attestations, signatureContext).getPackedAttestations();
  };

  type ProposalOptions = {
    of?: Checkpoint;
    archive?: Fr;
    signers?: Secp256k1Signer[];
    blobsOf?: Checkpoint;
    fee?: bigint;
    chainId?: number;
    header?: ViemHeader;
    wrap?: (data: Hex) => { to: Hex; data: Hex };
  };

  const encodePropose = async ({
    of = checkpoint,
    archive = of.archive.root,
    header = of.header.toViem(),
    signers = committee,
  }: ProposalOptions) =>
    encodeFunctionData({
      abi: RollupAbi,
      functionName: 'propose',
      args: [
        {
          header,
          archive: archive.toString(),
          oracleInput: { feeAssetPriceModifier: of.feeAssetPriceModifier },
          bucketHint: 0n,
        },
        attest(of, signers),
        signers.map(({ address }) => address.toString()),
        committee[0].sign(computeCheckpointPayloadDigestOf(of)).toViemSignature(),
        getPrefixedEthBlobCommitments(await getBlobsPerL1Block(of.toBlobFields())),
      ],
    });

  const computeCheckpointPayloadDigestOf = ({ header, archive, feeAssetPriceModifier }: Checkpoint) =>
    computeCheckpointPayloadDigest({
      header,
      archiveRoot: archive.root,
      feeAssetPriceModifier,
      signatureContext: { chainId: foundry.id, rollupAddress: rollup },
    });

  /** Signs a proposal as a sequencer does. */
  const signProposal = async (options: ProposalOptions = {}) => {
    const { of = checkpoint, blobsOf = of, fee = 10n ** 10n, chainId = foundry.id } = options;
    const data = await encodePropose(options);
    const serializedTransaction = await proposer.signTransaction(
      {
        type: 'eip4844',
        chainId,
        nonce: 0,
        gas: 3_000_000n,
        maxFeePerGas: 10n * fee,
        maxPriorityFeePerGas: fee,
        maxFeePerBlobGas: fee,
        blobs: (await getBlobsPerL1Block(blobsOf.toBlobFields())).map(blob => blob.data),
        kzg: Blob.getViemKzgInstance(),
        ...(options.wrap?.(data) ?? { to: rollup.toString(), data }),
      },
      { serializer: serializeSignedTransaction },
    );
    return { hash: computeSignedTransactionHash(serializedTransaction), serializedTransaction };
  };

  const send = async (options?: ProposalOptions) => {
    const signed = await signProposal(options);
    await cheatCodes.rpcCall('eth_sendRawTransaction', [signed.serializedTransaction]);
    return signed;
  };

  const waitForProposal = (hash?: Hex): Promise<PendingProposal> =>
    retryFastUntil(() => {
      const proposal = watcher.getProposal();
      return proposal && (!hash || proposal.hash === hash) ? proposal : undefined;
    }, 'the proposal');

  const wrapIn =
    (...others: { target: Hex; callData: Hex }[]) =>
    (data: Hex) => ({
      to: MULTI_CALL_3_ADDRESS,
      data: encodeFunctionData({
        abi: multicall3Abi,
        functionName: 'aggregate3',
        args: [
          [...others, { target: rollup.toString(), callData: data }].map(call => ({ ...call, allowFailure: true })),
        ],
      }),
    });

  it('finds one that arrives later, with the bytes that its sender signed and its attestations', async () => {
    watcher.start();
    await expect(watcher.refresh()).resolves.toBeUndefined();
    const signed = await send();
    await expect(waitForProposal()).resolves.toEqual({
      ...signed,
      sender: EthAddress.fromString(proposer.address),
      nonce: 0,
      maxFeePerGas: 10n ** 11n,
      maxPriorityFeePerGas: 10n ** 10n,
      call: expect.objectContaining({ to: rollup.toString(), gasLimit: 3_000_000n }),
      attestations: attest(checkpoint, committee),
      feeAssetPriceModifier: -30n,
    });
    await expect(watcher.refresh()).resolves.toMatchObject({ hash: signed.hash });
  });

  it('finds one that goes in a Multicall3 with other calls', async () => {
    const { hash } = await send({ wrap: wrapIn({ target: EthAddress.random().toString(), callData: '0x12345678' }) });
    watcher.start();
    await expect(watcher.refresh()).resolves.toMatchObject({ hash });
  });

  it('takes the one that replaces it, and has none once it is mined', async () => {
    const first = await send();
    watcher.start();
    await waitForProposal();
    const second = await send({ fee: 3n * 10n ** 10n });
    await waitForProposal(second.hash);
    await cheatCodes.mine();
    await expect(watcher.refresh()).resolves.toBeUndefined();
    expect(found).toEqual([first.hash, second.hash, undefined]);
  });

  it('has none while L1 has another parent', async () => {
    const { hash } = await send();
    watcher.start();
    await waitForProposal();
    await setParent(Fr.random());
    await expect(watcher.refresh()).resolves.toBeUndefined();
    await setParent(checkpoint.header.lastArchiveRoot);
    await expect(watcher.refresh()).resolves.toMatchObject({ hash });
  });

  it('sends no requests before it starts, nor after it stops', async () => {
    await send();
    expect(requests).toEqual([]);
    watcher.start();
    await waitForProposal();
    await watcher.stop();
    requests = [];
    await expect(watcher.refresh()).resolves.toBeUndefined();
    expect(watcher.getProposal()).toBeUndefined();
    expect(requests).toEqual([]);
  });

  it('leaves no request without an answer when it stops, also if another one failed', async () => {
    lies['eth_getBlockByNumber'] = () => {
      throw new Error('Not supported');
    };
    lies['eth_call'] = answer => sleep(300, answer);
    watcher.start();
    await retryFastUntil(() => requests.includes('eth_call'), 'a request');
    await watcher.stop();
    expect(unanswered).toEqual(0);
  });

  describe('does not take', () => {
    const expectNone = async () => {
      watcher.start();
      await expect(watcher.refresh()).resolves.toBeUndefined();
      expect(found).toEqual([]);
    };

    const expectNoneAfterReadingIt = async () => {
      await expectNone();
      expect(requests).toContain('eth_getRawTransactionByHash');
    };

    it('the one of another checkpoint', async () => {
      await send({ of: await Checkpoint.random(CheckpointNumber(7)) });
      await expectNone();
    });

    it('one with the archive of the checkpoint and another header', async () => {
      await send({ of: await Checkpoint.random(CheckpointNumber(7)), archive: checkpoint.archive.root });
      await expectNoneAfterReadingIt();
    });

    it('one with other blobs', async () => {
      await send({ blobsOf: await Checkpoint.random(CheckpointNumber(7)) });
      await expectNoneAfterReadingIt();
    });

    it('one that too few of the committee signed', async () => {
      await send({ signers: committee.slice(0, 2) });
      await expectNoneAfterReadingIt();
    });

    it('one that proposes twice, or in a wrapper that is not known', async () => {
      const callData = await encodePropose({});
      await send({ wrap: wrapIn({ target: rollup.toString(), callData }) });
      await expectNoneAfterReadingIt();
      await useNewProposer();
      await send({ wrap: data => ({ to: EthAddress.random().toString(), data }) });
      await expectNone();
    });
  });

  it('finds one behind others whose header has values that the node cannot read', async () => {
    const header = { ...checkpoint.header.toViem(), blockHeadersHash: toHex(2n ** 256n - 1n) };
    // With higher fees, so that they are first in the block.
    await timesAsync(3, async () => {
      await useNewProposer();
      await send({ header, fee: 5n * 10n ** 10n });
    });
    await useNewProposer();
    const { hash } = await send();
    watcher.start();
    await waitForProposal(hash);
    expect(found).toEqual([hash]);
  });

  it('reads one again if it did not know the committee', async () => {
    const getActualCommittee = getCommittee;
    getCommittee = () => Promise.reject(new Error('L1 is down'));
    const { hash } = await send();
    watcher.start();
    await expect(watcher.refresh()).resolves.toBeUndefined();
    getCommittee = getActualCommittee;
    await waitForProposal(hash);
  });

  describe('with an L1 node that does not give all of it', () => {
    const expectNone = async () => {
      const { hash } = await send();
      watcher.start();
      await expect(watcher.refresh()).resolves.toBeUndefined();
      expect(found).toEqual([]);
      return hash;
    };

    it('has none without the transaction in the pending block, until it is there', async () => {
      lies['eth_getBlockByNumber'] = block => Object.assign({}, block, { transactions: [] });
      const hash = await expectNone();
      lies = {};
      await expect(watcher.refresh()).resolves.toMatchObject({ hash });
    });

    it('has none without the signed bytes, until it gives them', async () => {
      lies['eth_getRawTransactionByHash'] = () => null;
      const hash = await expectNone();
      lies = {};
      await expect(watcher.refresh()).resolves.toMatchObject({ hash });
    });

    it.each<[string, (raw: Hex, other: Hex) => unknown]>([
      ['the bytes of another transaction', (_, other) => other],
      ['bytes that are not a transaction', () => '0x03c0'],
      ['bytes with a blob changed', raw => `${raw.slice(0, -4002)}ff${raw.slice(-4000)}`],
      ['something else', () => ({ raw: 1 })],
    ])('has none with %s', async (_, lie) => {
      const other = await signProposal({ fee: 1n });
      let hasLied = false;
      lies['eth_getRawTransactionByHash'] = raw => {
        if (!isHex(raw)) {
          return raw;
        }
        const answer = lie(raw, other.serializedTransaction);
        hasLied = answer !== raw;
        return answer;
      };
      await expectNone();
      expect(hasLied).toBe(true);
    });

    it('has none if the node gives an error, and goes on', async () => {
      lies['eth_getBlockByNumber'] = () => {
        throw new Error('Not supported');
      };
      const hash = await expectNone();
      lies = {};
      await expect(watcher.refresh()).resolves.toMatchObject({ hash });
    });
  });

  describe('client', () => {
    let server: Server;
    let answer: string | undefined;

    beforeEach(async () => {
      answer = undefined;
      server = createServer((_, response) => answer !== undefined && response.end(answer));
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    });

    afterEach(() => {
      server.closeAllConnections();
      server.close();
    });

    it('gives up on a node that is slow or answers too much', async () => {
      const { port } = server.address() as AddressInfo;
      const client = createPendingProposalClient(
        { l1RpcUrls: [`http://127.0.0.1:${port}`], l1ChainId: foundry.id },
        { timeoutMs: 200, maxAnswerBytes: 1000 },
      );
      await expect(client.getBlockNumber()).rejects.toThrow(/took too long/);
      const makeAnswer = (padding: number) =>
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: toHex(5), padding: bytesToHex(new Uint8Array(padding)) });
      answer = makeAnswer(1000);
      await expect(client.getBlockNumber({ cacheTime: 0 })).rejects.toThrow();
      answer = makeAnswer(10);
      await expect(client.getBlockNumber({ cacheTime: 0 })).resolves.toEqual(5n);
    });
  });
});
