/**
 * ENG-3459: a failed Meta read never hands the stored access token back to the caller.
 *
 * Graph echoes the token it was sent in some error messages ("Malformed access token EAAB...").
 * Both failure builders put Graph's message into the tool result, and the gateway's
 * stripCredentials only scrubs tokens in URL query form, so the echoed token reached the caller.
 * No network: every error here is a hand-built object.
 */
import { metaReadFailureResult } from '../mcp/metaToolkitDiagnostics';
import { signalsReadFailure } from '../mcp/metaToolkitSignals';
import { classifyMetaReadFailure, META_RECONNECT_MESSAGE, redactMetaToken } from '../utils/metaReadErrorClass';

const TOKEN = 'EAABsbCS1iHgBO7ZCqkZBtokenZAbody0123456789abcdefZD';
const graphFailure = (status: number, error: Record<string, unknown>) => Object.assign(new Error(`Request failed with status code ${status}`), {
  response: { status, data: { error } },
});
const echoed = () => graphFailure(400, { message: `Malformed access token ${TOKEN}`, type: 'OAuthException', code: 190 });

describe('ENG-3459 a token Graph echoes back is redacted from read-failure results', () => {
  it('the activity-log failure result does not contain the echoed token', () => {
    const result = metaReadFailureResult(echoed());
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(result.message).toContain('Malformed access token [redacted]');
    expect(result.message).toContain(META_RECONNECT_MESSAGE);
  });

  it('the signals failure result does not contain the echoed token in message or error', () => {
    const result = signalsReadFailure(echoed());
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(result.error).toBe('Malformed access token [redacted]');
    expect(result.metaErrorCode).toBe(190);
  });

  it('a token echoed in the error\'s own message (no Graph body) is redacted too', () => {
    const result = metaReadFailureResult(new Error(`Malformed access token ${TOKEN}`));
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it('a Graph message that is not a string never renders as [object Object]', () => {
    const result = metaReadFailureResult(graphFailure(400, { message: { nested: TOKEN }, code: 100 }));
    expect(result.message).not.toContain('[object Object]');
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(result.message).toBe('Request failed with status code 400');
  });

  it('redaction does not change how the failure is classified', () => {
    expect(classifyMetaReadFailure(echoed())).toEqual({ kind: 'credential', errorClass: 'auth', tokenInvalid: true });
    expect(metaReadFailureResult(echoed())).toMatchObject({ success: false, errorClass: 'auth', errorType: 'configuration' });
  });
});

describe('ENG-3459 redactMetaToken', () => {
  it('replaces a Meta token and leaves the words around it', () => {
    expect(redactMetaToken(`Error validating access token ${TOKEN}: expired.`)).toBe('Error validating access token [redacted]: expired.');
  });

  it('redacts whatever follows "Malformed access token", whatever it looks like', () => {
    expect(redactMetaToken('Malformed access token 123|abcDEF_secret')).toBe('Malformed access token [redacted]');
  });

  it('leaves an ordinary Meta message untouched', () => {
    for (const message of ['(#100) Invalid parameter', 'Error validating access token: Session has expired on Monday.', 'Unsupported get request. Object with ID 123 does not exist.', 'EAA', '']) {
      expect(redactMetaToken(message)).toBe(message);
    }
  });
});

describe('ENG-3459 the two exits every Zoma tool answer passes through redact an echoed token', () => {
  // Required lazily so the gateway's imports load only for these cases.
  const { stripCredentials } = require('../mcp/metaToolkitGateway');
  const { MetaToolkitRefusal } = require('../mcp/metaToolkitErrors');

  it('a refusal built from Meta\'s message does not carry the token', () => {
    const refusal = new MetaToolkitRefusal(`Could not read catalogs from Meta: Malformed access token ${TOKEN}.`);
    expect(refusal.message).not.toContain(TOKEN);
    expect(refusal.message).toBe('Could not read catalogs from Meta: Malformed access token [redacted]');
    expect(refusal).toBeInstanceOf(Error);
    expect(refusal.name).toBe('MetaToolkitRefusal');
  });

  it('an in-band result carrying the token in prose, at any depth, is scrubbed', () => {
    const out = stripCredentials({ success: false, message: `Meta said: ${TOKEN}`, results: [{ message: `Malformed access token ${TOKEN}` }] });
    expect(JSON.stringify(out)).not.toContain(TOKEN);
    expect(out.results[0].message).toBe('Malformed access token [redacted]');
  });

  it('the URL-form scrub and ordinary values are unchanged', () => {
    const value = { next: 'https://graph.facebook.com/v1/x?access_token=abc&limit=5', name: 'Spring sale', id: '120210000000000001', spend: 12.5 };
    expect(stripCredentials(value)).toEqual({ ...value, next: 'https://graph.facebook.com/v1/x?access_token=[redacted]&limit=5' });
    expect(new MetaToolkitRefusal('(#100) Invalid parameter').message).toBe('(#100) Invalid parameter');
  });

  it('a successful read keeps customer names and links that merely look like a token', () => {
    const value = {
      success: true,
      data: [{ name: 'EAABlackFriday2026Retargeting', link_data: { link: 'https://example.com/EAABlackFriday2026Landing' } }],
    };
    expect(stripCredentials(value)).toEqual(value);
    expect(stripCredentials('EAABlackFriday2026Retargeting')).toBe('EAABlackFriday2026Retargeting');
  });

  it('a failure nested inside a successful batch is still scrubbed, and its siblings are not', () => {
    const out = stripCredentials({ success: true, results: [
      { success: false, message: `Meta said: ${TOKEN}` },
      { success: true, name: 'EAABlackFriday2026Retargeting' },
    ] });
    expect(JSON.stringify(out)).not.toContain(TOKEN);
    expect(out.results[1].name).toBe('EAABlackFriday2026Retargeting');
  });
});
