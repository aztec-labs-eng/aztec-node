// Writes the interoperability fixtures of the port with the original code. The README says how to run it.
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [oxideDir, outputDir = join(dirname(fileURLToPath(import.meta.url)), '../..')] = process.argv.slice(2);
if (!oxideDir) {
  throw new Error('Usage: node generate_fixtures.mjs <yarn-project of a built Oxide checkout> [<yarn-project here>]');
}
const oxideRequire = createRequire(join(oxideDir, 'index.js'));
const load = specifier => import(pathToFileURL(oxideRequire.resolve(specifier)).href);

const { ARCHIVE_HEIGHT, DomainSeparator, L1_TO_L2_MSG_TREE_HEIGHT } = await load('@aztec-labs/constants');
const { Buffer32 } = await load('@aztec-labs/foundation/buffer');
const { sha256ToField } = await load('@aztec-labs/foundation/crypto/sha256');
const { Fr } = await load('@aztec-labs/foundation/curves/bn254');
const { EthAddress } = await load('@aztec-labs/foundation/eth-address');
const { AztecAddress } = await load('@aztec-labs/stdlib/aztec-address');
const { Body, L2Block } = await load('@aztec-labs/stdlib/block');
const { PrivateLog } = await load('@aztec-labs/stdlib/logs');
const { computeL2ToL1MembershipWitnessFromMessagesInEpoch } = await load('@aztec-labs/stdlib/messaging');
const { AppendOnlyTreeSnapshot } = await load('@aztec-labs/stdlib/trees');
const { BlockHeader, GlobalVariables, StateReference, TxEffect, TxHash } = await load('@aztec-labs/stdlib/tx');
const { encodeAbiParameters, encodeFunctionData, parseAbi } = await load('viem');

const { buildWithdrawalFinalizationCalldata } = await load('@oxide/oxide-client/atlatl/withdrawal_finalization.js');
const codec = await load('@oxide/oxide-lib/codec.js');
const { computeSiloedDaTag } = await load('@oxide/oxide-lib/da_extractors.js');
const { P256PublicKey } = await load('@oxide/oxide-lib/encryption.js');
const { frame } = await load('@oxide/oxide-lib/framing.js');
const { computeSignerRegistrationMessageHash, computeWithdrawMessageHash } = await load('@oxide/oxide-lib/hash.js');
const constants = await load('@oxide/oxide-lib/oxide_constants.gen.js');
const { SparseTree } = await load('@oxide/oxide-lib/testing/sparse_tree.js');
const { PortalLink, TEEMetadata } = await load('@oxide/oxide-lib/types.js');
const { decodeFinalizationData, encodeFinalizationData, toOutboxWithdrawal } = await load(
  '@oxide/oxide-lib/withdrawal_finalization_data.js',
);
const { buildWithdrawalOperationDigest } = await load('@oxide/tee-enclave/digest.js');
const { Secp256k1Signer, secpPublicKeyFromPrivateKey } = await load('@oxide/tee-enclave/libsecp256k1_signer.js');
const { EnclaveSession, processFrame } = await load('@oxide/tee-enclave/rpc.js');
const { SignatureBudget } = await load('@oxide/tee-enclave/signature_budget.js');
const { LocalTeeSigner, k1NoteSignatureToRS, k1SignatureToK1NoteSignature } =
  await load('@oxide/tee-enclave/signer.js');

const ADAPTER_ABI = parseAbi([
  'struct WithdrawalInitiation { address portal; address executor; uint128 amount; uint128 proverTip; bytes32 randomness; bytes32 signatureR; bytes32 signatureS; bytes userPayload; bytes relayerPayload; }',
  'struct OutboxWitness { uint256 epoch; uint256 numCheckpointsInEpoch; uint256 leafIndex; bytes32[] path; }',
  'struct RelayInputs { OutboxWitness[] witnesses; bytes relayerResolvedArgs; }',
  'function withdraw(WithdrawalInitiation initiation, RelayInputs inputs) external',
]);

const hex = buffer => `0x${Buffer.from(buffer).toString('hex')}`;
/** A field element that only depends on its label. */
const field = label => sha256ToField([Buffer.from(label)]);

const domain = {
  l1ChainId: 31337n,
  rollupVersion: 6n,
  l1Portal: EthAddress.fromString('0x0f1de00000000000000000000000000000000001'),
  l2Token: AztecAddress.fromStringUnsafe(field('l2 token').toString()),
  teeRegistry: EthAddress.fromString('0x7ee0000000000000000000000000000000000002'),
};

