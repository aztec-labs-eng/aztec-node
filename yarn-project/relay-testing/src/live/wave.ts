import { jsonStringify } from '@aztec-labs/foundation/json-rpc';

import { LiveTestError } from './errors.js';
import { type LiveRunOptions, createRun, getRequestOperation, sendRequest } from './requests.js';
import type { LiveOperators, LiveRun } from './run.js';
import type { LiveSession } from './session.js';

const short = 20 * 60;
const normal = 120 * 60;
const cases = {
  unlisted: { scenario: 'expiry', windowS: short },
  'unlisted-host': { scenario: 'resolver', app: 'unlisted-host', windowS: short },
  'only-b': { scenario: 'exit', app: 'combined' },
  'unlisted-tip': { scenario: 'proof', app: 'unlisted', tipped: true },
  'wrong-answer': { scenario: 'http', serverScenario: 'wrong-answer', windowS: short },
  unfunded: { scenario: 'expiry', app: 'vanilla', windowS: short },
  vanilla: { scenario: 'vanilla' },
  http: { scenario: 'http' },
  'slow-http': { scenario: 'http', serverScenario: 'delay-3000' },
  'retry-http': { scenario: 'http', serverScenario: 'fail-2' },
  resolver: { scenario: 'resolver' },
  'slow-resolver': { scenario: 'resolver', serverScenario: 'delay-3000' },
  'retry-resolver': { scenario: 'resolver', serverScenario: 'fail-2' },
  'wrong-resolver': { scenario: 'resolver', serverScenario: 'wrong-answer', windowS: short },
  withdrawal: { scenario: 'withdrawal' },
  sweep: { scenario: 'sweep', depositDelayS: 300 },
  exit: { scenario: 'exit' },
  split: { scenario: 'exit', app: 'split', tipped: true },
  combined: { scenario: 'exit', app: 'combined', tipped: true },
  competition: { scenario: 'exit', app: 'competition', tipped: true },
  proof: { scenario: 'proof', tipped: true },
} satisfies Record<string, Omit<LiveRunOptions, 'windowS'> & { windowS?: number; tipped?: boolean }>;

export type WaveOptions = {
  name: string;
  cases: string[];
  operators: LiveOperators;
  latencyTip?: bigint;
  sharedProof?: boolean;
  sendUntil: string;
};

/** Bind every member to the entire ordered plan, including those still to be created after an interruption. */
export function planWave({ name, cases: names, operators, latencyTip, sharedProof, sendUntil }: WaveOptions) {
  const cutoff = Date.parse(sendUntil);
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(name) || !Number.isFinite(cutoff) || !sendUntil.endsWith('Z')) {
    throw new LiveTestError('refused', 'Use a short lowercase wave name and a UTC send cutoff ending in Z.');
  }
  const repeated = names.filter((key, i) => names.indexOf(key) !== i);
  if (
    !names.length ||
    names.length > 8 ||
    repeated.some(key => !sharedProof || (key !== 'split' && key !== 'combined'))
  ) {
    throw new LiveTestError(
      'refused',
      'Choose one to eight cases. Only split and combined can repeat with --shared-proof.',
    );
  }
  const requests = names.map((key): LiveRunOptions => {
    if (!Object.hasOwn(cases, key)) {
      throw new LiveTestError('refused', `Unknown case ${key}. Choose from ${Object.keys(cases).join(', ')}.`);
    }
    const preset = cases[key as keyof typeof cases];
    if ('tipped' in preset) {
      if (!latencyTip || latencyTip < 0n) {
        throw new LiveTestError('refused', `Case ${key} needs a positive --latency-tip.`);
      }
      return {
        windowS: normal,
        scenario: preset.scenario,
        app: 'app' in preset ? preset.app : undefined,
        latencyTip,
        operators,
      };
    }
    return { windowS: normal, ...preset, operators };
  });
  const tips = requests.filter(request => request.latencyTip).length;
  if (tips > 1 && (!sharedProof || names.includes('unlisted-tip'))) {
    throw new LiveTestError(
      'refused',
      'Keep the unlisted tip separate from paying proofs. Other tips may overlap with --shared-proof.',
    );
  }
  if (tips && names.includes('exit')) {
    throw new LiveTestError('refused', 'Measure the untipped network exit separately from proof tips.');
  }
  if (names.includes('sweep') && names.at(-1) !== 'sweep') {
    throw new LiveTestError('refused', 'Put sweep last so its deposit timer starts after the other submissions.');
  }
  const parameters = jsonStringify({ names, requests, cutoff });
  return { cutoff, members: requests.map((options, i) => ({ id: `wave.${name}.${i + 1}`, options, parameters })) };
}

/** Only the requester writes to the journal. Relayers can work as soon as each request reaches a checkpoint. */
export async function submitWave(session: LiveSession, plan: ReturnType<typeof planWave>, log: (msg: string) => void) {
  const runs: LiveRun[] = [];
  for (const member of plan.members) {
    const saved = session.journal.runs.find(run => run.id === member.id);
    if (saved && saved.parameters !== member.parameters) {
      throw new LiveTestError('refused', `Wave changed at ${member.id}. Resume with the original options.`);
    }
    if (saved && session.journal.getL2Operation(getRequestOperation(saved))?.included) {
      runs.push(saved);
      continue;
    }
    if (Date.now() >= plan.cutoff) {
      break;
    }
    const run = saved ?? (await createRun(session, member.options, member));
    if (Date.now() >= plan.cutoff) {
      break;
    }
    log(`Submitting ${run.id} (${run.scenario}, ${run.app}), request ${run.requestId}`);
    const receipt = await sendRequest(session, run, plan.cutoff);
    log(`${run.id}: L2 transaction ${receipt.txHash} in block ${receipt.blockNumber}`);
    runs.push(run);
  }
  return runs;
}
