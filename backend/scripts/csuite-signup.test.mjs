import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeCode } from '../src/aim/codes.mjs';
import { createAim } from '../src/aim/index.mjs';

const KEYS0 = { AIM_KEYS_SECRET: 'k'.repeat(40) };
const kitEnv = { NODE_ENV: 'test', AIM_SALT: 's'.repeat(40), AIM_CODES_SECRET: 'c'.repeat(40) };
const kitWith = (rows) => createAim({ config: { company: 'agentweb', paths: ['web'] }, env: kitEnv, log: { append: row => { rows.push(row.e); return true; } }, autoSend: false });

test('a real issued code is verified and event ids deduplicate across replicas', () => {
  const issued = makeCode(kitEnv.AIM_CODES_SECRET, 'llms', Date.now());
  const rows = [];
  for (let i = 0; i < 2; i++) {
    const aim = kitWith(rows);
    aim.seen({ accountId: 'uuid-2', isNew: true, code: aim.codeFrom({ aim_code: issued.code }) });
  }
  assert.equal(rows.length, 2);
  assert.match(rows[0].event_id, /^e_[0-9a-f]{24}$/);
  assert.equal(rows[0].event_id, rows[1].event_id);
  assert.equal(rows[0].data.code_status, 'valid');
});

test('real kit deduplicates account events and omits PII; invalid codes are dropped', () => {
  const rows = [];
  const aim = kitWith(rows);
  assert.equal(aim.codeFrom({ aim_code: 'private@example.test' }), null);
  aim.seen({ accountId: 'uuid-1', isNew: true });
  aim.seen({ accountId: 'uuid-1', isNew: true });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].type, 'signup.created');
  assert.ok(!JSON.stringify(rows).includes('uuid-1'));
  assert.ok(!JSON.stringify(rows).includes('private@'));
});

// The real wiring in its own process, against a fake platform: a test runner's variables would switch sending off.
function runSignups(script, extraEnv = {}) {
  const logDir = mkdtempSync(path.join(tmpdir(), 'aim-send-'));
  const child = `
    const { deliverSignups, signupSendsSettled, carriedCode, deliveryReady, toolListRead, paid, refunded, liveKeyReady, usageReady, recordDailyKeyUsage, finishDailyKeyUsage } = await import(${JSON.stringify(new URL('../src/aim-signup.mjs', import.meta.url).href)});
    const signup = (accountId, extra = {}) => deliverSignups([{ accountId, createdAt: new Date().toISOString(), ...extra }]);
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    const until = async (what, done) => { for (let i = 0; i < 100 && !done(); i++) await pause(50); if (!done()) throw new Error('never happened: ' + what); };
    const reply = (status, headers = {}) => ({ status, headers: { get: (name) => headers[name] ?? null }, text: async () => JSON.stringify({ ok: status === 200, mode: 'live' }) });
    const out = (value) => { process.stdout.write(JSON.stringify(value)); process.exit(0); };
    ${script}
  `;
  try {
    return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', child], {
      encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, AIM_LOG_DIR: logDir, AIM_SECRET: `aik_agentweb_${'k'.repeat(32)}`,
        AIM_SALT: 's'.repeat(40), AIM_CODES_SECRET: 'c'.repeat(40), ...extraEnv },
    }));
  } finally {
    rmSync(logDir, { recursive: true, force: true });
  }
}

test('each signup is sent as soon as it is written, also one written during a send, in the mode the config names (live)', () => {
  const out = runSignups(`
    const sent = [];
    let calls = 0, release, settled = false;
    const held = new Promise((r) => { release = r; });
    globalThis.fetch = async (url, opts) => {
      if (++calls === 1) await held;
      sent.push(...(JSON.parse(opts.body).rows || []).map((r) => r.e));
      return reply(200);
    };
    const signups = () => sent.filter((r) => r.type === 'signup.created');
    const first = signup('first');
    await until('the first send', () => calls > 0);
    const second = signup('while-sending');
    const shutdown = signupSendsSettled(5000).then(() => { settled = true; });
    await pause(200);
    const settledEarly = settled;
    release();
    const accepted = [await first, await second];
    await shutdown;
    const beforeThird = signups().length;
    const third = await signup('after-the-platform-said-live');
    out({ settledEarly, accepted, third, beforeThird, modes: signups().map((r) => r.mode) });
  `);
  assert.deepEqual(out, { settledEarly: false, accepted: [['first'], ['while-sending']], third: ['after-the-platform-said-live'], beforeThird: 2, modes: ['live', 'live', 'live'] });
});

