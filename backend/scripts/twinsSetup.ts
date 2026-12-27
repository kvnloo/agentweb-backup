/**
 * Reusable Arga twin provisioner (ENG-402): `npm run test:twins:setup -- slack` (or `stripe`).
 *
 * Provisions one session with the twins you name and writes the coordinates to
 * `.env.twins.json`, so `npm run test:twins` can REUSE it across many runs
 * instead of burning a fresh provision (and free-tier quota) per test. Tear down
 * with `npm run test:twins:teardown`.
 *
 * The free Arga plan allows one twin per run. A new setup replaces the file, so
 * the suite of a service you did not name skips.
 *
 * LIVE BEHAVIOR UNVERIFIED: this script has not provisioned a twin yet. The CLI flags and
 * JSON field names mirror what `stripe.twin.test.ts` / `slack.twin.test.ts` use.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import {
  buildProvisionArgs,
  DEFAULT_SCENARIO_ID,
  parseProvisionOutput,
  parseRequestedTwins,
  resolveConfigPath,
  resolveTwinRunner,
} from '../src/__tests__/twins/twinSession';

const SCENARIO_ID = process.env.ARGA_TWIN_SCENARIO_ID || DEFAULT_SCENARIO_ID;
// TTL in minutes. Free-tier twins cap at ~10 min; override via ARGA_TWIN_TTL.
const TTL_MINUTES = process.env.ARGA_TWIN_TTL || '10';

function main(): void {
  const services = parseRequestedTwins(process.argv.slice(2));
  const { arga, skipReason } = resolveTwinRunner();
  if (!arga || skipReason) {
    // Fail loud: setup is an explicit, human-run action — never a silent no-op.
    throw new Error(
      `Cannot provision reusable twin: ${skipReason ?? 'Arga CLI not found (run `arga login`)'}\n` +
        'Free plan = 10 ephemeral provisions/month at ~10-min TTL each. Wait for the monthly ' +
        'quota reset or upgrade to an Arga Team plan for long-running scenario agents.',
    );
  }

  const args = buildProvisionArgs(services, SCENARIO_ID, TTL_MINUTES);
  // eslint-disable-next-line no-console
  console.log(`[twinsSetup] arga ${args.join(' ')}`);
  const out = execFileSync(arga, args, { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
  const config = parseProvisionOutput(out, services);

  const configPath = resolveConfigPath();
  // 0o600: the file carries a bot token + admin proxy JWT — keep it owner-only.
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });

  // eslint-disable-next-line no-console
  console.log(`[twinsSetup] Wrote ${configPath} (runId=${config.runId}).`);
  // eslint-disable-next-line no-console
  console.log('[twinsSetup] Now run: npm run test:twins   (resets to baseline between tests)');
  // eslint-disable-next-line no-console
  console.log(
    `[twinsSetup] NOTE: free-tier twins expire after ~${TTL_MINUTES} min — re-run setup per working session.`,
  );
}

main();
