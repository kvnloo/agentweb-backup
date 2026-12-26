process.env.JWT_SECRET = process.env.JWT_SECRET || 'zoma-ad-events-test-secret';

import { createHash, createHmac } from 'crypto';
import { getJwtSecret } from '../../config/jwt';
import {
  flushZomaAdEvents, forgetAdVisit, onZomaAccountCreated, onZomaTrialPaid, recordAdVisit,
  type AdEventDeps, type AdVisit, type MetaEvent, type PendingEvent,
} from '../zomaAdEvents';
import { encodeGoogleOAuthState, hasValidZomaSignupIntent, mintZomaSignupIntent, parseGoogleOAuthState, signupIntentAdVisitId, signupIntentAiSource, signupIntentChoice } from '../zomaSignupIntent';

const VID = '3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b90';
const DAY = 24 * 3600 * 1000;
const cfg = { datasetId: '1', version: 'v25.0', token: 'secret-token' };
const visitBody = {
  vid: VID, fbp: 'fb.1.1596403881668.1116446470', fbc: 'fb.1.1596403881668.AbC-d_1',
  landing_url: 'https://www.zomamcp.com/?email=x', utm: { utm_content: 'm2_say_yes', evil: 'x' },
};
const req = { ip: '203.0.113.5', userAgent: 'UA', gpc: false };
const account = { userId: '42', email: ' Jo@Example.com ', vid: VID };

function setup(enabled = true) {
  const visits = new Map<string, AdVisit>();
  const box = new Map<string, PendingEvent & { vid: string; status: string }>();
  const user: { email: string; zomaAdVisit?: any } = { email: account.email };
  const clock = { now: Date.parse('2026-12-23T12:00:00Z') };
  const deps: AdEventDeps = {
    enabled: () => enabled, now: () => clock.now, wait: async (ms) => { clock.now += ms; },
    users: { getUser: async () => user, setVisit: async (_id, v) => { user.zomaAdVisit = v; } },
    store: {
      saveVisit: async (v) => { visits.set(v.vid, v); },
      getVisit: async (v) => visits.get(v) ?? null,
      enqueue: async (e: MetaEvent, vid, now) => {
        if (box.has(e.event_id)) return false;
        box.set(e.event_id, { eventId: e.event_id, payload: e, attempts: 0, nextAttemptAt: now, vid, status: 'pending' });
        return true;
      },
      due: async (now) => [...box.values()].filter((e) => e.status === 'pending' && e.nextAttemptAt <= now).map((e) => ({ ...e })),
      claim: async (e, at) => {
        const row = box.get(e.eventId)!;
        if (row.nextAttemptAt !== e.nextAttemptAt) return false;
        row.nextAttemptAt = at; row.attempts++;
        return true;
      },
      markSent: async (id) => { box.get(id)!.status = 'sent'; },
      markFailed: async (id, _e, final) => { if (final) box.get(id)!.status = 'failed'; },
      forget: async (v) => { visits.delete(v); for (const e of box.values()) if (e.vid === v && e.status === 'pending') e.status = 'forgotten'; },
    },
  };
  return { deps, visits, box, user, clock };
}
const reply = (status: number, body: unknown) => jest.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as jest.MockedFunction<typeof fetch>;