test('a record is handed back as accepted only when the platform took it; until then it stays with the caller', () => {
  const out = runSignups(`
    let status = 503, ahead = 0;
    const clock = Date.now.bind(Date);
    Date.now = () => clock() + ahead;
    globalThis.fetch = async () => reply(status);
    const refused = await signup('queued');          // the platform is down
    status = 200;
    ahead = 61 * 1000;                               // the minute it asked us to wait has passed
    const later = await signup('queued');            // the same record, offered again by the recovery job
    out({ refused, later });
  `);
  assert.deepEqual(out, { refused: [], later: ['queued'] });
});

test('a record queued hours ago goes out with its tracking code and the same event id on every try', () => {
  const out = runSignups(`
    const { makeCode } = await import(${JSON.stringify(new URL('../src/aim/codes.mjs', import.meta.url).href)});
    const code = makeCode('c'.repeat(40), 'llms', Date.now()).code;
    const rows = [];
    let up = false, ahead = 0;
    const clock = Date.now.bind(Date);
    Date.now = () => clock() + ahead;
    globalThis.fetch = async (url, opts) => {
      if (!up) return reply(503);
      rows.push(...(JSON.parse(opts.body).rows || []).map((r) => r.e).filter((e) => e.type === 'signup.created'));
      return reply(200);
    };
    const queuedAt = new Date(Date.now() - 5 * 3600 * 1000).toISOString();
    const first = await signup('old-account', { createdAt: queuedAt, code });
    up = true;
    ahead = 61 * 1000;
    const second = await signup('old-account', { createdAt: queuedAt, code });
    out({ first, second, rows: rows.map((e) => ({ id: e.event_id, status: e.data.code_status })), carried: carriedCode({ code }) === code, ready: deliveryReady() });
  `);
  assert.deepEqual(out.first, []);
  assert.deepEqual(out.second, ['old-account']);
  assert.equal(out.rows.length, 1);
  assert.match(out.rows[0].id, /^e_[0-9a-f]{24}$/);
  assert.equal(out.rows[0].status, 'valid');
  assert.equal(out.carried, true);
  assert.equal(out.ready, true);
});

test('without a connection key nothing is sent and nothing is handed back, so the record waits', () => {
  const out = runSignups(`
    let calls = 0;
    globalThis.fetch = async () => { calls += 1; return reply(200); };
    out({ accepted: await signup('waiting'), calls, ready: deliveryReady() });
  `, { AIM_SECRET: '' });
  assert.deepEqual(out, { accepted: [], calls: 0, ready: false });
});

test('a busy platform is left alone for as long as it asks', () => {
  const out = runSignups(`
    let calls = 0;
    globalThis.fetch = async () => { calls += 1; return reply(429, { 'retry-after': '2' }); };
    await signup('first');
    await signupSendsSettled(5000);
    await signup('during-the-wait');
    await signupSendsSettled(5000);
    const during = calls;
    await pause(2100);
    await signup('after-the-wait');
    await signupSendsSettled(5000);
    out({ during, after: calls });
  `);
  assert.deepEqual(out, { during: 1, after: 2 });
});

test('a very long wait is cut to an hour', () => {
  const out = runSignups(`
    let calls = 0, ahead = 0;
    const now = Date.now.bind(Date);
    Date.now = () => now() + ahead;
    globalThis.fetch = async () => { calls += 1; return reply(429, { 'retry-after': '999999' }); };
    await signup('first');
    await signupSendsSettled(5000);
    ahead = 3601 * 1000;
    await signup('an-hour-later');
    await signupSendsSettled(5000);
    out({ calls });
  `);
  assert.deepEqual(out, { calls: 2 });
});

