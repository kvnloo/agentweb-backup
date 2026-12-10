/**
 * ENG-3310 (child of ENG-2879): first-ad upstream failure classification, mock-only.
 *  1. expired token, missing Page/account prerequisite, billing rejection, invalid creative,
 *     and rate-limit/5xx each map to a deterministic, structured failure payload.
 *  2. user-actionable blockers (credential/handler) are distinguished from transient upstream errors.
 *  3. no payload is empty, opaque, or carries a raw stack trace.
 */
import { classifyMetaReadFailure } from '../../utils/metaReadErrorClass';
import { metaReadFailureResult, explainMetaError } from '../metaToolkitDiagnostics';

const graph = (code: number, message: string, status = 400, extra: any = {}) => {
  const e: any = new Error(message);
  e.stack = `Error: ${message}\n    at secretInternal (/app/dist/x.js:1:1)`;
  e.response = { status, data: { error: { code, message, type: 'OAuthException', ...extra } } };
  return e;
};

const cases = [
  { name: 'expired OAuth token', err: graph(190, 'Error validating access token: Session has expired'), kind: 'credential', errorType: 'configuration', actionable: true, hint: /reconnect/i },
  { name: 'missing Page/account prerequisite', err: graph(200, 'Requires pages_manage_ads permission to manage the object'), kind: 'credential', errorType: 'configuration', actionable: true, hint: /permission|role|reconnect/i },
  { name: 'billing/payment-method rejection', err: graph(100, 'No payment method on the ad account', 400, { error_subcode: 1359188 }), kind: 'handler', errorType: 'handler', actionable: true, hint: /payment method/i },
  { name: 'invalid creative asset', err: graph(1487390, 'Invalid image hash for ad creative'), kind: 'handler', errorType: 'handler', actionable: true, hint: /creative/i },
  { name: 'rate limit', err: graph(80004, 'There have been too many calls to this ad-account', 400), kind: 'transient', errorType: 'transient', actionable: false, hint: /try again/i },
  { name: 'upstream 5xx', err: graph(2, 'Service temporarily unavailable', 503), kind: 'transient', errorType: 'transient', actionable: false, hint: /try again/i },
] as const;

describe('ENG-3310 first-ad failure classification', () => {
  it.each(cases)('$name -> structured, deterministic, correctly classed', ({ err, kind, errorType, actionable, hint }) => {
    expect(() => classifyMetaReadFailure(err)).not.toThrow();
    const failure = classifyMetaReadFailure(err);
    expect(failure.kind).toBe(kind);
    expect(failure.kind !== 'transient').toBe(actionable);

    const payload = metaReadFailureResult(err);
    expect(payload).toEqual(metaReadFailureResult(err)); // deterministic
    expect(payload.success).toBe(false);
    expect(payload.errorType).toBe(errorType);
    expect(typeof payload.errorClass).toBe('string');
    expect(payload.message.trim().length).toBeGreaterThan(10);
    expect(payload.message).toMatch(hint);
    expect(JSON.stringify(payload)).not.toMatch(/\n\s+at |\.js:\d+:\d+/);
  });

  it('opaque empty upstream errors still yield a non-empty message', () => {
    for (const e of [new Error(''), {}, undefined, null]) {
      const payload = metaReadFailureResult(e as any);
      expect(payload.success).toBe(false);
      expect(payload.message.trim()).not.toBe('');
    }
  });

  it('error explainer gives an action for every first-ad code above', () => {
    for (const code of ['190', '200', '100', '1487390', '80004', '2']) {
      const r: any = explainMetaError({ code });
      expect(r.known).toBe(true);
      expect(String(r.action).length).toBeGreaterThan(5);
    }
  });
});
