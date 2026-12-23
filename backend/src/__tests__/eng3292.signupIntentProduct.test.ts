import { createHmac } from 'crypto';
import {
  mintSignupIntent, mintZomaSignupIntent, signupIntentProduct, hasValidZomaSignupIntent,
  isDatabricksSignupIntent, isZomaSignup, encodeGoogleOAuthState, parseGoogleOAuthState,
} from '../services/zomaSignupIntent';

const SECRET = 'test-signup-intent-secret';
jest.mock('../config/jwt', () => ({ getJwtSecret: () => 'test-signup-intent-secret' }));
jest.mock('../services/zomaOpenWindow', () => ({ zomaDatabricksLaunchEnabled: () => true }));

const sign = (payload: string) => createHmac('sha256', SECRET).update(`zoma-signup:${payload}`).digest('base64url');
const future = () => String(Math.floor(Date.now() / 1000) + 600);

describe('ENG-3292 signup intent product enum', () => {
  afterEach(() => jest.restoreAllMocks());

  it('keeps Zoma intents byte-identical to the pre-existing format', () => {
    const now = 1_900_000_000_000;
    jest.spyOn(Date, 'now').mockReturnValue(now);
    const expiry = String(now / 1000 + 3600);
    expect(mintZomaSignupIntent()).toBe(`${expiry}.${sign(expiry)}`);
    expect(mintSignupIntent('zoma')).toBe(`${expiry}.${sign(expiry)}`);
    expect(mintZomaSignupIntent({ databricks: true })).toBe(`${expiry}.db.${sign(`${expiry}.db`)}`);
  });

  it('reads the product of each valid intent', () => {
    expect(signupIntentProduct(mintSignupIntent('zoma'))).toBe('zoma');
    expect(signupIntentProduct(mintZomaSignupIntent({ databricks: true }))).toBe('zoma');
    expect(signupIntentProduct(mintSignupIntent('agentsuite'))).toBe('agentsuite');
  });

  it('never treats an AgentSuite intent as a Zoma signup (no admission, no brand build path)', () => {
    const intent = mintSignupIntent('agentsuite');
    expect(hasValidZomaSignupIntent(intent)).toBe(false);
    expect(isDatabricksSignupIntent(intent)).toBe(false);
    expect(isZomaSignup({ signupIntent: intent })).toBe(false);
    expect(encodeGoogleOAuthState('customer', intent)).toBe('customer');
    expect(parseGoogleOAuthState(`customer~${intent}`)).toEqual({ portal: 'customer', zomaSignup: false });
  });

  it('rejects tampered HMACs and product swaps', () => {
    const intent = mintSignupIntent('agentsuite');
    expect(signupIntentProduct(`${intent}x`)).toBeNull();
    const [expiry, , mac] = intent.split('.');
    expect(signupIntentProduct(`${expiry}.db.${mac}`)).toBeNull();
    expect(signupIntentProduct(`${expiry}.${mac}`)).toBeNull();
    const zoma = mintSignupIntent('zoma').split('.');
    expect(signupIntentProduct(`${zoma[0]}.as.${zoma[1]}`)).toBeNull();
  });

  it('rejects unknown products even when correctly signed', () => {
    const payload = `${future()}.emma`;
    expect(signupIntentProduct(`${payload}.${sign(payload)}`)).toBeNull();
    expect(signupIntentProduct('agentsuite')).toBeNull();
    expect(signupIntentProduct(undefined)).toBeNull();
  });

  it('rejects expired intents of every product', () => {
    const zoma = mintSignupIntent('zoma');
    const suite = mintSignupIntent('agentsuite');
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61 * 60 * 1000);
    expect(signupIntentProduct(zoma)).toBeNull();
    expect(signupIntentProduct(suite)).toBeNull();
  });
});