// Root can write to a read-only folder, so the failure this test needs cannot be made.
test('a log write that failed is never reported as sent, and the record goes out once the disk works again', { skip: process.getuid?.() === 0 }, () => {
  const out = runSignups(`
    const { chmodSync } = await import('node:fs');
    const sent = [];
    globalThis.fetch = async (url, opts) => {
      sent.push(...(JSON.parse(opts.body).rows || []).map((r) => r.e).filter((e) => e.type === 'signup.created').map((e) => e.event_id));
      return reply(200);
    };
    const dir = process.env.AIM_LOG_DIR;
    chmodSync(dir, 0o500);                    // nothing can be written: the kit still says "recorded" for a row it only queued
    const whileBroken = await signup('disk-trouble');
    const sentWhileBroken = sent.length;
    chmodSync(dir, 0o700);
    const afterRepair = await signup('disk-trouble');
    out({ whileBroken, sentWhileBroken, afterRepair, sentOnce: new Set(sent).size === 1 && sent.length === 1 });
  `);
  assert.deepEqual(out, { whileBroken: [], sentWhileBroken: 0, afterRepair: ['disk-trouble'], sentOnce: true });
});

test('a record the platform refuses for good is handed back so it is not retried for ever, and says so; a standing refusal does not block later ones', () => {
  const out = runSignups(`
    const warnings = [];
    console.warn = (...a) => warnings.push(a.join(' '));
    let refuse = true;
    globalThis.fetch = async (url, opts) => {
      const body = JSON.parse(opts.body);
      if (refuse && (body.rows || []).some((r) => r.e.type === 'signup.created')) {
        return { status: 422, headers: { get: () => null }, text: async () => JSON.stringify({ ok: false, error: 'rows_refused', stored: 0, already: 0, refused: 1, held: 0 }) };
      }
      return reply(200);
    };
    const refused = await signup('never-storable');
    refuse = false;
    const later = await signup('fine');
    out({ refused, later, warned: warnings.some((w) => w.includes('refused a sign-up record') && !w.includes('never-storable')) });
  `);
  assert.deepEqual(out, { refused: ['never-storable'], later: ['fine'], warned: true });
});

test('a refusal for a clock that is ahead is not final: the record stays queued and is not reported as sent, and it is said once', () => {
  const out = runSignups(`
    const warnings = [];
    console.warn = (...a) => warnings.push(a.join(' '));
    globalThis.fetch = async (url, opts) => {
      const body = JSON.parse(opts.body);
      if ((body.rows || []).some((r) => r.e.type === 'signup.created')) {
        return { status: 422, headers: { get: () => null }, text: async () => JSON.stringify({ ok: false, error: 'rows_refused', stored: 0, already: 0, refused: 1, held: 0, now: Date.now(), rows: [{ i: 0, event_id: 'e_clock', why: 'ahead', ahead_minutes: 30 }] }) };
      }
      return reply(200);
    };
    const first = await signup('clock-ahead');
    const second = await signup('clock-ahead-2');
    out({ first, second, said: warnings.filter((w) => w.includes("clock is ahead")).length });
  `);
  assert.deepEqual(out, { first: [], second: [], said: 1 });
});

test('after a clock refusal the same record is offered again, written again and then stored once', () => {
  const out = runSignups(`
    let refuse = true;
    const stored = [];
    globalThis.fetch = async (url, opts) => {
      const body = JSON.parse(opts.body);
      const rows = (body.rows || []).filter((r) => r.e.type === 'signup.created');
      if (rows.length && refuse) {
        return { status: 422, headers: { get: () => null }, text: async () => JSON.stringify({ ok: false, error: 'rows_refused', stored: 0, already: 0, refused: 1, held: 0, now: Date.now(), rows: [{ i: 0, event_id: 'e_clock', why: 'ahead', ahead_minutes: 30 }] }) };
      }
      stored.push(...rows.map((r) => r.e.event_id));
      return reply(200);
    };
    const first = await signup('clock-ahead');
    refuse = false;                      // the clock is fixed
    const second = await signup('clock-ahead');
    out({ first, second, stored: stored.length, distinct: new Set(stored).size });
  `);
  assert.deepEqual(out, { first: [], second: ['clock-ahead'], stored: 1, distinct: 1 });
});