// Only for these fixtures.
const encryptionJwk = {
  kty: 'EC',
  crv: 'P-256',
  d: '5i0ofX4_LMD9z9pVkfBdSRypVhpDUxok5EsLXO0yTPI',
  x: '5z4a34aN2lhz7Gg_p9D-bDspi0CVSUXymdyUbmtGkxE',
  y: 'yfLUoRENoVWGjWp-6T9iCMaexi8QCFmNWQDBRj4H8yE',
};

const enclave = await createEnclave();
const cases = [];
for (const params of [
  {
    name: 'plain',
    amount: 1_000_000_000_000_000_000n,
    proverTip: 0n,
    userPayload: Buffer.from(
      encodeAbiParameters([{ type: 'address' }], ['0x00000000000000000000000000000000000a11ce']).slice(2),
      'hex',
    ),
    relayerPayload: Buffer.alloc(0),
    otherTxs: 0,
    parity: 0,
  },
  {
    name: 'unaligned_payloads',
    amount: 75_000_000n,
    proverTip: 1_250_000n,
    userPayload: Buffer.from('user payload that does not fill its last word'),
    relayerPayload: Buffer.from('for relayers'),
    otherTxs: 4,
    parity: 1,
  },
  {
    name: 'largest_values',
    amount: 2n ** 128n - 1n,
    proverTip: 2n ** 128n - 1n,
    userPayload: Buffer.alloc(0),
    relayerPayload: Buffer.alloc(33, 0xff),
    otherTxs: 1,
    parity: 0,
  },
]) {
  cases.push(await makeCase(params));
}

write('relay-lib/fixtures/v1/oxide_withdrawals.json', {
  schemaVersion: 1,
  description: 'Withdrawals of one Oxide deployment, with the call to its portal that the code of Oxide makes for each',
  deployment: {
    l1ChainId: domain.l1ChainId.toString(),
    rollupVersion: domain.rollupVersion.toString(),
    portal: domain.l1Portal.toString(),
    l2Token: domain.l2Token.toString(),
    teeRegistry: domain.teeRegistry.toString(),
    teePublicKey: { x: enclave.publicKey.x.toString(), y: enclave.publicKey.y.toString() },
  },
  withdrawals: cases.map(({ adapter }) => adapter),
});
write('oxide-relay/fixtures/withdrawals.json', {
  schemaVersion: 1,
  description:
    'Finalizations of the withdrawals in oxide_withdrawals.json of relay-lib, as the code of Oxide makes them',
  deployment: {
    l1ChainId: domain.l1ChainId.toString(),
    rollupVersion: domain.rollupVersion.toString(),
    portal: domain.l1Portal.toString(),
    l2Token: domain.l2Token.toString(),
    teeRegistry: domain.teeRegistry.toString(),
  },
  enclave: {
    signingKey: enclave.material.signingKey.toString(),
    encryptionKey: enclave.encryptionJwk,
    address: enclave.address.toString(),
    registrationLeafIndex: enclave.registrationLeafIndex.toString(),
    attestationRequest: hex(frame(codec.encodeRequest('getAttestation', undefined))),
    attestationResponse: hex(
      frame(await processFrame(enclave.session, Buffer.from(codec.encodeRequest('getAttestation', undefined)))),
    ),
  },
  withdrawals: cases.map(({ finalization }) => finalization),
});

async function createEnclave() {
  const signingKey = Buffer32.fromBuffer(field('signing key').toBuffer());
  const publicKey = secpPublicKeyFromPrivateKey(signingKey);
  const coordinate = name => Buffer32.fromBuffer(Buffer.from(encryptionJwk[name], 'base64url'));
  const encryptionPublicKey = P256PublicKey.fromCoordinates({ x: coordinate('x'), y: coordinate('y') });
  const algorithm = { name: 'ECDH', namedCurve: 'P-256' };
  const privateKey = await crypto.subtle.importKey('jwk', encryptionJwk, algorithm, true, ['deriveBits']);
  const material = {
    signingKey,
    encryptionKeypair: { publicKey: encryptionPublicKey, privateKey },
    attestation: {
      attestation: Buffer.from('not a real document'),
      userData: {
        publicKeyX: publicKey.x,
        publicKeyY: publicKey.y,
        encPubKeyX: encryptionPublicKey.x,
        encPubKeyY: encryptionPublicKey.y,
      },
    },
  };
  const budget = SignatureBudget.create();
  return {
    material,
    encryptionJwk,
    publicKey,
    registrationLeafIndex: 5n,
    address: new Secp256k1Signer(signingKey).address,
    session: new EnclaveSession(material, budget),
    signer: new LocalTeeSigner(signingKey, PortalLink.from(domain), budget),
  };
}

