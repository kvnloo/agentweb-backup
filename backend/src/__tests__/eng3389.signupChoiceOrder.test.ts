/**
 * ENG-3389 — the Zoma device setup's choice must be on the FIRST signup write, whichever of the
 * two writers (consent decision, device callback) lands first, and an earlier signup is never
 * overwritten. The row below is a small in-memory stand-in that enforces the same condition
 * DynamoDB does, so the write-once guarantee is exercised rather than assumed.
 */
import crypto from 'crypto';
import { zomaDeviceSignupAnswers } from '../mcp/zomaDeviceSignupAttribution';
import { newSignInState } from '../mcp/zomaConnectConfirm';
import { createJourneyAttribution, MCP_CONSENT_SIGNUP_SOURCE, type SignupAttribution } from '../services/journeyAttribution';

const DEVICE_ID = 'a'.repeat(64);
const VERIFIER = 'verifier-known-only-to-the-server';
const challengeOf = (verifier: string) => crypto.createHash('sha256').update(verifier).digest('base64url');
const device = (extra: Record<string, unknown> = {}) => ({ deviceId: DEVICE_ID, pkceVerifier: VERIFIER, ref: 'hn_launch', chose: 'searched', ...extra });
const storeWith = (record: unknown) => ({ getDevice: jest.fn().mockResolvedValue(record) });

describe('zomaDeviceSignupAnswers binds ref and choice to the device and its authorization', () => {
  it('returns the device ref and choice when state and PKCE challenge both name the device', async () => {
    const store = storeWith(device());
    await expect(zomaDeviceSignupAnswers(DEVICE_ID, challengeOf(VERIFIER), store as any)).resolves.toEqual({ ref: 'hn_launch', choice: 'searched' });
    expect(store.getDevice).toHaveBeenCalledWith(DEVICE_ID);
  });

  it('returns nothing when the PKCE challenge belongs to a different authorization', async () => {
    await expect(zomaDeviceSignupAnswers(DEVICE_ID, challengeOf('another-verifier'), storeWith(device()) as any)).resolves.toEqual({});
    await expect(zomaDeviceSignupAnswers(DEVICE_ID, 'ch', storeWith(device()) as any)).resolves.toEqual({});
  });

  it('finds the device from the state /activate really sends, which has a random part per visit (ENG-3808)', async () => {
    const store = { getDevice: jest.fn(async (id: string) => (id === DEVICE_ID ? { deviceId: DEVICE_ID, pkceVerifier: VERIFIER, chose: 'searched' } : null)) };
    await expect(zomaDeviceSignupAnswers(newSignInState(DEVICE_ID), challengeOf(VERIFIER), store as any)).resolves.toEqual({ choice: 'searched' });
  });

  it('returns nothing for an unknown device and never reads the store for a state that is not a device id', async () => {
    await expect(zomaDeviceSignupAnswers(DEVICE_ID, challengeOf(VERIFIER), storeWith(null) as any)).resolves.toEqual({});
    const store = storeWith(device());
    for (const state of [undefined, '', 'xyz', ['a'], 'A'.repeat(64), DEVICE_ID + 'a']) {
      await expect(zomaDeviceSignupAnswers(state, challengeOf(VERIFIER), store as any)).resolves.toEqual({});
    }
    await expect(zomaDeviceSignupAnswers(DEVICE_ID, undefined, store as any)).resolves.toEqual({});
    expect(store.getDevice).not.toHaveBeenCalled();
  });

  it('drops a stored choice or ref that does not validate', async () => {
    const store = storeWith(device({ chose: 'paid_placement', ref: 'Not A Ref!' }));
    await expect(zomaDeviceSignupAnswers(DEVICE_ID, challengeOf(VERIFIER), store as any)).resolves.toEqual({});
  });
});

