import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { mcpToolRegistry as registry } from '../registry';
jest.mock('../../../services/evaluationPolicy', () => ({ enforceEvaluationTool: async () => {} }));
jest.mock('../../../services/funding/runFunding', () => ({ currentRunFunding: () => ({}) }));
const dir = mkdtempSync(join(process.cwd(), '.work-'));
const file = join(dir, 'pilot.db');
process.env.MANAGED_WORK_DB = file;
afterAll(() => {
  delete process.env.MANAGED_WORK_DB;
  rmSync(dir, { recursive: true });
});
test('authenticated registry has the draft lifecycle', () => {
  expect(registry.getToolNames()).toEqual(
    expect.arrayContaining(['request_work', 'get_work', 'revise_work', 'cancel_work']),
  );
});

const { DatabaseSync } = (process as any).getBuiltinModule('node:sqlite');
const db = new DatabaseSync(file);
db.exec(require('fs').readFileSync(join(__dirname, '../managedWork.sql'), 'utf8'));
afterAll(() => db.close());
require('../managedWork');
const ctx = {
  userId: 'alice',
  agentUserId: 'alice',
  externalMcp: true,
  isInternal: false,
  authMethod: 'oauth',
  oauthClientId: 'host',
};
const brief = {
  goal: 'two draft ad concepts',
  source_refs: ['logo:v1'],
  constraints: 'draft only',
  request_key: 'one',
};
const call = (name: string, args: object, c: any = ctx) => registry.execute(name, args, c);
beforeEach(() => {
  db.exec(`DELETE FROM cases; DELETE FROM receipts; DELETE FROM jobs; DELETE FROM grants;
 INSERT INTO grants VALUES ('alice','oauth:host','north','grant1',4102444800000,'pilot','logo:v1','Synthetic','staff','backup','template');`);
});
test('persistent drafts, keyed replay, stale and targeted revision, cancellation', async () => {
  const first = await call('request_work', brief);
  expect(first.artifacts).toHaveLength(2);
  const id = { work_id: first.work_id };
  expect(await call('get_work', id)).toEqual(first);
  expect(await call('request_work', brief)).toEqual(first);
  const edit = {
    ...id,
    artifact_id: first.artifacts[1].artifact_id,
    base_version: 1,
    feedback: 'shorter',
    request_key: 'two',
  };
  const changed = await call('revise_work', edit);
  expect(changed.artifacts[0]).toEqual(first.artifacts[0]);
  expect(changed.artifacts[1].version).toBe(2);
  expect(changed.artifacts[1].preview).not.toEqual(first.artifacts[1].preview);
  expect(await call('revise_work', edit)).toEqual(changed);
  await expect(call('revise_work', { ...edit, request_key: 'three' })).rejects.toThrow('latest version 2');
  await expect(call('revise_work', { ...edit, feedback: 'bolder' })).rejects.toThrow('conflict');
  expect((await call('cancel_work', { ...id, request_key: 'stop' })).status).toBe('cancelled');
  await expect(call('revise_work', { ...edit, base_version: 2, request_key: 'four' })).rejects.toThrow(
    'cancelled',
  );
});

