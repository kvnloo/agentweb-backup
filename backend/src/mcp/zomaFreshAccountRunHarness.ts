/**
 * ENG-3327 (child of ENG-2879): mocked fresh-account first-ad run harness.
 *
 * Each run builds its own state from a fresh account fixture, executes the
 * first-ad steps through injected (mockable) deps, and returns a transcript plus
 * the readiness baseline report. No module-level mutable state: runs are isolated
 * by construction, and a failed run cannot leak state into the next.
 */
import { preflightAdPlatformConnection, type AdPlatform } from './zomaPlatformConnectionPreflight';
import { buildReadinessBaselineReport, type ReadinessBaselineReport, type ReadinessStepInput } from './zomaReadinessBaseline';

export const FIRST_AD_STEPS = ['connection_preflight', 'create_campaign', 'create_ad', 'submit_for_review'] as const;
export type FirstAdStep = (typeof FIRST_AD_STEPS)[number];

export interface FreshAccountFixture {
  runId: string;
  userId: string;
  platform: AdPlatform;
  accounts: unknown[];
}

export interface RunState {
  runId: string;
  userId: string;
  adAccountId?: string;
  campaignId?: string;
  adId?: string;
}

export interface FirstAdRunDeps {
  createCampaign(state: Readonly<RunState>): Promise<string>;
  createAd(state: Readonly<RunState>): Promise<string>;
  submitForReview(state: Readonly<RunState>): Promise<void>;
  now?: () => number;
}

export interface FirstAdRunResult {
  runId: string;
  passed: boolean;
  state: RunState;
  steps: ReadinessStepInput[];
  report: ReadinessBaselineReport;
}

export async function runFreshAccountFirstAd(fixture: FreshAccountFixture, deps: FirstAdRunDeps): Promise<FirstAdRunResult> {
  const state: RunState = { runId: fixture.runId, userId: fixture.userId };
  const steps: ReadinessStepInput[] = [];
  let failed = false;

  const step = async (name: FirstAdStep, fn: () => Promise<void>) => {
    if (failed) {
      steps.push({ step: name, verdict: 'skipped' });
      return;
    }
    try {
      await fn();
      steps.push({ step: name, verdict: 'pass' });
    } catch (err) {
      failed = true;
      const code = (err as { code?: unknown })?.code;
      steps.push({ step: name, verdict: 'fail', errorCode: typeof code === 'string' ? code : `${name}_failed`, severity: 'P0' });
    }
  };

  await step('connection_preflight', async () => {
    const r = preflightAdPlatformConnection(fixture.platform, fixture.accounts, deps.now?.() ?? Date.now());
    if (!r.ok) throw Object.assign(new Error(r.remediation), { code: r.reason });
    state.adAccountId = r.adAccountId;
  });
  await step('create_campaign', async () => {
    state.campaignId = await deps.createCampaign({ ...state });
  });
  await step('create_ad', async () => {
    state.adId = await deps.createAd({ ...state });
  });
  await step('submit_for_review', async () => {
    await deps.submitForReview({ ...state });
  });

  const report = buildReadinessBaselineReport({ steps });
  return { runId: fixture.runId, passed: !failed && report.ready, state, steps, report };
}

/** Run fixtures strictly in sequence; each run gets fresh state. */
export async function runFreshAccountSeries(fixtures: FreshAccountFixture[], deps: FirstAdRunDeps): Promise<FirstAdRunResult[]> {
  const out: FirstAdRunResult[] = [];
  for (const f of fixtures) out.push(await runFreshAccountFirstAd(f, deps));
  return out;
}