/** Looks for a randomness with which the enclave signs with the parity that the case asks for. */
async function makeCase(params) {
  for (let i = 0; ; i++) {
    const made = await makeWithdrawal(params, i);
    if (made.parity === params.parity) {
      return made;
    }
  }
}

async function makeWithdrawal({ name, amount, proverTip, userPayload, relayerPayload, otherTxs }, attempt) {
  const label = suffix => field(`${name} ${attempt} ${suffix}`);
  const data = {
    executor: EthAddress.fromString('0xe8ec000000000000000000000000000000000003'),
    amount,
    proverTip,
    randomness: label('randomness'),
    userPayload,
  };
  const messageHash = computeWithdrawMessageHash(domain, toOutboxWithdrawal(data));

  // The tree of messages from L1 when the transaction is in a block, and later.
  const registration = computeSignerRegistrationMessageHash(
    domain,
    enclave.publicKey,
    new Fr(enclave.registrationLeafIndex),
  );
  const l1Messages = Array.from({ length: 21 }, (_, i) =>
    BigInt(i) === enclave.registrationLeafIndex ? registration : field(`message ${i}`),
  );
  const oldSize = 11;
  const oldMessages = await SparseTree.build(
    L1_TO_L2_MSG_TREE_HEIGHT,
    l1Messages.slice(0, oldSize),
    DomainSeparator.MERKLE_HASH,
  );
  const newMessages = await SparseTree.build(L1_TO_L2_MSG_TREE_HEIGHT, l1Messages, DomainSeparator.MERKLE_HASH);

  // Blocks 1 to 7. The request is in block 5, and was built on block 3.
  const blockHashes = [label('genesis')];
  const getArchive = () => SparseTree.build(ARCHIVE_HEIGHT, blockHashes, DomainSeparator.MERKLE_HASH);
  const headers = [];
  let txBlock;
  let txHash;
  let withdrawalSignature;
  for (let number = 1; number <= 7; number++) {
    let body = new Body([]);
    if (number === 5) {
      const effect = await makeTx(label, messageHash, await headers[2].hash());
      txHash = effect.txHash;
      withdrawalSignature = effect.withdrawalSignature;
      const others = [];
      for (let i = 0; i < otherTxs; i++) {
        others.push(makeOtherTx(suffix => label(`other ${i} ${suffix}`)));
      }
      body = new Body([...others.slice(0, 2), effect.txEffect, ...others.slice(2)]);
    }
    const header = await makeHeader(number, await getArchive(), body, oldMessages.root, oldSize, label);
    headers.push(header);
    blockHashes.push(new Fr((await header.hash()).toBuffer()));
    if (number === 5) {
      const archive = new AppendOnlyTreeSnapshot((await getArchive()).root, 6);
      txBlock = new L2Block(archive, header, body, 3, 1);
    }
  }
  const archive = await getArchive();
  const checkpointNumber = 4;

  const messages = txBlock.body.txEffects.map(effect => effect.l2ToL1Msgs);
  const txIndexInBlock = txBlock.body.txEffects.findIndex(effect => effect.txHash.equals(txHash));
  const messageIndexInTx = messages[txIndexInBlock].findIndex(message => message.equals(messageHash));
  const epochNumber = 19;
  const messagesInEpoch = [[[[label('first checkpoint')]]], [[[label('first block')]], messages]];
  const outboxWitness = {
    epochNumber,
    numCheckpointsInEpoch: 2,
    ...computeL2ToL1MembershipWitnessFromMessagesInEpoch(
      messagesInEpoch,
      messageHash,
      1,
      1,
      txIndexInBlock,
      messageIndexInTx,
    ),
  };

  const findBlock = hash => blockHashes.findIndex(other => other.toString() === hash.toString());
  const chain = {
    getTxEffect: () =>
      Promise.resolve({ data: txBlock.body.txEffects[txIndexInBlock], txIndexInBlock, l2BlockNumber: 5 }),
    getBlock: () => Promise.resolve(txBlock),
    getBlockData: () => Promise.resolve({ checkpointNumber, header: headers[6] }),
    getBlockHashMembershipWitnessAtArchive: (_, hash) => Promise.resolve(archive.membershipWitness(findBlock(hash))),
    getL2ToL1MembershipWitness: () => Promise.resolve(outboxWitness),
    getL1ToL2MessageMembershipWitness: () =>
      Promise.resolve([
        enclave.registrationLeafIndex,
        oldMessages.siblingPathObject(Number(enclave.registrationLeafIndex)),
      ]),
  };

  // The original client, with an enclave in this process in place of a fleet. It keeps what crosses between them.
  const exchange = {};
  const signer = {
    teeRegistry: domain.teeRegistry,
    async signWithdrawalFinalization(input) {
      const method = 'signWithdrawalFinalization';
      exchange.request = codec.encodeRequest(method, input, PortalLink.from(domain));
      const encryptionKey = enclave.material.encryptionKeypair.publicKey;
      const { body, openResponse } = await codec.sealEncryptedRequest(encryptionKey, method, input, domain);
      const reply = await processFrame(enclave.session, Buffer.from(body));
      const { ciphertext } = await codec.decodeResponseEnvelope(reply);
      const response = (await openResponse(ciphertext)).toString();
      Object.assign(exchange, { sealedRequest: hex(frame(body)), sealedResponse: hex(frame(reply)), response });
      const inner = await codec.decodeResponseEnvelope(response);
      if (inner.kind !== 'plaintext') {
        throw new Error(`The enclave refused the request: ${inner.error}`);
      }
      exchange.output = await codec.parseInnerResult(method, inner.result);
      return exchange.output;
    },
  };
  const portal = {
    address: domain.l1Portal,
    getRollupVersion: () => Promise.resolve(domain.rollupVersion),
    getChainId: () => domain.l1ChainId,
  };
  const finalizationData = decodeFinalizationData(encodeFinalizationData({ ...data, withdrawalSignature }));
  const portalCalldata = await buildWithdrawalFinalizationCalldata(
    { portal, chain, signer, l2Token: domain.l2Token },
    { withdrawal: { txHash, finalizationData }, archiveRoot: archive.root, relayerPayload },
  );

  const { withdrawalId, finalDigest, signature } = exchange.output;
  const parity = signature.v - 27;
  const s = signature.s.toBuffer();
  const compactS = Buffer.from([s[0] | (parity << 7), ...s.subarray(1)]);
  const resolvedArgs = encodeAbiParameters(
    [{ type: 'uint256' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }],
    [BigInt(checkpointNumber), withdrawalId.toString(), signature.r.toString(), hex(compactS)],
  );
  const initiationSignature = k1NoteSignatureToRS(withdrawalSignature);
  const initiation = {
    portal: domain.l1Portal.toString(),
    executor: data.executor.toString(),
    amount: amount.toString(),
    proverTip: proverTip.toString(),
    randomness: data.randomness.toString(),
    signatureR: initiationSignature.r.toString(),
    signatureS: initiationSignature.s.toString(),
    userPayload: hex(userPayload),
    relayerPayload: hex(relayerPayload),
  };
  const witness = {
    epoch: epochNumber.toString(),
    numCheckpointsInEpoch: '2',
    leafIndex: outboxWitness.leafIndex.toString(),
    path: outboxWitness.siblingPath.toFields().map(String),
  };
  const adapterCalldata = encodeFunctionData({
    abi: ADAPTER_ABI,
    args: [
      { ...initiation, amount, proverTip },
      {
        witnesses: [
          {
            epoch: BigInt(epochNumber),
            numCheckpointsInEpoch: 2n,
            leafIndex: outboxWitness.leafIndex,
            path: witness.path,
          },
        ],
        relayerResolvedArgs: resolvedArgs,
      },
    ],
  });

  const lastLeaf = oldSize - 1;
  return {
    parity,
    adapter: {
      name,
      initiation,
      witness,
      outboxRoot: outboxWitness.root.toString(),
      finalization: {
        archiveRoot: archive.root.toString(),
        checkpointNumber: checkpointNumber.toString(),
        messageHash: messageHash.toString(),
        withdrawalId: withdrawalId.toString(),
        digest: finalDigest.toString(),
        signature: signature.toString(),
      },
      expected: { resolvedArgs, adapterCalldata, portalCalldata },
    },
    finalization: {
      name,
      txHash: txHash.toString(),
      messageHash: messageHash.toString(),
      finalizationData: hex(encodeFinalizationData(finalizationData)),
      block: hex(txBlock.toBuffer()),
      txIndexInBlock,
      archive: { root: archive.root.toString(), checkpointNumber },
      archiveWitnesses: Object.fromEntries(
        [3, 5].map(number => [blockHashes[number].toString(), hex(archive.membershipWitness(number).toBuffer())]),
      ),
      registration: {
        messageHash: registration.toString(),
        path: oldMessages.siblingPath(Number(enclave.registrationLeafIndex)).map(String),
        later: {
          path: newMessages.siblingPath(Number(enclave.registrationLeafIndex)).map(String),
          lastLeaf: {
            index: lastLeaf,
            hash: l1Messages[lastLeaf].toString(),
            path: newMessages.siblingPath(lastLeaf).map(String),
          },
        },
      },
      expected: {
        request: exchange.request,
        sealedRequest: exchange.sealedRequest,
        sealedResponse: exchange.sealedResponse,
        response: exchange.response,
      },
    },
  };
}

