import fs from 'fs';
import path from 'path';

/**
 * Sign-up attribution must not depend on any one measurement service. The flow, its outbox and the table definition stay vendor-neutral;
 * a vendor is reached only through a sink (signupAttributionCsuite.ts) chosen in signupAttributionService.ts. If this fails, a vendor's
 * name or kit has leaked into the neutral code: move that part into the sink.
 */
const services = path.resolve(__dirname, '..');
const NEUTRAL = ['signupAttribution.ts', 'signupAttributionOutbox.ts'];
const VENDOR = /c-?suite|\baim\b|aim-signup|aik_|AIM_/i;

describe('sign-up attribution stays vendor-neutral', () => {
  it.each(NEUTRAL)('%s names no vendor', (file) => {
    const source = fs.readFileSync(path.join(services, file), 'utf8');
    expect(source.match(VENDOR)).toBeNull();
  });

  it('only the sink module and the one wiring file know the vendor', () => {
    const offenders = fs.readdirSync(services)
      .filter((f) => /^signupAttribution.*\.ts$/.test(f))
      .filter((f) => VENDOR.test(fs.readFileSync(path.join(services, f), 'utf8')))
      .sort();
    expect(offenders).toEqual(['signupAttributionCsuite.ts', 'signupAttributionService.ts']);
  });

  it('the rest of the backend asks for attribution through the service file, never the sink', () => {
    const src = path.resolve(services, '..');
    const files = ['controllers/auth.ts', 'server.ts'].map((f) => fs.readFileSync(path.join(src, f), 'utf8')).join('\n');
    expect(files).toContain('signupAttributionService');
    expect(files).not.toMatch(/signupAttributionCsuite|aim-signup|csuiteSink/);
  });
});
