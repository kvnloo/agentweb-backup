import fs from 'fs';
import path from 'path';

/**
 * Sign-up attribution must not depend on any one measurement service. The flow, its outbox, the table definition and every caller stay
 * vendor-neutral; a vendor is reached only through a sink (signupAttributionCsuite.ts) chosen in signupAttributionService.ts, and the
 * only place that spells the public tracking-code parameter is signupTrackingCode.ts. If this fails, a vendor's name, code format or
 * kit has leaked into neutral code: move that part into the sink.
 */
const src = path.resolve(__dirname, '..', '..');
const read = (file: string) => fs.readFileSync(path.join(src, file), 'utf8');
// Names, the code format ("aim1."), the wire name, the kit wrapper and its settings.
const VENDOR = /c-?suite|\baim(?:[_1.-]|Code|\b)|aik_|AIM_|aim-signup/i;

const NEUTRAL = [
  'services/signupAttribution.ts',
  'services/signupAttributionOutbox.ts',
  'services/zomaSignupIntent.ts',
  'controllers/auth.ts',
  'routes/metaToolkit.ts',
  'routes/auth.ts',
  'mcp/oauth/oauthRoutes.ts',
  'server.ts',
  'services/ensureCriticalTables.ts',
  'scripts/create-tables.ts',
];

describe('sign-up attribution stays vendor-neutral', () => {
  it.each(NEUTRAL)('%s names no vendor', (file) => {
    expect(read(file).match(VENDOR)).toBeNull();
  });

  it('signupTrackingCode.ts holds the wire name and nothing else vendor-specific', () => {
    const source = read('services/signupTrackingCode.ts');
    expect(source).toContain("TRACKING_CODE_PARAM = 'aim_code'");
    expect(source).toContain("AI_SOURCE_PARAM = 'aim_from'");
    expect(source).toContain("CHOICE_PARAM = 'aim_chosen_by'");
    expect(source.replace("CHOICE_PARAM = 'aim_chosen_by'", '').replace("TRACKING_CODE_PARAM = 'aim_code'", '').replace("AI_SOURCE_PARAM = 'aim_from'", '').match(VENDOR)).toBeNull();
  });

  it('only the sink, the wiring and the kit wrapper know the vendor among the sign-up attribution files', () => {
    const dir = path.join(src, 'services');
    const offenders = fs.readdirSync(dir)
      .filter((f) => /^signupAttribution.*\.ts$/.test(f))
      .filter((f) => VENDOR.test(fs.readFileSync(path.join(dir, f), 'utf8')))
      .sort();
    expect(offenders).toEqual(['signupAttributionCsuite.ts', 'signupAttributionService.ts']);
  });

  it('no other source file in the backend names the vendor, its code format, its settings or the public parameter', () => {
    // The whole source tree, minus tests and the kit itself. A new caller that reads the vendor's parameter or code format is caught here.
    const WHOLE_TREE = /csuite|\baim_code|aimCode|\baim1\.|aik_|\bAIM_[A-Z]|aim-signup/i;
    const allowed = new Set([
      'services/signupAttributionCsuite.ts', // the adapter
      'services/signupAttributionService.ts', // the one line that picks it
      'services/signupTrackingCode.ts', // the public parameter name, once
      'aim-signup.mjs', 'copy-aim-runtime.mjs', 'aim.config.json', // the kit wrapper, its build step and its config
    ]);
    const offenders: string[] = [];
    const seen = new Set<string>();
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) { if (!['node_modules', '__tests__', 'aim', 'dist', 'coverage'].includes(entry.name)) walk(path.join(dir, entry.name)); continue; }
        if (!/\.(ts|tsx|mjs|js|json)$/.test(entry.name) || /\.test\./.test(entry.name)) continue;
        const rel = path.relative(src, path.join(dir, entry.name)).split(path.sep).join('/');
        seen.add(rel);
        if (!allowed.has(rel) && WHOLE_TREE.test(fs.readFileSync(path.join(dir, entry.name), 'utf8'))) offenders.push(rel);
      }
    };
    walk(src);
    // the walk really saw the source tree, including the callers and the allowed files
    expect(seen.size).toBeGreaterThan(1000);
    for (const file of ['server.ts', 'controllers/auth.ts', 'services/signupAttribution.ts', 'services/signupAttributionCsuite.ts', 'aim-signup.mjs']) expect(seen).toContain(file);
    expect(offenders).toEqual([]);
  });

  it('the rest of the backend asks for attribution through the service file, never the sink or the kit', () => {
    const callers = ['controllers/auth.ts', 'server.ts', 'routes/metaToolkit.ts'].map(read).join('\n');
    expect(callers).toContain('signupAttributionService');
    expect(callers).not.toMatch(/signupAttributionCsuite|aim-signup|csuiteSink/);
  });
});