/** The transaction of a withdrawal, with what the L2 token publishes for the enclave. */
async function makeTx(label, messageHash, anchorBlockHash) {
  const requiredNullifiers = [label('nullifier 0'), label('nullifier 1')];
  const siloedNoteHashes = [label('note 0')];
  const withdrawalMessageHashes = [messageHash];
  const digest = await buildWithdrawalOperationDigest({
    anchorBlockHash,
    tokenAddress: domain.l2Token,
    l1Portal: domain.l1Portal,
    teeRegistry: domain.teeRegistry,
    requiredNullifiers,
    siloedNoteHashes,
    withdrawalMessageHashes,
    messageHash,
  });
  const withdrawalSignature = k1SignatureToK1NoteSignature(
    new Secp256k1Signer(enclave.material.signingKey).sign(Buffer32.fromBuffer(digest.toBuffer())),
  );
  const metadata = TEEMetadata.fromPublicKey(enclave.publicKey, anchorBlockHash, new Fr(enclave.registrationLeafIndex));
  const logs = [];
  for (const [tag, fields] of [
    [constants.TEE_NOTES_DA_TAG, siloedNoteHashes],
    [constants.TEE_REQUIRED_NULLIFIERS_DA_TAG, requiredNullifiers],
    [constants.TEE_METADATA_DA_TAG, metadata.toFields()],
    [constants.TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG, withdrawalMessageHashes],
  ]) {
    logs.push(makeLog([await computeSiloedDaTag(domain.l2Token, tag), ...fields]));
  }
  logs.push(makeLog([label('tag'), label('ciphertext')]));
  const txEffect = TxEffect.empty();
  txEffect.txHash = TxHash.fromField(label('tx'));
  txEffect.transactionFee = new Fr(123456);
  txEffect.noteHashes = [...siloedNoteHashes, label('other note')];
  txEffect.nullifiers = [label('first nullifier'), ...requiredNullifiers];
  // The message to the vault of the relay request goes with the one of the withdrawal.
  txEffect.l2ToL1Msgs = [messageHash, label('payment message')];
  txEffect.privateLogs = logs;
  return { txEffect, txHash: txEffect.txHash, withdrawalSignature };
}