test('a count check that disagrees with what was sent still counts as delivered, and says so once', () => {
  const out = runSignups(`
    const warnings = [];
    console.warn = (...a) => warnings.push(a.join(' '));
    const json = (body) => ({ status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) });
    globalThis.fetch = async (url, opts) => {
      const name = String(url).split('/').pop();
      const body = JSON.parse(opts.body || '{}');
      if (name === 'forgotten') return json({ ok: true, forgotten: [] });
      if (name === 'days') {                        // the platform stored one row fewer than the kit says it sent, every day
        const days = Object.entries(body.days || {});
        return json({ ok: true, compared: days.length, differ: days.map(([day, sent]) => ({ day, sent, stored: sent - 1 })) });
      }
      return reply(200);
    };
    const first = await signup('count-differs');
    const second = await signup('count-differs-again');
    out({ first, second, warned: warnings.filter((w) => w.includes('counts fewer rows')).length });
  `);
  assert.deepEqual(out, { first: ['count-differs'], second: ['count-differs-again'], warned: 1 });
});

test('the shipped config lists the mcp path, or every MCP sign-up would be recorded as web', () => {
  const config = JSON.parse(readFileSync(new URL('../src/aim.config.json', import.meta.url), 'utf8'));
  assert.ok(config.paths.includes('web') && config.paths.includes('mcp'));
});

test('an MCP sign-up goes out labelled mcp, a web one labelled web, and a record offered again is written once', () => {
  const out = runSignups(`
    const sent = [];
    globalThis.fetch = async (url, opts) => { sent.push(...(JSON.parse(opts.body).rows || []).map((r) => r.e)); return reply(200); };
    const web = await signup('w1');
    const mcp = await signup('m1', { path: 'mcp' });
    const again = await signup('m1', { path: 'mcp' });
    const rows = sent.filter((r) => r.type === 'signup.created').map((r) => ({ path: r.data.path, aged: typeof r.data.account_created_at }));
    out({ web, mcp, again, rows });
  `);
  assert.deepEqual(out, { web: ['w1'], mcp: ['m1'], again: ['m1'], rows: [{ path: 'web', aged: 'number' }, { path: 'mcp', aged: 'number' }] });
});

test('tool list reads are counted at most once a minute, and a made-up trail header does not skip that', () => {
  const out = runSignups(`
    const sent = [];
    globalThis.fetch = async (url, opts) => { sent.push(...(JSON.parse(opts.body).rows || []).map((r) => r.e)); return reply(200); };
    for (let i = 0; i < 5; i++) toolListRead({ 'user-agent': 'x', authorization: 'Bearer very-secret', cookie: 'sid=very-secret' });
    toolListRead({ 'aim-trail': 'junk' });
    await signup('after-reads');            // sends what the log holds
    const reads = sent.filter((r) => r.type === 'doc.read');
    out({ reads: reads.length, surface: reads[0] && reads[0].data.surface, page: reads[0] && reads[0].data.page, leaked: JSON.stringify(sent).includes('very-secret') });
  `);
  assert.deepEqual(out, { reads: 1, surface: 'mcp', page: 'mcp:tools/list', leaked: false });
});

test('a tool list read carries the name of the program that asked, never the rest of its user agent, and no name for a browser', () => {
  const read = (userAgent) => runSignups(`
    const sent = [];
    globalThis.fetch = async (url, opts) => { sent.push(...(JSON.parse(opts.body).rows || []).map((r) => r.e)); return reply(200); };
    toolListRead({ 'user-agent': ${JSON.stringify(userAgent)} });
    await signup('after-read');
    const reads = sent.filter((r) => r.type === 'doc.read');
    out({ reads: reads.length, client: reads[0]?.data.mcp_client ?? null, leaked: /2\\.1\\.354|secret-device|Mozilla/.test(JSON.stringify(sent)) });
  `);
  assert.deepEqual(read('claude-code/2.1.354 (cli; secret-device)'), { reads: 1, client: 'claude-code', leaked: false });
  assert.deepEqual(read('Mozilla/5.0 (X11; Linux x86_64; secret-device)'), { reads: 1, client: null, leaked: false });
});

