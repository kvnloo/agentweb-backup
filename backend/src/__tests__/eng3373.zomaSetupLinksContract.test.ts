import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import {
  makeZomaLinkCodec, ZOMA_MCP_SETUP, ZOMA_REISSUE_WINDOW_SEC,
  zomaChainIat, zomaMayReissue, zomaStateIsFor, type ZomaLinkPurpose,
} from '../mcp/zomaSetupLinks';

const ROOT = 'eng3373-local-test-secret';
const KEY = crypto.createHash('sha256').update(`zoma-setup-link:v1:${ROOT}`).digest('hex');
const DEVICE = 'a'.repeat(64);
const NOW = 1_800_000_000_000;
const purposes: ZomaLinkPurpose[] = ['continue', 'pick_meta_account', 'pick_google_account', 'pick_linkedin_account'];

describe('ENG-3373 signed setup-link boundary contract', () => {
  const codec = makeZomaLinkCodec(() => ROOT);
  beforeEach(() => jest.useFakeTimers().setSystemTime(NOW));
  afterEach(() => jest.useRealTimers());

  it.each(purposes)('binds %s to its purpose, device and exact expiration second', (purpose) => {
    const token = codec.sign({ purpose, zoma: DEVICE }, 60);
    expect(codec.verify(token, purpose)).toEqual({ purpose, zoma: DEVICE, iat: NOW / 1000, exp: NOW / 1000 + 60 });
    for (const other of purposes.filter(p => p !== purpose)) expect(codec.verify(token, other)).toBeNull();
    jest.setSystemTime(NOW + 59_999);
    expect(codec.verify(token, purpose)).not.toBeNull();
    jest.setSystemTime(NOW + 60_000);
    expect(codec.verify(token, purpose)).toBeNull();
  });

  it.each([undefined, null, '', 0, false, {}, ['token'], 'not.a.jwt'])('fails closed for token %j', (token) => {
    const secret = jest.fn(() => ROOT);
    expect(makeZomaLinkCodec(secret).verify(token, 'continue')).toBeNull();
    if (typeof token !== 'string' || !token) expect(secret).not.toHaveBeenCalled();
  });

  it.each([
    {}, { zoma: DEVICE }, { purpose: 'continue' },
    { purpose: 'continue', zoma: 123 },
    ...['a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), 'A'.repeat(64), ` ${DEVICE}`]
      .map(zoma => ({ purpose: 'continue', zoma })),
    ...[undefined, null, '', 123, {}].map(uid => ({ purpose: 'continue', zoma: ZOMA_MCP_SETUP, uid })),
  ])('rejects a correctly signed but invalid binding %j', (claims) => {
    expect(codec.verify(jwt.sign(claims, KEY), 'continue')).toBeNull();
  });

  it('preserves an MCP user identifier with reserved and Unicode characters without adding a device binding', () => {
    const uid = 'user+team&role=owner/#? 東京';
    const token = codec.sign({ purpose: 'pick_google_account', zoma: ZOMA_MCP_SETUP, uid, chainIat: NOW / 1000 - 10 }, 60);
    expect(codec.verify(token, 'pick_google_account')).toEqual({
      purpose: 'pick_google_account', zoma: ZOMA_MCP_SETUP, uid,
      chainIat: NOW / 1000 - 10, iat: NOW / 1000, exp: NOW / 1000 + 60,
    });
  });

  it('rejects alternate algorithms, not-yet-valid links, and payload tampering', () => {
    const claims = { purpose: 'continue', zoma: DEVICE };
    for (const algorithm of ['HS384', 'HS512', 'none'] as const) {
      expect(codec.verify(jwt.sign(claims, KEY, { algorithm }), 'continue')).toBeNull();
    }
    expect(codec.verify(jwt.sign(claims, KEY, { notBefore: 60 }), 'continue')).toBeNull();
    const [header, , signature] = codec.sign({ purpose: 'continue', zoma: DEVICE }, 60).split('.');
    const altered = Buffer.from(JSON.stringify({ ...claims, zoma: 'b'.repeat(64) })).toString('base64url');
    expect(codec.verify(`${header}.${altered}.${signature}`, 'continue')).toBeNull();
  });

  it('contains secret-provider failure during verification and never accepts a link as a root auth JWT', () => {
    const token = codec.sign({ purpose: 'continue', zoma: DEVICE }, 60);
    expect(makeZomaLinkCodec(() => { throw new Error('unavailable'); }).verify(token, 'continue')).toBeNull();
    expect(() => jwt.verify(token, ROOT)).toThrow();
  });

  it('falls back to the original iat only for an absent chain date and closes the exact reissue boundary', () => {
    expect(zomaChainIat({ iat: 100, chainIat: null })).toBe(100);
    expect(zomaChainIat({ iat: 100, chainIat: 0 })).toBe(0);
    expect(zomaChainIat({ iat: 100, chainIat: '99' })).toBeUndefined();
    const end = (100 + ZOMA_REISSUE_WINDOW_SEC) * 1000;
    expect(zomaMayReissue(100, end - 1)).toBe(true);
    expect(zomaMayReissue(100, end)).toBe(false);
    expect(zomaMayReissue(100, end + 1)).toBe(false);
    expect(zomaMayReissue(undefined, end - 1)).toBe(false);
  });

  it.each([null, '', 0, false, {}, ['meta'], 'unknown'])('does not treat a malformed platform %j as a legacy state', (zomaPlatform) => {
    expect(zomaStateIsFor('meta', { zomaPlatform })).toBe(false);
    expect(zomaStateIsFor('meta', {})).toBe(true);
  });
});
