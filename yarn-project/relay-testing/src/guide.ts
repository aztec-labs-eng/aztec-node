import type { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { NO_WAIT } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { AztecNode } from '@aztec-labs/aztec.js/node';
import type { Wallet } from '@aztec-labs/aztec.js/wallet';
import { SweepAppContract } from '@aztec-labs/noir-test-contracts.js/SweepApp';
import { type FundsRecovery, RelayClient, type RelayL1Wallet } from '@aztec-labs/relay-client';
import {
  type ExecutionTerms,
  type RelayLimits,
  type RelayRequestContext,
  type RelayRequestRecord,
  assertWithdrawal,
  buildRetryRequest,
  buildVanillaRequest,
  computeMaxCost,
  createRelayWithdrawalRecord,
  parseRelayManifest,
  parseRelayRequestRecord,
  parseRelayWithdrawalRecord,
  serializeRelayDepositRecord,
  serializeRelayRequestRecord,
  serializeRelayWithdrawalRecord,
} from '@aztec-labs/relay-lib';
import { encodeFunctionData, parseAbi } from 'viem';

// The TypeScript of the guide for app developers, in `relayer/docs`. A test compares the two.

export async function connect(
  node: AztecNode,
  l1Client: RelayL1Wallet,
  wallet: Wallet,
  manifestJson: string,
  appAddress: AztecAddress,
) {
  const manifest = await parseRelayManifest(manifestJson);
  const relay = await RelayClient.create({ node, l1Client, wallet, manifest });
  const app = SweepAppContract.at(appAddress, wallet);
  return { relay, app };
}

type App = Awaited<ReturnType<typeof connect>>;

export async function fund(
  { relay, app }: App,
  from: AztecAddress,
  amount: bigint,
  save: (json: string) => Promise<void>,
) {
  const result = await relay.fundApp(app.address, amount, {
    from,
    save: record => save(serializeRelayDepositRecord(record)),
  });
  if (result.status !== 'delivered') {
    throw new Error(`The deposit is ${result.status}. Resume it from its record.`);
  }
  return { balance: result.balance, isFinal: result.isFinal };
}

export async function requestSweep(
  { relay, app }: App,
  owner: AztecAddress,
  sweep: EthAddress,
  runId: Fr,
  minimum: bigint,
  budget: bigint,
  save: (id: string, json: string) => Promise<void>,
) {
  const calldata = encodeFunctionData({
    abi: parseAbi(['function sweep(bytes32 runId, uint256 minimum)']),
    functionName: 'sweep',
    args: [runId.toString(), minimum],
  });
  const request = await relay.buildVanillaRequest(
    app.address,
    { target: sweep, calldata },
    { targetGas: 350_000, validForS: 3_600, maxCost: budget },
  );
  const { id, salt, noirTerms, costs } = request;
  const call = app.methods.request_sweep(noirTerms, salt, runId, minimum);
  const record = await relay.sendRequest(request, call, {
    from: owner,
    save: draftOrRecord => save(id.toString(), serializeRelayRequestRecord(draftOrRecord)),
  });
  return { record, costs };
}

export async function follow(
  { relay }: App,
  record: RelayRequestRecord,
  save: (id: string, json: string) => Promise<void>,
) {
  const result = await relay.waitForExecution(record, { timeoutS: 1_800 });
  await save(result.status.requestId.toString(), serializeRelayRequestRecord(result.record));
  return result;
}

export async function quoteSponsoredSweep({ relay }: App, limits: RelayLimits, maxCost: bigint) {
  const call = { targetGas: 350_000, fixedArgsLength: 64, validForS: 3_600 };
  const { offer, costs, exceeded } = await relay.quoteExecution({ ...call, limits, maxCost });
  return { offer, costs, isSponsored: exceeded.length === 0 };
}

export function buildExit(
  context: RelayRequestContext,
  portal: EthAddress,
  amount: bigint,
  messageHash: Fr,
  terms: ExecutionTerms,
) {
  const calldata = encodeFunctionData({
    abi: parseAbi([
      'struct OutboxWitness { uint256 epoch; uint256 numCheckpointsInEpoch; uint256 leafIndex; bytes32[] path; }',
      'function exit(bytes32 salt, uint256 amount, OutboxWitness[] witnesses)',
    ]),
    functionName: 'exit',
    args: [context.salt.toString(), amount, []],
  });
  return buildVanillaRequest(context, { target: portal, calldata, messages: [{ hash: messageHash }] }, terms);
}

type Offer = {
  maxAztecPerGas: bigint;
  maxPriorityAztecPerGas: bigint;
  relayTip: bigint;
  budget: bigint;
};

export function retryExit(originalExitJson: string, anchorTimestamp: bigint, offer: Offer) {
  const record = parseRelayRequestRecord(originalExitJson);
  const retry = buildRetryRequest(
    record,
    { salt: Fr.random(), anchorTimestamp },
    {
      targetGas: 400_000,
      maxAztecPerGas: offer.maxAztecPerGas,
      maxPriorityAztecPerGas: offer.maxPriorityAztecPerGas,
      relayTip: offer.relayTip,
      deadline: anchorTimestamp + 86_400n,
    },
  );
  if (computeMaxCost(retry.terms).total > offer.budget) {
    throw new Error('Over budget');
  }
  return retry;
}

export async function recover(
  { relay, app }: App,
  from: AztecAddress,
  savedRequests: string[],
  confirm: (preview: FundsRecovery) => Promise<boolean>,
) {
  const requests = savedRequests.map(parseRelayRequestRecord);
  const preview = await relay.recoverFunds(app.address, { requests, dryRun: true });
  if (await confirm(preview)) {
    return relay.recoverFunds(app.address, { requests, from });
  }
}

export async function withdraw(
  { relay: { deployment }, app }: App,
  owner: AztecAddress,
  recovery: EthAddress,
  amount: bigint,
  salt: Fr,
) {
  const withdrawal = { app: app.address, salt, amount, recipient: recovery };
  assertWithdrawal(withdrawal, deployment);
  const { txHash } = await app.methods.withdraw(salt, amount).send({ from: owner, wait: NO_WAIT });
  return serializeRelayWithdrawalRecord(createRelayWithdrawalRecord(deployment, withdrawal, txHash));
}

export function finalize({ relay }: App, json: string) {
  return relay.finalizeWithdrawal(parseRelayWithdrawalRecord(json));
}