test('a tool list read is written to the log only where there is a connection key', () => {
  const script = `
    const fs = (await import('node:fs')).default;
    globalThis.fetch = async () => { throw new Error('no network in this test'); };
    toolListRead({ 'user-agent': 'x' });
    const dir = process.env.AIM_LOG_DIR;
    const logged = () => fs.readdirSync(dir).some((f) => { try { return fs.readFileSync(dir + '/' + f, 'utf8').includes('doc.read'); } catch { return false; } });
    for (let i = 0; i < 40 && !logged(); i++) await pause(50);   // up to two seconds for the kit to write the row
    out({ wrote: logged() });
  `;
  assert.deepEqual(runSignups(script), { wrote: true });
  assert.deepEqual(runSignups(script, { AIM_SECRET: '' }), { wrote: false });
});

test('a record the kit refuses as mcp (path off in the config) is still counted, as a web sign-up', () => {
  const out = runSignups(`
    const fs = (await import('node:fs')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    const original = fs.readFileSync;
    fs.readFileSync = (p, ...rest) => { const text = original(p, ...rest); return String(p).endsWith('aim.config.json') ? JSON.stringify({ ...JSON.parse(text), paths: ['web'] }) : text; };
    syncBuiltinESMExports();
    const sent = [];
    globalThis.fetch = async (url, opts) => { sent.push(...(JSON.parse(opts.body).rows || []).map((r) => r.e)); return reply(200); };
    const accepted = await signup('m1', { path: 'mcp' });
    out({ accepted, rows: sent.filter((r) => r.type === 'signup.created').map((r) => r.data.path) });
  `);
  assert.deepEqual(out, { accepted: ['m1'], rows: ['web'] });
});

test('a well-formed connection-test ticket skips the read limit without starting it, and is told to the platform; a read right after still counts', () => {
  const out = runSignups(`
    const sent = [];
    const urls = [];
    globalThis.fetch = async (url, opts) => { urls.push(String(url)); sent.push(...(JSON.parse(opts.body).rows || []).map((r) => r.e)); return reply(200); };
    toolListRead({ 'aim-trail': 'trl_' + 'a'.repeat(24) + '-web-1-' + 'b'.repeat(32) });
    toolListRead({ 'user-agent': 'x' });             // would be skipped if the ticket had started the limit
    await pause(200);
    await signup('after-reads');
    out({ reads: sent.filter((r) => r.type === 'doc.read').length, trailPosts: urls.filter((u) => u.endsWith('/ingest/v1/trail')).length });
  `);
  assert.deepEqual(out, { reads: 1, trailPosts: 1 });
});

test('a payment and a refund are sent as soon as they are written, and shutdown waits for that send', () => {
  const out = runSignups(`
    const sent = [];
    let calls = 0, release, settled = false;
    const held = new Promise((r) => { release = r; });
    globalThis.fetch = async (url, opts) => {
      if (++calls === 1) await held;
      sent.push(...(JSON.parse(opts.body).rows || []).map((r) => r.e));
      return reply(200);
    };
    const first = paid({ accountId: 'acct-1', paymentId: 'pi_abc', amount: 500, currency: 'usd', livemode: true, paidAt: Date.now() });
    await until('the send', () => calls > 0);
    const shutdown = signupSendsSettled(5000).then(() => { settled = true; });
    await pause(200);
    const settledEarly = settled;
    release();
    const firstResult = await first;
    await shutdown;
    const refundResult = await refunded({ accountId: 'acct-1', paymentId: 'pi_abc', refundId: 're_abc', amount: 100 });
    await signupSendsSettled(5000);
    out({ settledEarly, firstResult, refundResult, types: sent.map((r) => r.type).filter((t) => t.startsWith('payment.')).sort() });
  `);
  assert.deepEqual(out.types, ['payment.paid', 'payment.refunded']);
  assert.equal(out.settledEarly, false);
  assert.equal(out.firstResult, undefined);
  assert.equal(out.refundResult, undefined);
});