const resume = (job: string) => require('../managedWork').reconcileDraft(job);
test('manual checkpoint, backup ownership, explicit acceptance, once-only resume', async () => {
  jest.useFakeTimers({ now: Date.now() });
  try {
    db.exec("UPDATE grants SET route='manual'");
    const job = await call('request_work', brief);
    expect(job.status).toBe('waiting_team');
    expect(await call('request_work', brief)).toEqual(job);
    expect(db.prepare('SELECT COUNT(*) n FROM cases').get().n).toBe(1);
    expect(JSON.stringify(job)).not.toMatch(/staff|backup|grant1/);
    jest.setSystemTime(job.next_update_due + 1);
    resume(job.work_id);
    expect(db.prepare('SELECT owner FROM cases').get().owner).toBe('backup');
    db.exec("UPDATE cases SET accepted_by='staff'; UPDATE grants SET route='template'");
    resume(job.work_id);
    expect((await call('get_work', { work_id: job.work_id })).status).toBe('waiting_team');
    db.exec("UPDATE cases SET accepted_by='backup'");
    resume(job.work_id);
    const result = await call('get_work', { work_id: job.work_id });
    expect(result.artifacts).toHaveLength(2);
    resume(job.work_id);
    expect(await call('get_work', { work_id: job.work_id })).toEqual(result);
  } finally {
    jest.useRealTimers();
  }
});
test('cancellation fences staff resume', async () => {
  db.exec("UPDATE grants SET route='manual'");
  const { work_id } = await call('request_work', brief);
  await call('cancel_work', { work_id, request_key: 'cancel' });
  db.exec("UPDATE cases SET accepted_by='staff'; UPDATE grants SET route='template'");
  resume(work_id);
  expect((await call('get_work', { work_id })).artifacts).toEqual([]);
});
test('principal, tenant, client, expiry and revocation fence reads and replays', async () => {
  const { work_id } = await call('request_work', brief);
  for (const override of [
    { externalMcp: false },
    { isInternal: true },
    { agentUserId: 'bob' },
    { oauthClientId: 'other' },
    { authMethod: 'anonymous' },
  ]) {
    await expect(call('get_work', { work_id }, { ...ctx, ...override })).rejects.toThrow();
  }
  db.exec(
    "INSERT INTO grants SELECT 'bob',client,tenant,'other',expires,project,source,brand,owner,backup,route FROM grants",
  );
  const bob = { ...ctx, userId: 'bob', agentUserId: 'bob' };
  await expect(call('get_work', { work_id }, bob)).rejects.toThrow();
  expect((await call('request_work', brief, bob)).work_id).not.toBe(work_id);
  db.exec("UPDATE grants SET tenant='south'");
  await expect(call('cancel_work', { work_id, request_key: 'c' })).rejects.toThrow();
  db.exec("UPDATE grants SET tenant='north',expires=1");
  await expect(call('request_work', brief)).rejects.toThrow();
  db.exec('DELETE FROM grants');
  await expect(call('get_work', { work_id })).rejects.toThrow();
});
test('reject injected authority, unapproved references and invalid brand; no writes', async () => {
  for (const extra of [
    { worker: 'arbitrary' },
    { goal: 'publish' },
    { constraints: 'spend' },
    { source_refs: ['https://example.invalid'] },
    { project_ref: 'other' },
    { source_refs: ['logo:v2'] },
  ]) {
    await expect(call('request_work', { ...brief, ...extra })).rejects.toThrow();
  }
  db.exec("UPDATE grants SET brand='<script>'");
  await expect(call('request_work', brief)).rejects.toThrow();
  expect(db.prepare('SELECT COUNT(*) n FROM jobs').get().n).toBe(0);
});
test('missing storage fails closed and receipt failure rolls back job', async () => {
  delete process.env.MANAGED_WORK_DB;
  try {
    await expect(call('request_work', brief)).rejects.toThrow('unavailable');
  } finally {
    process.env.MANAGED_WORK_DB = file;
  }
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON receipts BEGIN SELECT RAISE(ABORT,'secret'); END;");
  await expect(call('request_work', brief)).rejects.toThrow('Draft work unavailable');
  expect(db.prepare('SELECT COUNT(*) n FROM jobs').get().n).toBe(0);
  db.exec('DROP TRIGGER fail');
});
test('corrupt stored preview is not served', async () => {
  const { work_id } = await call('request_work', brief);
  db.exec(`UPDATE jobs SET state=json_set(state,'$.history[0][0].preview','<script>')`);
  await expect(call('get_work', { work_id })).rejects.toThrow('unavailable');
});