function makeOtherTx(label) {
  const txEffect = TxEffect.empty();
  txEffect.txHash = TxHash.fromField(label('tx'));
  txEffect.nullifiers = [label('nullifier')];
  txEffect.l2ToL1Msgs = [label('message')];
  return txEffect;
}

function makeLog(fields) {
  return new PrivateLog([...fields, ...Array(16 - fields.length).fill(Fr.ZERO)], fields.length);
}

async function makeHeader(number, lastArchive, body, messagesRoot, messagesSize, label) {
  const empty = BlockHeader.empty();
  return BlockHeader.from({
    lastArchive: new AppendOnlyTreeSnapshot(lastArchive.root, number),
    state: new StateReference(new AppendOnlyTreeSnapshot(messagesRoot, messagesSize), empty.state.partial),
    spongeBlobHash: label(`sponge ${number}`),
    txEffectsTreeRoot: await body.computeTxEffectsTreeRoot(),
    globalVariables: GlobalVariables.from({
      ...GlobalVariables.empty(),
      chainId: new Fr(domain.l1ChainId),
      version: new Fr(domain.rollupVersion),
      blockNumber: number,
      slotNumber: 600 + number,
      timestamp: BigInt(1_800_000_000 + number * 72),
    }),
    totalFees: Fr.ZERO,
    totalManaUsed: Fr.ZERO,
  });
}

function write(path, content) {
  const file = join(outputDir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(content, null, 2)}\n`);
}