/** One AW-Users row that applies recordSignupAttribution's condition the way DynamoDB does. */
function userRow(initial: Record<string, string>) {
  const row: Record<string, string> = { ...initial };
  const update = jest.fn(async (params: any) => {
    const names: Record<string, string> = params.ExpressionAttributeNames;
    const values: Record<string, string> = params.ExpressionAttributeValues;
    // Fail loudly if the production condition ever changes shape: this stand-in would be lying.
    expect(params.ConditionExpression).toBe('attribute_exists(#email) AND attribute_not_exists(#signupPath) AND #signupSource = :signupSource');
    if (!row.email || row.signupPath !== undefined || row.signupSource !== values[':signupSource']) {
      throw Object.assign(new Error('cond'), { code: 'ConditionalCheckFailedException' });
    }
    const clauses = [...String(params.UpdateExpression).matchAll(/(#\w+) = if_not_exists\(\1, (:\w+)\)/g)];
    // Every clause must be an if_not_exists on its own field, or this stand-in is not faithful.
    expect(`SET ${clauses.map((c) => c[0]).join(', ')}`).toBe(params.UpdateExpression);
    for (const [, name, value] of clauses) {
      const field = names[name];
      if (row[field] === undefined) row[field] = values[value];
    }
    return {};
  });
  const journey = createJourneyAttribution({ update: update as any, resolveEmail: async () => row.email, now: () => 0, tableName: 'Dev-AW-Users' });
  return { row, write: (a: SignupAttribution) => journey.recordSignupAttribution('user-9', a, { requireSignupSource: MCP_CONSENT_SIGNUP_SOURCE }) };
}

describe('ENG-3389 signup choice survives both write orders', () => {
  const fresh = { email: 'new@acme.com', signupSource: MCP_CONSENT_SIGNUP_SOURCE };
  // What each writer sends for the same device setup once the consent write carries the answers.
  const consentWrite = async (): Promise<SignupAttribution> => {
    const answers = await zomaDeviceSignupAnswers(DEVICE_ID, challengeOf(VERIFIER), storeWith(device()) as any);
    return { product: 'zoma', path: 'zoma_device', client: 'zoma_device', confidence: 'explicit', ...answers };
  };
  const callbackWrite: SignupAttribution = { product: 'zoma', path: 'zoma_device', client: 'zoma_device', ref: 'hn_launch', choice: 'searched', confidence: 'explicit' };
  const expected = { signupProduct: 'zoma', signupPath: 'zoma_device', signupClient: 'zoma_device', signupRef: 'hn_launch', signupChoice: 'searched' };

  it('consent decision first, device callback second: the first write has ref and choice', async () => {
    const user = userRow(fresh);
    await expect(user.write(await consentWrite())).resolves.toBe(true);
    expect(user.row).toMatchObject(expected);
    await expect(user.write(callbackWrite)).resolves.toBe(false);
    expect(user.row).toMatchObject(expected);
  });

  it('device callback first, consent decision second: same row', async () => {
    const user = userRow(fresh);
    await expect(user.write(callbackWrite)).resolves.toBe(true);
    await expect(user.write(await consentWrite())).resolves.toBe(false);
    expect(user.row).toMatchObject(expected);
  });

  it('the old consent write (no choice) is what lost the choice: the callback cannot add it afterwards', async () => {
    const user = userRow(fresh);
    await expect(user.write({ product: 'zoma', path: 'zoma_device', client: 'zoma_device', ref: 'hn_launch', confidence: 'explicit' })).resolves.toBe(true);
    await expect(user.write(callbackWrite)).resolves.toBe(false);
    expect(user.row.signupChoice).toBeUndefined();
  });

  it('never overwrites an earlier signup, in either order', async () => {
    const earlier = { ...fresh, signupProduct: 'emma_mcp', signupPath: 'oauth_direct', signupClient: 'claude_code', signupRef: 'old_ref' };
    for (const order of [[consentWrite, async () => callbackWrite], [async () => callbackWrite, consentWrite]]) {
      const user = userRow(earlier);
      for (const next of order) await expect(user.write(await next())).resolves.toBe(false);
      expect(user.row).toEqual(earlier);
    }
  });

  it('does not attribute an account the consent page did not create', async () => {
    const user = userRow({ email: 'old@acme.com', signupSource: 'web' });
    await expect(user.write(await consentWrite())).resolves.toBe(false);
    expect(user.row.signupChoice).toBeUndefined();
  });
});