test('a payment offered twice is written once, and nothing personal is in the row', () => {
  const out = runSignups(`
    const sent = [];
    globalThis.fetch = async (url, opts) => { sent.push(...(JSON.parse(opts.body).rows || []).map((r) => r.e)); return reply(200); };
    const input = { accountId: 'acct-private-1', paymentId: 'pi_dup', amount: 700, currency: 'usd', livemode: true };
    await paid(input);
    await paid(input);
    await signupSendsSettled(5000);
    out({ rows: sent.filter((r) => r.type === 'payment.paid').length, text: JSON.stringify(sent) });
  `);
  assert.equal(out.rows, 1);
  assert.ok(!out.text.includes('acct-private-1'));
});

test('a payment without the salt is not recorded and says so once, without throwing or sending', () => {
  const out = runSignups(`
    const warns = [];
    console.warn = (line) => warns.push(String(line));
    let calls = 0;
    globalThis.fetch = async () => { calls += 1; return reply(200); };
    const input = (id) => ({ accountId: 'acct-1', paymentId: id, amount: 500, currency: 'usd', livemode: true });
    const a = await paid(input('pi_1'));
    const b = await paid(input('pi_2'));
    const c = await refunded({ accountId: 'acct-1', paymentId: 'pi_1', refundId: 're_1', amount: 10 });
    out({ a, b, c, calls, warns: warns.filter((w) => w.includes('payments are not recorded')).length });
  `, { AIM_SALT: '' });
  assert.deepEqual(out, { calls: 0, warns: 1 });
});

test('a receipt write that fails, or never finishes, cannot stop or delay the sign-up send or its answer', () => {
  const out = runSignups(`
    const sent = [];
    globalThis.fetch = async (url, opts) => { sent.push(...(JSON.parse(opts.body).rows || []).map((r) => r.e.type)); return reply(200); };
    const failing = await deliverSignups([{ accountId: 'with-a-failing-receipt', createdAt: new Date().toISOString() }], async () => { throw new Error('db is down'); });
    const hung = await Promise.race([deliverSignups([{ accountId: 'with-a-hanging-receipt', createdAt: new Date().toISOString() }], () => new Promise(() => {})), pause(5000).then(() => 'waited')]);
    out({ failing, hung, sent });
  `);
  assert.deepEqual(out.failing, ['with-a-failing-receipt']);
  assert.deepEqual(out.hung, ['with-a-hanging-receipt']); // the answer came back though the receipt never finished
  assert.ok(out.sent.includes('signup.created'));
});

test('a key report is sent at once, not left for the hourly timer', () => {
  const out = runSignups(`
    const { recordLiveKey } = await import(${JSON.stringify(new URL('../src/aim-signup.mjs', import.meta.url).href)});
    const sent = [];
    globalThis.fetch = async (url, opts) => { sent.push(...(JSON.parse(opts.body).rows || []).map((r) => r.e.type)); return reply(200); };
    await recordLiveKey({ accountId: 'acct-1', keyId: 'a55f4b5b-af64-4d3d-a7c6-4f45dfb90123', path: 'web', origin: 'new', signupCodeId: null });
    await signupSendsSettled(5000);
    out({ sent });
  `, KEYS0);
  assert.ok(out.sent.includes('key.issued'));
});

test('liveKeyReady is true only when the kit is on and both the salt and the key secret are usable', () => {
  const ask = (env) => runSignups('out({ ready: liveKeyReady() })', env).ready;
  assert.equal(ask({}), false); // production today: no AIM_KEYS_SECRET
  assert.equal(ask({ AIM_KEYS_SECRET: 'k'.repeat(40) }), true);
  assert.equal(ask({ AIM_KEYS_SECRET: 'short' }), false);
  assert.equal(ask({ AIM_KEYS_SECRET: 'k'.repeat(40), AIM_ENABLED: '0' }), false);
  assert.equal(ask({ AIM_KEYS_SECRET: 'k'.repeat(40), AIM_SECRET: '' }), false); // no connection key: no sender
});

const KEYS = { AIM_KEYS_SECRET: 'k'.repeat(40) };