const worker = require('../managedWork');
async function queue() {
  db.exec("UPDATE grants SET route='hermes',source='sample-intake:v1',brand='Synthetic'");
  return call('request_work', { ...brief, source_refs: ['sample-intake:v1'] });
}
test('pull is tenant bound, leased once and cancellation fences completion', async () => {
  const { work_id, status, artifacts } = await queue();
  expect(status).toBe('working');
  expect(artifacts).toEqual([]);
  expect(worker.pullDraft('south')).toBeNull();
  const ticket = worker.pullDraft('north');
  expect(ticket.work_id).toBe(work_id);
  expect(worker.pullDraft('north')).toBeNull();
  const finish = (tenant: string) =>
    worker.completeDraft(tenant, ticket, ['Try Sample Audio', 'See Visit Brief']);
  expect(() => finish('south')).toThrow();
  await call('cancel_work', { work_id, request_key: 'cancel' });
  expect(() => finish('north')).toThrow();
  expect((await call('get_work', { work_id })).artifacts).toEqual([]);
});
test.each([
  'DELETE FROM grants',
  'UPDATE grants SET expires=1',
  "UPDATE grants SET tenant='south'",
  "UPDATE grants SET route='manual'",
])('authority change: %s', async (sql) => {
  await queue();
  const ticket = worker.pullDraft('north');
  db.exec(sql);
  expect(() => worker.completeDraft('north', ticket, ['Try Sample Audio', 'See Visit Brief'])).toThrow();

  expect(worker.pullDraft('north')).toBeNull();
});
test('expired writer cannot replace retry, forged checkpoints and unsafe output fail', async () => {
  jest.useFakeTimers({ now: Date.now() });
  try {
    const { work_id } = await queue();
    const first = worker.pullDraft('north');
    jest.setSystemTime(first.until);
    const next = worker.pullDraft('north');
    expect(next.checkpoint).toBe(first.checkpoint);
    expect(next.lease).not.toBe(first.lease);
    const pair = ['Try Sample Audio', 'See Visit Brief'];
    for (const bad of [first, { ...next, checkpoint: 'x' }, { ...next, base_version: 2 }])
      expect(() => worker.completeDraft('north', bad, pair)).toThrow();
    expect(() => worker.completeDraft('north', next, ['<audio>', pair[1]])).toThrow();
    jest.setSystemTime(next.until);
    expect(worker.pullDraft('north')).toBeNull();
    expect((await call('get_work', { work_id })).status).toBe('failed');
  } finally {
    jest.useRealTimers();
  }
});
(process.env.RUN_SYNTHETIC_HERMES === '1' ? test : test.skip)(
  'native registry -> isolated Hermes -> native retrieval and targeted revision',
  async () => {
    const { work_id } = await queue();
    const consume = () =>
      worker.consumeDraft('north', async () => {
        db.exec('BEGIN IMMEDIATE; ROLLBACK');
        const result = require('node:child_process').spawnSync(
          'python',
          ['-IB', join(process.cwd(), '../../../sandbox/worker/runner.py')],
          { encoding: 'utf8', timeout: 55000 },
        );
        process.stderr.write(result.stderr);
        expect(result.status).toBe(0);
        expect(result.stderr).toContain('"served": "qwen3:4b"');
        expect(result.stderr).toContain('"calls": 1');
        return JSON.parse(result.stdout);
      });
    expect(await consume()).toBe(true);
    const first = await call('get_work', { work_id });
    expect(first.status).toBe('delivered');
    expect(first.artifacts).toHaveLength(2);
    const edit = {
      work_id,
      artifact_id: first.artifacts[1].artifact_id,
      base_version: 1,
      feedback: 'bolder',
      request_key: 'edit',
    };
    expect((await call('revise_work', edit)).status).toBe('working');
    expect(await consume()).toBe(true);
    const revised = await call('get_work', { work_id });
    expect(revised.artifacts[0]).toEqual(first.artifacts[0]);
    expect(revised.artifacts[1]).toMatchObject({ artifact_id: edit.artifact_id, version: 2 });
    expect(revised.artifacts[1].preview).not.toBe(first.artifacts[1].preview);
    expect(await call('revise_work', edit)).toEqual(revised);
    expect(await consume()).toBe(false);
    process.stderr.write(
      JSON.stringify(
        [first, revised].map((j) =>
          j.artifacts.map(({ copy, version, sha256 }: any) => ({ copy, version, sha256 })),
        ),
      ) + '\n',
    );
  },
  120000,
);
test.each([
  'DELETE FROM grants',
  'UPDATE grants SET expires=1',
  "UPDATE grants SET tenant='south'",
  "UPDATE grants SET route='manual'",
])('pre-dispatch gate: %s', async (sql) => {
  await queue();
  db.exec(sql);
  expect(worker.pullDraft('north')).toBeNull();
});
test.each(['shorter', 'bolder'])('%s preserves topic and rejects repeated edits', async (feedback) => {
  const { work_id } = await queue();
  const old = worker.pullDraft('north');
  const pair = ['Sample Audio', 'Clinic Brief'];
  worker.completeDraft('north', old, pair);
  const first = await call('get_work', { work_id });
  const edit = {
    work_id,
    artifact_id: first.artifacts[1].artifact_id,
    base_version: 1,
    feedback,
    request_key: 'short',
  };
  await call('revise_work', edit);
  const fresh = worker.pullDraft('north');
  expect(() => worker.completeDraft('north', old, pair)).toThrow();
  worker.completeDraft('north', fresh, pair);
  expect((await call('get_work', { work_id })).artifacts[1].copy).toBe(feedback === 'shorter' ? 'Brief' : 'CLINIC BRIEF!');
  await expect(call('revise_work', { ...edit, base_version: 2, request_key: 'again' })).rejects.toThrow();
  expect(worker.pullDraft('north')).toBeFalsy();
  expect((await call('get_work', { work_id })).status).toBe('delivered');
});
