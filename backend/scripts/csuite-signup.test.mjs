import { test } from 'node:test';
import assert from 'node:assert/strict';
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