test('usageReady is true only when the kit is on and both the salt and the key secret are usable (production today has no key secret)', () => {
  const ask = (env) => runSignups('out({ ready: usageReady() })', env).ready;
  assert.equal(ask({}), false);
  assert.equal(ask(KEYS), true);
  assert.equal(ask({ AIM_KEYS_SECRET: 'short' }), false);
  assert.equal(ask({ ...KEYS, AIM_ENABLED: '0' }), false);
  assert.equal(ask({ ...KEYS, AIM_SECRET: '' }), false);
});

test('queued daily usage is sent at once by finishDailyKeyUsage (not on the hourly timer), and a real kit row carries no account or key id', () => {
  const out = runSignups(`
    const sent = [];
    globalThis.fetch = async (url, opts) => { sent.push(...(JSON.parse(opts.body).rows || []).map((r) => r.e)); return reply(200); };
    const keyId = 'a55f4b5b-af64-4d3d-a7c6-4f45dfb90123';
    recordDailyKeyUsage({ accountId: 'acct-1', keyId, day: '2025-12-31', calls: 7 });
    await finishDailyKeyUsage();
    const usage = sent.filter((r) => r.type === 'usage.daily');
    out({ types: usage.map((r) => r.type), leaks: JSON.stringify(sent).includes('acct-1') || JSON.stringify(sent).includes(keyId), calls: usage.map((r) => r.data && r.data.calls) });
  `, KEYS);
  assert.deepEqual(out.types, ['usage.daily']);
  assert.equal(out.leaks, false);
  assert.deepEqual(out.calls, [7]);
});

test('a refused usage row is said once with the kit reason and nothing else; with no key secret nothing is said at all', () => {
  const seen = (env) => {
    const child = runSignups(`
      const lines = [];
      console.warn = (...a) => lines.push(a.join(' '));
      globalThis.fetch = async () => reply(200);
      for (let i = 0; i < 3; i++) recordDailyKeyUsage({ accountId: 'acct-1', keyId: 'a55f4b5b-af64-4d3d-a7c6-4f45dfb90123', day: 'not-a-day', calls: 1 });
      out({ lines: lines.filter((l) => l.includes('zoma-daily-usage')) });
    `, env);
    return child.lines;
  };
  const withKeys = seen(KEYS);
  assert.equal(withKeys.length, 1);
  assert.doesNotMatch(withKeys[0], /acct-1|a55f4b5b/);
  assert.deepEqual(seen({}), []);
});

test('daily usage that the platform does not take is a failure the caller can retry, and rows already written are sent again without being queued twice', () => {
  const out = runSignups(`
    const sent = [], ids = [];
    let status = 503, ahead = 0;
    const clock = Date.now.bind(Date);
    Date.now = () => clock() + ahead;
    globalThis.fetch = async (url, opts) => { for (const r of JSON.parse(opts.body).rows || []) { sent.push(r.e.type); if (r.e.type === 'usage.daily') ids.push(r.e.event_id); } return reply(status); };
    recordDailyKeyUsage({ accountId: 'acct-1', keyId: 'a55f4b5b-af64-4d3d-a7c6-4f45dfb90123', day: '2025-12-31', calls: 3 });
    let failed = false;
    try { await finishDailyKeyUsage(); } catch { failed = true; }
    status = 200;
    ahead = 10 * 60 * 1000;                          // the kit backs off after an outage; the next check is far later than that
    await finishDailyKeyUsage(); // the retry: no new row queued, the same rows go out
    out({ failed, usageRowsSent: sent.filter((t) => t === 'usage.daily').length, distinctUsageRows: new Set(ids).size });
  `, KEYS);
  assert.equal(out.failed, true);
  assert.ok(out.usageRowsSent >= 1);
  assert.equal(out.distinctUsageRows, 1); // sent again, never queued twice
});

