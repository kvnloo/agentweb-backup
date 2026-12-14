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

// The real wiring in its own process: a test runner's variables would switch the kit's sending off.
test('each signup is sent as soon as it is written, also one written during a send, and stays in test mode', () => {
  const logDir = mkdtempSync(path.join(tmpdir(), 'aim-send-'));
  const child = `
    const sent = [];
    let calls = 0, release;
    const held = new Promise((r) => { release = r; });
    globalThis.fetch = async (url, opts) => {
      if (++calls === 1) await held;
      sent.push(...(JSON.parse(opts.body).rows || []).map((r) => r.e));
      return { status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ ok: true, mode: 'live' }) };
    };
    const { recordZomaSignup } = await import(${JSON.stringify(new URL('../src/aim-signup.mjs', import.meta.url).href)});
    const signups = () => sent.filter((r) => r.type === 'signup.created');
    const until = async (done) => { for (let i = 0; i < 60 && !done(); i++) await new Promise((r) => setTimeout(r, 50)); };
    const signup = (accountId) => recordZomaSignup({ accountId, zoma: true, isNew: true });
    await signup('first');
    await until(() => calls > 0);
    await signup('while-sending');
    release();
    await until(() => signups().length >= 2);
    const beforeThird = signups().length; // nothing else triggers a send until the next signup
    await signup('after-the-platform-said-live');
    await until(() => signups().length >= 3);
    process.stdout.write(JSON.stringify({ beforeThird, modes: signups().map((r) => r.mode) }));
    process.exit(0);
  `;
  try {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', child], {
      encoding: 'utf8', timeout: 20000,
      env: { PATH: process.env.PATH, AIM_LOG_DIR: logDir, AIM_SECRET: `aik_agentweb_${'k'.repeat(32)}`,
        AIM_SALT: 's'.repeat(40), AIM_CODES_SECRET: 'c'.repeat(40) },
    });
    assert.deepEqual(JSON.parse(out), { beforeThird: 2, modes: ['test', 'test', 'test'] });
  } finally {
    rmSync(logDir, { recursive: true, force: true });
  }
});
