import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeSignupRecorder } from '../src/aim-signup.mjs';
import { makeCode } from '../src/aim/codes.mjs';
import { createAim } from '../src/aim/index.mjs';

test('a real issued code is verified and event ids deduplicate across replicas', async () => {
  const env = { NODE_ENV: 'test', AIM_SALT: 's'.repeat(40), AIM_CODES_SECRET: 'c'.repeat(40) };
  const issued = makeCode(env.AIM_CODES_SECRET, 'llms', Date.now());
  const rows = [];
  for (let i = 0; i < 2; i++) {
    const aim = createAim({ config: { company: 'agentweb', paths: ['web'] }, env, log: { append: row => { rows.push(row.e); return true; } }, autoSend: false });
    await makeSignupRecorder(aim)({ accountId: 'uuid-2', zoma: true, isNew: true, code: issued.code });
  }
  assert.equal(rows.length, 2);
  assert.match(rows[0].event_id, /^e_[0-9a-f]{24}$/);
  assert.equal(rows[0].event_id, rows[1].event_id);
  assert.equal(rows[0].data.code_status, 'valid');
});

test('real kit deduplicates account events and omits PII; invalid codes are dropped', async () => {
  const rows = [];
  const aim = createAim({ config: { company: 'agentweb', paths: ['web'] }, env: { NODE_ENV: 'test', AIM_SALT: 's'.repeat(40), AIM_CODES_SECRET: 'c'.repeat(40) }, log: { append: row => { rows.push(row.e); return true; } }, autoSend: false });
  const record = makeSignupRecorder(aim);
  await record({ accountId: 'uuid-1', zoma: true, isNew: true, code: 'private@example.test' });
  await record({ accountId: 'uuid-1', zoma: true, isNew: true });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].type, 'signup.created');
  assert.ok(!JSON.stringify(rows).includes('uuid-1'));
  assert.ok(!JSON.stringify(rows).includes('private@'));
});

test('records only genuine newly persisted Zoma accounts; failures are fail-open', async () => {
  const rows = [];
  const record = makeSignupRecorder({ seen: (row) => rows.push(row), codeFrom: () => null });
  await record({ accountId: 'uuid-1', zoma: true, isNew: true });
  await record({ accountId: 'uuid-2', zoma: false, isNew: true });
  await record({ accountId: 'uuid-1', zoma: true, isNew: false });
  assert.deepEqual(rows, [{ accountId: 'uuid-1', isNew: true }]);
  await assert.doesNotReject(makeSignupRecorder({ seen() { throw Error('down'); }, codeFrom() {} })({ accountId: 'uuid-1', zoma: true, isNew: true }));
});

// The real wiring in its own process, against a fake platform: a test runner's variables would switch sending off.
function runSignups(script) {
  const logDir = mkdtempSync(path.join(tmpdir(), 'aim-send-'));
  const child = `
    const { recordZomaSignup, signupSendsSettled } = await import(${JSON.stringify(new URL('../src/aim-signup.mjs', import.meta.url).href)});
    const signup = (accountId) => recordZomaSignup({ accountId, zoma: true, isNew: true });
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
        AIM_SALT: 's'.repeat(40), AIM_CODES_SECRET: 'c'.repeat(40) },
    }));
  } finally {
    rmSync(logDir, { recursive: true, force: true });
  }
}

test('each signup is sent as soon as it is written, also one written during a send, and stays in test mode', () => {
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
    await signup('first');
    await until('the first send', () => calls > 0);
    await signup('while-sending');
    const shutdown = signupSendsSettled(5000).then(() => { settled = true; });
    await pause(200);
    const settledEarly = settled;
    release();
    await shutdown;
    const beforeThird = signups().length; // nothing else triggers a send until the next signup
    await signup('after-the-platform-said-live');
    await signupSendsSettled(5000);
    out({ settledEarly, beforeThird, modes: signups().map((r) => r.mode) });
  `);
  assert.deepEqual(out, { settledEarly: false, beforeThird: 2, modes: ['test', 'test', 'test'] });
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