test('a full day of the most keys we allow is written and sent whole: the kit queue does not overflow', () => {
  const out = runSignups(`
    const ids = new Set();
    globalThis.fetch = async (url, opts) => { for (const r of JSON.parse(opts.body).rows || []) if (r.e.type === 'usage.daily') ids.add(r.e.event_id); return reply(200); };
    for (let i = 0; i < 900; i++) recordDailyKeyUsage({ accountId: 'acct-' + i, keyId: 'a55f4b5b-af64-4d3d-a7c6-' + String(i).padStart(12, '0'), day: '2025-12-31', calls: 1 });
    await finishDailyKeyUsage();
    out({ sent: ids.size });
  `, KEYS);
  assert.equal(out.sent, 900);
});

test('the real kit takes and sends tool totals, units, a milestone, an ended subscription and the AI product, with no account id in them', () => {
  const out = runSignups(`
    const m = await import(process.env.ADAPTER_URL);
    const sent = [];
    globalThis.fetch = async (url, opts) => { sent.push(...(JSON.parse(opts.body).rows || []).map((r) => r.e)); return reply(200); };
    m.recordDailyKeyUsage({ accountId: 'acct-1', keyId: 'conn_' + 'a'.repeat(40), day: '2025-12-31', calls: 7, units: 5 });
    m.recordDailyToolUsage({ tool: 'meta_ads_read', day: '2025-12-31', calls: 7, failed: 2 });
    await m.finishDailyKeyUsage();
    await m.recordMilestone({ accountId: 'acct-1', name: 'first_report_run' });
    await m.recordMilestone({ accountId: 'acct-1', name: 'first_report_run' });
    const ended = { accountId: 'acct-1', subscriptionId: 'sub_1AbC', monthlyAmount: 5000, currency: 'usd', livemode: true };
    await m.subscriptionEnded(ended);
    await m.subscriptionEnded(ended);
    await m.deliverSignups([{ accountId: 'acct-2', createdAt: new Date().toISOString(), path: 'mcp', aiSource: 'chatgpt' }]);
    await new Promise((r) => setTimeout(r, 300));
    const page = m.pageRead({ kind: 'agent', page: '/api/meta-toolkit/skill.md', headers: {} });
    const of = (type) => [...new Map(sent.filter((r) => r.type === type).map((r) => [r.event_id, r.data])).values()];
    out({ usage: of('usage.daily'), tool: of('tool.daily'), milestone: of('milestone.reached'), ended: of('subscription.ended'), from: of('signup.created').map((d) => d.ai_from), leaks: JSON.stringify(sent).includes('acct-'), page });
  `, { ...KEYS, ADAPTER_URL: new URL('../src/aim-signup.mjs', import.meta.url).href });
  assert.deepEqual(out.usage, [{ day: '2025-12-31', calls: 7, units: 5 }]);
  assert.deepEqual(out.tool, [{ tool: 'meta_ads_read', day: '2025-12-31', calls: 7, failed: 2 }]);
  assert.deepEqual(out.milestone, [{ name: 'first_report_run' }]);
  assert.equal(out.ended.length, 1);
  assert.equal(out.ended[0].monthly_amount, 5000);
  assert.deepEqual(out.from, ['chatgpt']);
  assert.equal(out.leaks, false);
  assert.match(out.page, /aim_code: aim1\./);
});

test('every answer to who picked the product reaches the kit in its own words, for web and MCP sign-ups; anything else is no answer', () => {
  const out = runSignups(`
    const sent = [];
    globalThis.fetch = async (url, opts) => { sent.push(...(JSON.parse(opts.body).rows || []).map((r) => r.e)); return reply(200); };
    const said = ['user_named', 'searched', 'memory', 'in_project', 'unsure', 'someone', undefined];
    for (const path of ['mcp', 'web']) await deliverSignups(said.map((choice, i) => ({ accountId: path + i, createdAt: new Date().toISOString(), path, choice })));
    const rows = [...new Map(sent.map((r) => [r.event_id, r.data])).values()];
    const of = (path) => rows.filter((d) => d.path === path).map((d) => [d.chosen_by ?? null, d.answer_state]);
    out({ mcp: of('mcp'), web: of('web') });
  `);
  const want = [...['user_named', 'chose_from_search', 'chose_from_memory', 'already_in_project', 'unsure'].map((w) => [w, 'answered']), [null, 'none'], [null, 'none']];
  assert.deepEqual(out, { mcp: want, web: want });
});