describe('ZOMA ad events', () => {
  it('queues one hashed CompleteRegistration per new account and links the visit to it', async () => {
    const t = setup();
    expect(await recordAdVisit(visitBody, req, t.deps)).toBe(204);
    expect(await onZomaAccountCreated(account, t.deps)).toBe('queued');
    expect(await onZomaAccountCreated(account, t.deps)).toBe('duplicate');
    expect(t.box.size).toBe(1);
    const e = t.box.get('zoma_reg_42')!.payload;
    expect(e).toMatchObject({ event_name: 'CompleteRegistration', event_source_url: 'https://www.zomamcp.com/' });
    expect(e.user_data).toEqual({
      em: [createHash('sha256').update('jo@example.com').digest('hex')], fbp: visitBody.fbp, fbc: visitBody.fbc,
      client_ip_address: '203.0.113.5', client_user_agent: 'UA',
    });
    expect(t.user.zomaAdVisit).toEqual({ vid: VID, utm: { utm_content: 'm2_say_yes' } });
  });

  it('stores and queues nothing when off, with Global Privacy Control, without a visit, or after 7 days', async () => {
    const off = setup(false);
    await recordAdVisit(visitBody, req, off.deps);
    expect(off.visits.size).toBe(0);
    expect(await onZomaAccountCreated(account, off.deps)).toBe('disabled');
    const t = setup();
    await recordAdVisit(visitBody, { ...req, gpc: true }, t.deps);
    expect(t.visits.size).toBe(0);
    expect(await onZomaAccountCreated(account, t.deps)).toBe('no_visit');
    expect(await onZomaAccountCreated({ ...account, vid: undefined }, t.deps)).toBe('no_visit');
    await recordAdVisit(visitBody, req, t.deps);
    t.clock.now += 8 * DAY;
    expect(await onZomaAccountCreated(account, t.deps)).toBe('no_visit');
    expect(t.box.size).toBe(0);
  });

  it('refuses bad visits and drops bad fields', async () => {
    const t = setup();
    for (const bad of [null, { ...visitBody, vid: 'nope' }, { ...visitBody, landing_url: 'https://evil.com/' }, { ...visitBody, landing_url: 'https://zomamcp.com.evil.com/' }]) {
      expect(await recordAdVisit(bad, req, t.deps)).toBe(400);
    }
    await recordAdVisit({ ...visitBody, fbp: '<script>' }, req, t.deps);
    expect(t.visits.get(VID)!.fbp).toBeUndefined();
  });

  it('a store outage never reaches the sign-up', async () => {
    const t = setup();
    t.deps.store.getVisit = async () => { throw new Error('down'); };
    await expect(onZomaAccountCreated(account, t.deps)).resolves.toBe('error');
  });

  it('saves the visit when the new account is not in the user index yet, and queues the sign-up once', async () => {
    const t = setup();
    await recordAdVisit(visitBody, req, t.deps);
    const save = t.deps.users.setVisit;
    const setVisit = jest.fn(save).mockRejectedValueOnce(new Error('not found')).mockRejectedValueOnce(new Error('not found'));
    t.deps.users.setVisit = setVisit;
    expect(await onZomaAccountCreated(account, t.deps)).toBe('queued');
    expect(setVisit).toHaveBeenCalledTimes(3);
    expect(t.box.size).toBe(1);
    expect(await onZomaTrialPaid('42', 100, t.deps)).toBe('queued');
  });

  it('gives up on the visit after four tries, logs it, and keeps the sign-up event', async () => {
    const t = setup();
    await recordAdVisit(visitBody, req, t.deps);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const setVisit = jest.fn(async () => { throw new Error('not found'); });
    t.deps.users.setVisit = setVisit;
    expect(await onZomaAccountCreated(account, t.deps)).toBe('error');
    expect(setVisit).toHaveBeenCalledTimes(4);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(t.box.has('zoma_reg_42')).toBe(true);
    warn.mockRestore();
  });

  it('retries a Meta outage or a bad token later, sends once, and keeps the token out of the URL', async () => {
    const t = setup();
    await recordAdVisit(visitBody, req, t.deps);
    await onZomaAccountCreated(account, t.deps);
    expect(await flushZomaAdEvents(t.deps, cfg, reply(503, {}))).toEqual({ sent: 0, failed: 1 });
    const ok = reply(200, { events_received: 1 });
    await flushZomaAdEvents(t.deps, cfg, ok);
    expect(ok).not.toHaveBeenCalled(); // not due yet
    t.clock.now += 60_000;
    await flushZomaAdEvents(t.deps, cfg, reply(400, { error: { code: 190 } }));
    expect(t.box.get('zoma_reg_42')!.status).toBe('pending');
    t.clock.now += 120_000;
    const both = await Promise.all([flushZomaAdEvents(t.deps, cfg, ok), flushZomaAdEvents(t.deps, cfg, ok)]);
    expect(both.map((r) => r.sent).sort()).toEqual([0, 1]);
    expect(ok).toHaveBeenCalledTimes(1);
    expect(String(ok.mock.calls[0][0])).not.toContain('secret-token');
  });

  it('a permanent refusal is final, and nothing is sent without settings', async () => {
    const t = setup();
    await recordAdVisit(visitBody, req, t.deps);
    await onZomaAccountCreated(account, t.deps);
    const f = reply(400, { error: { code: 100 } });
    await flushZomaAdEvents(t.deps, null, f);
    expect(f).not.toHaveBeenCalled();
    await flushZomaAdEvents(t.deps, cfg, f);
    expect(t.box.get('zoma_reg_42')!.status).toBe('failed');
  });

  it('a paid trial sends the fee once; an opt-out stops everything', async () => {
    const t = setup();
    await recordAdVisit(visitBody, req, t.deps);
    await onZomaAccountCreated(account, t.deps);
    expect(await onZomaTrialPaid('42', 100, t.deps)).toBe('queued');
    expect(await onZomaTrialPaid('42', 100, t.deps)).toBe('duplicate');
    expect(t.box.get('zoma_trial_42')!.payload.custom_data).toEqual({ value: 1, currency: 'USD' });
    expect(await forgetAdVisit('42', t.deps)).toBe(true);
    const f = reply(200, { events_received: 1 });
    await flushZomaAdEvents(t.deps, cfg, f);
    expect(f).not.toHaveBeenCalled();
    expect(t.visits.size).toBe(0);
    expect(await onZomaTrialPaid('42', 100, t.deps)).toBe('no_visit');
  });
});

