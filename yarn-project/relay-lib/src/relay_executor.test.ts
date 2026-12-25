import { type Anvil, startAnvil } from '@aztec-labs/ethereum/test';
import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { bufferToHex } from '@aztec-labs/foundation/string';
import {
  RelayExecutorAbi,
  RelayExecutorBytecode,
  RelayRollupMockAbi,
  RelayRollupMockBytecode,
  RelayTargetMockAbi,
  RelayTargetMockBytecode,
} from '@aztec-labs/l1-contracts.js';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { Buffer } from 'buffer';
import {
  type Abi,
  type Hex,
  concatHex,
  createWalletClient,
  getAddress,
  http,
  numberToHex,
  parseEventLogs,
  parseGwei,
  publicActions,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { RELAY_EXECUTOR_ABI, RELAY_EXECUTOR_METADATA_ABI } from './abi.js';
import { type RelayDeployment, computeRelayDomain, computeRelayRequestId } from './commitments.js';
import { type RelayCore, type RelayTerms, packRelayTerms } from './core.js';
import { type RelayerInputs, buildRelayCall, encodeExecuteCalldata } from './executor.js';
import { RelayFlag } from './flags.js';
import { computeGasPayment, computeMaxOverheadGas, computeMaxTotalGasLimit, computeRequiredGasLimit } from './gas.js';
import { type ExecutionPayload, RelayPayloadType, computePayloadHash } from './payload.js';
import { assembleTargetArgs } from './target_args.js';
import type { OutboxWitness } from './witness.js';

const PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ROLLUP_VERSION = 6n;
/** 1 AZTEC = 0.00001 ETH, with 12 decimals. */
const ETH_PER_FEE_ASSET = 10_000_000n;
const TARGET_GAS = 200_000;
const SELECTOR = 0x11223344;

const makeWitness = (seed: number, pathLength: number): OutboxWitness => ({
  epoch: BigInt(seed),
  numCheckpointsInEpoch: 32n,
  leafIndex: 2n ** BigInt(pathLength) - 1n,
  path: times(pathLength, i => numberToHex(seed * 100 + i, { size: 32 })),
});

const vanilla = { payloadType: RelayPayloadType.VANILLA, handlerData: Buffer.alloc(0) };
const plainHttp = { payloadType: RelayPayloadType.PLAIN_HTTP, handlerData: Buffer.from('https://example.org/q') };

type ExecutionCase = Pick<ExecutionPayload, 'payloadType' | 'handlerData' | 'flags'> & RelayerInputs;

const cases: [string, ExecutionCase][] = [
  ['nothing appended', { ...vanilla, flags: 0, witnesses: [] }],
  ['two witnesses', { ...vanilla, flags: RelayFlag.WITNESSES, witnesses: [makeWitness(1, 5), makeWitness(2, 28)] }],
  [
    'resolved arguments',
    { ...plainHttp, flags: RelayFlag.RESOLVED_ARGS, witnesses: [], relayerResolvedArgs: Buffer.from('a signature') },
  ],
  [
    'witnesses, resolved arguments and context',
    {
      ...plainHttp,
      flags: RelayFlag.WITNESSES | RelayFlag.RESOLVED_ARGS | RelayFlag.EXPOSE_CONTEXT,
      witnesses: [makeWitness(3, 17)],
      relayerResolvedArgs: Buffer.from('a signature'),
    },
  ],
];

describe.each(['prague', 'amsterdam'])('relay executor with the rules of %s', hardfork => {
  const account = privateKeyToAccount(PRIVATE_KEY);
  const payee = EthAddress.fromNumber(0xb0b);
  let anvil: Anvil;
  let client: ReturnType<typeof createClient>;
  let deployment: RelayDeployment;
  let executor: Hex;
  let target: Hex;

  const createClient = (url: string) =>
    createWalletClient({ account, chain: foundry, transport: http(url), pollingInterval: 50 }).extend(publicActions);

  const deploy = async (abi: Abi, bytecode: Hex, args: unknown[] = []): Promise<Hex> => {
    const hash = await client.deployContract({ abi, bytecode, args });
    const { contractAddress } = await client.waitForTransactionReceipt({ hash });
    return contractAddress!;
  };

  beforeAll(async () => {
    const started = await startAnvil({ port: 0, hardfork });
    anvil = started.anvil;
    client = createClient(started.rpcUrl);

    deployment = {
      l1ChainId: foundry.id,
      rollupVersion: Number(ROLLUP_VERSION),
      ledger: AztecAddress.fromBigIntUnsafe(Fr.MODULUS - 2n),
      vault: EthAddress.fromNumber(0xfa17),
    };
    const rollup = await deploy(RelayRollupMockAbi, RelayRollupMockBytecode, [ROLLUP_VERSION, ETH_PER_FEE_ASSET]);
    target = await deploy(RelayTargetMockAbi, RelayTargetMockBytecode);
    executor = await deploy(RelayExecutorAbi, RelayExecutorBytecode, [
      rollup,
      deployment.ledger.toString(),
      deployment.vault.toString(),
      0,
    ]);
  });

  afterAll(async () => {
    await anvil?.stop();
  });

  it('has the domain that the codec computes', async () => {
    const domain = await client.readContract({
      address: executor,
      abi: RELAY_EXECUTOR_METADATA_ABI,
      functionName: 'DOMAIN',
    });
    expect(domain).toEqual(computeRelayDomain(deployment).toString());
  });

  it.each(cases)(
    'executes the calldata of the codec with %s',
    async (_name, { witnesses, relayerResolvedArgs, ...rest }) => {
      const fixedArgs = Buffer.alloc(64, 7);
      const payload: ExecutionPayload = {
        ...rest,
        target: EthAddress.fromString(target),
        selector: SELECTOR,
        fixedArgs,
        messages: witnesses.map((_, i) => ({ hash: new Fr(i + 1) })),
      };
      const maxArgsLen = 4096;
      const params = {
        maxArgsLen,
        fixedArgsLength: fixedArgs.length,
        flags: payload.flags,
        messageCount: witnesses.length,
      };
      const { timestamp } = await client.getBlock();
      const terms: RelayTerms = {
        maxTotalGasLimit: computeMaxTotalGasLimit(params, TARGET_GAS),
        maxArgsLen,
        maxAztecPerGas: 10n ** 18n,
        maxPriorityAztecPerGas: 1n,
        executionAuthorityId: 0,
        relayTip: 1n,
        deadline: timestamp + 3600n,
        latencyTip: 0n,
        latencyDeadline: 0n,
      };
      const core: RelayCore = {
        app: AztecAddress.fromBigIntUnsafe(Fr.MODULUS - 1n),
        salt: new Fr(5),
        payloadHash: computePayloadHash(payload),
        ...packRelayTerms(terms),
      };

      const overhead = await client.readContract({
        address: executor,
        abi: RELAY_EXECUTOR_METADATA_ABI,
        functionName: 'getMaxOverheadGas',
        args: [maxArgsLen, fixedArgs.length, payload.flags, witnesses.length],
      });
      expect(overhead).toEqual(computeMaxOverheadGas(params));

      const data = encodeExecuteCalldata(buildRelayCall(core, payload, { witnesses, relayerResolvedArgs }), payee);
      const hash = await client.sendTransaction({
        to: executor,
        data,
        gas: computeRequiredGasLimit(params, terms.maxTotalGasLimit),
        maxFeePerGas: parseGwei('10'),
        maxPriorityFeePerGas: parseGwei('1'),
      });
      const receipt = await client.waitForTransactionReceipt({ hash });
      expect(receipt.status).toEqual('success');

      const [called] = parseEventLogs({ abi: RelayTargetMockAbi, logs: receipt.logs });
      const appended = { witnesses, relayerResolvedArgs: relayerResolvedArgs ?? Buffer.alloc(0) };
      const targetArgs = assembleTargetArgs(payload.flags, fixedArgs, appended, maxArgsLen);
      expect(called.args.data).toEqual(concatHex([numberToHex(SELECTOR, { size: 4 }), bufferToHex(targetArgs)]));

      const requestId = computeRelayRequestId(core, deployment).toString();
      const [executed] = parseEventLogs({ abi: RELAY_EXECUTOR_ABI, logs: receipt.logs });
      const { reimbursableGas } = executed.args;
      const { baseFeePerGas } = await client.getBlock({ blockNumber: receipt.blockNumber });
      const gasPayment = computeGasPayment({
        reimbursableGas,
        gasPrice: receipt.effectiveGasPrice,
        baseFee: baseFeePerGas!,
        ethPerFeeAsset: ETH_PER_FEE_ASSET,
        ...terms,
      });
      expect(executed.args).toEqual({
        requestId,
        app: core.app.toString(),
        submitter: account.address,
        payee: getAddress(payee.toString()),
        reimbursableGas,
        gasPayment,
      });
      const stored = await client.readContract({
        address: executor,
        abi: RELAY_EXECUTOR_ABI,
        functionName: 'getReceipt',
        args: [requestId],
      });
      expect(stored).toEqual([getAddress(payee.toString()), gasPayment]);
    },
  );
});
