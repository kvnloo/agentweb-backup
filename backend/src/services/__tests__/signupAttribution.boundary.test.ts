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
    expect(source.replace("TRACKING_CODE_PARAM = 'aim_code'", '').match(VENDOR)).toBeNull();
  });

  it('only the sink, the wiring and the kit wrapper know the vendor among the sign-up attribution files', () => {
    const dir = path.join(src, 'services');
    const offenders = fs.readdirSync(dir)
      .filter((f) => /^signupAttribution.*\.ts$/.test(f))
      .filter((f) => VENDOR.test(fs.readFileSync(path.join(dir, f), 'utf8')))
      .sort();
    expect(offenders).toEqual(['signupAttributionCsuite.ts', 'signupAttributionService.ts']);
  });

  it('the rest of the backend asks for attribution through the service file, never the sink or the kit', () => {
    const callers = ['controllers/auth.ts', 'server.ts'].map(read).join('\n');
    expect(callers).toContain('signupAttributionService');
    expect(callers).not.toMatch(/signupAttributionCsuite|aim-signup|csuiteSink/);
  });
});