describe('the signed sign-up intent carries the ad visitor ID', () => {
  it('round-trips by email and by Google, fits the size limit, and cannot be altered', () => {
    const intent = mintZomaSignupIntent({ adVisitId: VID });
    expect(intent.length).toBeLessThanOrEqual(100);
    expect(hasValidZomaSignupIntent(intent)).toBe(true);
    expect(signupIntentAdVisitId(intent)).toBe(VID);
    expect(parseGoogleOAuthState(encodeGoogleOAuthState('customer', intent, 'code'))).toEqual({ portal: 'customer', zomaSignup: true, trackingCode: 'code', adVisitId: VID });
    const [expiry, marker, mac] = intent.split('.');
    expect(hasValidZomaSignupIntent(`${expiry}.${marker.replace('3f', '4f')}.${mac}`)).toBe(false);
    expect(hasValidZomaSignupIntent(`${expiry}.${mac}`)).toBe(false);
  });
  it('also carries the AI product that sent the visitor, alone or with the visitor ID, within the size limit', () => {
    for (const opts of [{ aiSource: 'perplexity' }, { aiSource: 'perplexity', adVisitId: VID }]) {
      const intent = mintZomaSignupIntent(opts);
      expect(intent.length).toBeLessThanOrEqual(100);
      expect(signupIntentAiSource(intent)).toBe('perplexity');
      expect(signupIntentAdVisitId(intent)).toBe('adVisitId' in opts ? VID : undefined);
      expect(parseGoogleOAuthState(encodeGoogleOAuthState('customer', intent))).toMatchObject({ zomaSignup: true, aiSource: 'perplexity' });
      expect(hasValidZomaSignupIntent(intent.replace('fperplexity', 'fchatgpt'))).toBe(false);
      expect(hasValidZomaSignupIntent(intent.replace('.fperplexity', ''))).toBe(false);
    }
    expect(mintZomaSignupIntent({ aiSource: 'not a word' }).split('.')).toHaveLength(2);
  });
  it('also carries who picked the product, alone or with everything else, and it cannot be changed', () => {
    for (const opts of [{}, { databricks: true }, { adVisitId: VID }, { aiSource: 'perplexity' }, { adVisitId: VID, aiSource: 'perplexity' }]) {
      for (const [said, kept] of [['user_named', 'user_named'], ['chose_from_search', 'searched'], ['memory', 'memory'], ['already_in_project', 'in_project'], ['unsure', 'unsure']]) {
        const intent = mintZomaSignupIntent({ ...opts, choice: said });
        if ('databricks' in opts) { expect(intent.split('.')).toHaveLength(4); continue; } // read only while its launch flag is on
        expect(hasValidZomaSignupIntent(intent)).toBe(true);
        expect(signupIntentChoice(intent)).toBe(kept);
        expect(signupIntentAdVisitId(intent)).toBe('adVisitId' in opts ? VID : undefined);
        expect(signupIntentAiSource(intent)).toBe('aiSource' in opts ? 'perplexity' : undefined);
        expect(parseGoogleOAuthState(encodeGoogleOAuthState('customer', intent, 'code'))).toMatchObject({ zomaSignup: true, trackingCode: 'code', choice: kept });
        expect(hasValidZomaSignupIntent(intent.replace(/\.c[usmpx]\./, '.'))).toBe(false);
        expect(hasValidZomaSignupIntent(intent.replace(/\.c[usmpx]\./, kept === 'unsure' ? '.cu.' : '.cx.'))).toBe(false);
      }
    }
    for (const bad of ['Someone', '', 'constructor']) expect(mintZomaSignupIntent({ choice: bad }).split('.')).toHaveLength(2);
  });
  it('ENG-3791: accepts a signed link that says who picked the product, and refuses one that was changed', () => {
    const sign = (payload: string) => `${payload}.${createHmac('sha256', getJwtSecret()).update(`zoma-signup:${payload}`).digest('base64url')}`;
    const expiry = Math.floor(Date.now() / 1000) + 3600;
    const visit = `.v${VID.replace(/-/g, '')}`;
    for (const letter of ['u', 's', 'm', 'p', 'x']) {
      for (const [before, after] of [['', ''], [visit, ''], ['', '.fperplexity'], [visit, '.fperplexity']]) {
        const intent = sign(`${expiry}${before}.c${letter}${after}`);
        expect(hasValidZomaSignupIntent(intent)).toBe(true);
        expect(signupIntentAdVisitId(intent)).toBe(before ? VID : undefined);
        expect(signupIntentAiSource(intent)).toBe(after ? 'perplexity' : undefined);
        expect(parseGoogleOAuthState(encodeGoogleOAuthState('customer', intent, 'code'))).toMatchObject({ portal: 'customer', zomaSignup: true, trackingCode: 'code' });
        expect(hasValidZomaSignupIntent(intent.replace(`.c${letter}`, ''))).toBe(false);
        expect(hasValidZomaSignupIntent(intent.replace(`.c${letter}`, letter === 'u' ? '.cs' : '.cu'))).toBe(false);
      }
    }
    expect(sign(`${expiry}${visit}.cs.fperplexity`)).toHaveLength(103);
    expect(hasValidZomaSignupIntent(sign(`${expiry}`).replace('.', '.cs.'))).toBe(false);
    for (const bad of ['.cz', '.c', '.cs.cs', '.fperplexity.cs']) expect(hasValidZomaSignupIntent(sign(`${expiry}${bad}`))).toBe(false);
    // Signed and well formed, but over 120 characters.
    expect(hasValidZomaSignupIntent(sign(`${'0'.repeat(80)}${expiry}`))).toBe(false);
  });
  it('is unchanged without a valid ID', () => {
    expect(mintZomaSignupIntent({ adVisitId: 'nope' }).split('.')).toHaveLength(2);
    expect(signupIntentAdVisitId(mintZomaSignupIntent())).toBeUndefined();
  });
});
