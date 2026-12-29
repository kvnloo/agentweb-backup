// ENG-3697. Register exactly one backend, disabled by default.
import { ManagedStore, schemas, validateSpecialistEdit } from './managedStore';
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { mcpToolRegistry } from './registry';

// Backend still builds against Node 20 types. Load the Node 24 builtin only
// inside an enabled call. Missing runtime/storage is not an in-memory mode.
interface Database {
  exec(sql: string): void;
  close(): void;
  prepare(sql: string): {
    get(...params: (string | number)[]): any;
    run(...params: (string | number)[]): unknown;
  };
}
class Refusal extends Error {}
function deny(reason = 'Draft work unavailable'): never {
  throw new Refusal(reason);
}
function transaction<T>(fn: (db: Database) => T): T {
  let db: Database | undefined;
  try {
    const path = process.env.MANAGED_WORK_DB;
    if (!path || !isAbsolute(path)) deny();
    const parent = lstatSync(dirname(path));
    if (
      !parent.isDirectory() ||
      parent.mode & 0o077 ||
      parent.uid !== process.getuid?.() ||
      !lstatSync(path).isFile()
    )
      deny();
    const sqlite = (process as any).getBuiltinModule('node:sqlite');
    const connection: Database = new sqlite.DatabaseSync(path);
    db = connection;
    connection.exec('PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
    const result = fn(connection);
    connection.exec('COMMIT');
    return result;
  } catch (err) {
    if (err instanceof Refusal) throw err;
    return deny();
  } finally {
    db?.close(); // rolls back any uncommitted writes
  }
}
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const uid = () => randomBytes(16).toString('hex');
const token = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/;
const valid = (v: unknown): v is string => typeof v === 'string' && token.test(v);
interface Grant {
  subject: string;
  client: string;
  tenant: string;
  grant_id: string;
  expires: number;
  project: string;
  source: string;
  brand: string;
  owner: string;
  backup: string;
  route: string;
}
function authorize(db: Database, ctx: any) {
  const client =
    ctx?.authMethod === 'oauth'
      ? ctx.oauthClientId
      : ctx?.authMethod === 'api_key'
        ? ctx.apiKeyId
        : null;
  if (
    !valid(client) ||
    ctx.externalMcp !== true ||
    ctx.isInternal !== false ||
    !valid(ctx.userId) ||
    ctx.agentUserId !== ctx.userId ||
    ctx.userId.startsWith('anon_')
  )
    deny();
  const g: Grant = db
    .prepare('SELECT * FROM grants WHERE subject=? AND client=?')
    .get(ctx.userId, `${ctx.authMethod}:${client}`);
  return checkGrant(g);
}
function checkGrant(g: Grant) {
  if (
    !g ||
    !Number.isSafeInteger(g.expires) ||
    g.expires <= Date.now() ||
    ![g.grant_id, g.tenant, g.project, g.owner, g.backup, g.source].every(valid) ||
    g.owner === g.backup ||
    !/:v[1-9]\d*$/.test(g.source) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9 .-]{0,22}$/.test(g.brand) ||
    !['template', 'manual', 'hermes'].includes(g.route) ||
    (g.route === 'hermes' && (g.source !== 'sample-intake:v1' || g.brand !== 'Synthetic'))
  )
    deny();
  const scope = hash([g.tenant, g.subject, g.client, g.grant_id, g.project, g.source, g.brand]);
  return { g, scope };
}

type Op = keyof typeof schemas;
function validate(op: Op, args: any) {
  const fields = Object.keys(schemas[op]);
  if (
    !args ||
    typeof args !== 'object' ||
    Array.isArray(args) ||
    Object.keys(args).some((k) => !fields.includes(k))
  )
    deny('Unsupported draft parameters');
  for (const field of fields) {
    const v = args[field];
    if (field === 'project_ref' && v === undefined) continue;
    const spec = (schemas[op] as Record<string, { enum?: string[]; type?: string }>)[field];
    if (
      spec.enum
        ? !spec.enum.includes(v)
        : spec.type === 'integer'
          ? !Number.isSafeInteger(v) || v < 1
          : spec.type === 'array'
            ? !Array.isArray(v) || v.length !== 1 || !valid(v[0])
            : !valid(v)
    ) {
      deny(`Specify ${field} using the draft tool schema`);
    }
  }
  return hash(fields.map((k) => args[k]));
}
interface Draft {
  artifact_id: string;
  version: number;
  title: string;
  copy: string;
  preview: string;
  sha256: string;
  type: string;
  status: string;
}
interface Job {
  id: string;
  pending?: Pending;
  specialist?: boolean;
  status: 'working' | 'failed' | 'waiting_team' | 'delivered' | 'cancelled';
  history: Draft[][];
  updated: number;
  due: number | null;
}
function render(
  g: Grant,
  index: number,
  previous?: Draft,
  feedback?: string,
  headline?: string,
): Draft {
  const title = index ? 'Discovery' : 'Introduction';
  const base = headline ?? (index ? `Discover ${g.brand} today` : `Get to know ${g.brand}`);
  const copy =
    feedback === 'shorter'
      ? headline
        ? headline.split(' ').find((word) => word.toLowerCase() === (index ? 'brief' : 'audio'))!
        : g.brand
      : feedback === 'bolder'
        ? base.toUpperCase() + '!'
        : base;
  const color = index ? '#214434' : '#172345';
  // Only validated plain text enters the fixed SVG template.
  const preview = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="320"><rect width="640" height="320" fill="${color}"/><text x="30" y="165" font-size="22" fill="white">${copy}</text></svg>`;
  return {
    artifact_id: previous?.artifact_id ?? uid(),
    version: (previous?.version ?? 0) + 1,
    title,
    copy,
    preview,
    sha256: createHash('sha256').update(preview).digest('hex'),
    type: 'image/svg+xml',
    status: 'draft',
  };
}
function view(job: Job) {
  return {
    work_id: job.id,
    status: job.status,
    scope: 'Two draft ad concepts; no publishing or spend',
    last_update: job.updated,
    next_update_due: job.due,
    next_step:
      job.status === 'working'
        ? 'Check get_work for progress'
        : job.status === 'failed'
          ? 'Draft attempts exhausted; no new drafts saved'
          : job.status === 'waiting_team'
            ? 'Check get_work for team review'
            : job.status === 'cancelled'
              ? 'Stopped; prior drafts retained'
              : 'Review the drafts by artifact ID',
    artifacts: job.history.map((versions) => versions[versions.length - 1]),
  };
}
function save(db: Database, scope: string, job: Job, create: boolean) {
  const state = JSON.stringify(job);
  const checksum = hash([scope, job.id, state]);
  if (create) db.prepare('INSERT INTO jobs VALUES (?,?,?,?)').run(job.id, scope, state, checksum);
  else
    db.prepare('UPDATE jobs SET state=?,checksum=? WHERE scope=? AND id=?').run(
      state,
      checksum,
      scope,
      job.id,
    );
}
function load(db: Database, scope: string, id: string): Job {
  const row = db.prepare('SELECT state,checksum FROM jobs WHERE scope=? AND id=?').get(scope, id);
  if (!row || hash([scope, id, row.state]) !== row.checksum) deny();
  return JSON.parse(row.state);
}
function execute(op: Op, args: any, ctx: any) {
  const digest = validate(op, args);
  return transaction((db) => {
    const { g, scope } = authorize(db, ctx);
    if (op === 'get_work') return view(load(db, scope, args.work_id));
    const key = [scope, op, args.request_key];
    const prior = db
      .prepare('SELECT digest,job FROM receipts WHERE scope=? AND operation=? AND token=?')
      .get(...key);
    if (prior) {
      if (prior.digest !== digest) deny('Request key conflict');
      return view(load(db, scope, prior.job));
    }
    const now = Date.now();
    let job: Job;
    if (op === 'request_work') {
      if ((args.project_ref ?? g.project) !== g.project || args.source_refs[0] !== g.source)
        deny('Choose the approved project and versioned source');
      if (db.prepare('SELECT count(*) AS n FROM jobs WHERE scope=?').get(scope).n >= 10)
        deny('Pilot limit reached');
      const specialist = g.route === 'hermes';
      const manual = g.route === 'manual';
      job = {
        id: uid(),
        updated: now,
        due: manual ? now + 3600000 : null,
        specialist,
        status: specialist ? 'working' : manual ? 'waiting_team' : 'delivered',
        history: specialist || manual ? [] : [[render(g, 0)], [render(g, 1)]],
      };
      if (specialist) enqueue(job, g);
      save(db, scope, job, true);
      if (manual)
        db.prepare("INSERT INTO cases VALUES (?,?,?,?,'approve_template','open',NULL)").run(
          job.id,
          g.grant_id,
          g.owner,
          job.due!,
        );
    } else {
      job = load(db, scope, args.work_id);
      if (job.status === 'cancelled') deny('Work cancelled');
      if (op === 'cancel_work') {
        delete job.pending;
        job.status = 'cancelled';
        job.due = null;
        db.prepare("UPDATE cases SET status='cancelled' WHERE job=? AND status='open'").run(job.id);
      } else {
        if (job.status !== 'delivered' || g.route !== (job.specialist ? 'hermes' : 'template'))
          deny('Draft capacity required');
        const i = job.history.findIndex((h) => h[0].artifact_id === args.artifact_id);
        if (i < 0) deny('Select a returned artifact ID');
        const versions = job.history[i];
        const last = versions[versions.length - 1];
        if (last.version !== args.base_version) deny(`Stale edit; latest version ${last.version}`);
        if (versions.length >= 8) deny('Revision limit reached');
        if (job.specialist) {
          validateSpecialistEdit(last.copy, args.feedback);
          enqueue(job, g, i, args.feedback);
        } else {
          const next = render(g, i, last, args.feedback);
          if (next.copy === last.copy) deny('No change');
          versions.push(next);
        }
      }
      job.updated = now;
      save(db, scope, job, false);
    }
    if (g.expires <= Date.now()) deny();
    db.prepare('INSERT INTO receipts VALUES (?,?,?,?,?)').run(...key, digest, job.id);
    return view(job);
  });
}
// Runs while the backend loads, so a wrong setting must never throw: it leaves the draft tools off.
function configuredStore(): ManagedStore | 'sqlite' | undefined {
  const mode = (process.env.MANAGED_WORK_DYNAMO ?? '').trim().toLowerCase();
  if (['', '0', 'false', 'off', 'no'].includes(mode)) return process.env.MANAGED_WORK_DB ? 'sqlite' : undefined;
  if (mode !== '1' || process.env.MANAGED_WORK_DB) {
    console.error('[managed-work] Conflicting or invalid managed storage settings. The draft tools stay off.');
    return undefined;
  }
  const AWS: typeof import('aws-sdk') = require('aws-sdk');
  const { TABLE_PREFIX } = require('../../config/constants');
  return new ManagedStore(
    new AWS.DynamoDB.DocumentClient({
      maxRetries: 1,
      httpOptions: { connectTimeout: 500, timeout: 2000 },
    }),
    `${TABLE_PREFIX}AW-ManagedWork`,
  );
}
const managed = configuredStore();
if (managed) {
  for (const name of Object.keys(schemas) as Op[]) {
    const properties = schemas[name];
    mcpToolRegistry.register({
      name,
      requiresUserAccount: true,
      readOnly: name === 'get_work',
      definition: {
        name,
        description: `${name}: approved brand drafts only. Use exact returned IDs. No publication.`,
        inputSchema: {
          type: 'object',
          properties,
          additionalProperties: false,
          required: Object.keys(properties).filter((k) => k !== 'project_ref'),
        },
      },
      execute: async (args, ctx) =>
        managed === 'sqlite' ? execute(name, args, ctx) : managed.execute(name, args, ctx),
    });
  }
}

// Internal only. A trusted staff process must authenticate the owner before
// writing accepted_by. Never infer approval from elapsed time or customer input.
export function reconcileDraft(id: string): void {
  transaction((db) => {
    const item = db
      .prepare(
        "SELECT * FROM cases WHERE job=? AND status='open' AND checkpoint='approve_template'",
      )
      .get(id);
    if (!item) return;
    const { g, scope } = checkGrant(
      db.prepare('SELECT * FROM grants WHERE grant_id=?').get(item.grant_id),
    );
    const job = load(db, scope, id);
    if (job.status !== 'waiting_team' || job.history.length !== 0) deny();
    const now = Date.now();
    if (item.due <= now && item.owner !== g.backup) {
      job.due = now + 3600000;
      db.prepare('UPDATE cases SET owner=?,due=?,accepted_by=NULL WHERE job=?').run(
        g.backup,
        job.due,
        id,
      );
    } else if (
      g.route === 'template' &&
      item.accepted_by === item.owner &&
      [g.owner, g.backup].includes(item.owner)
    ) {
      job.history = [[render(g, 0)], [render(g, 1)]];
      job.status = 'delivered';
      job.due = null;
      db.prepare("UPDATE cases SET status='resolved' WHERE job=?").run(id);
    } else return;
    job.updated = now;
    if (g.expires <= Date.now()) deny();
    save(db, scope, job, false);
  });
}
interface Pending {
  grant: string;
  tenant: string;
  checkpoint: string;
  lease: string;
  until: number;
  attempts: number;
  target: number;
  artifact_id: string;
  base_version: number;
  feedback?: 'shorter' | 'bolder';
}
function enqueue(job: Job, g: Grant, target = -1, feedback?: Pending['feedback']) {
  const last = job.history[target]?.at(-1);
  job.pending = {
    grant: g.grant_id,
    tenant: g.tenant,
    checkpoint: uid(),
    lease: '',
    until: 0,
    attempts: 0,
    target,
    artifact_id: last?.artifact_id ?? '',
    base_version: last?.version ?? 0,
    feedback,
  };
  job.status = 'working';
  job.due = Date.now() + 60000;
}
// Trusted local adapter, never registered as tools. Tenant is provisioned by operator.
const queueJoin = `FROM jobs j JOIN grants g ON g.grant_id=json_extract(j.state,'$.pending.grant') WHERE g.tenant=? AND g.route='hermes'`;
function active(db: Database, tenant: string, id: string) {
  if (!valid(tenant) || !valid(id)) deny();
  const { g, scope } = checkGrant(db.prepare(`SELECT g.* ${queueJoin} AND j.id=?`).get(tenant, id));
  const job = load(db, scope, id),
    p = job.pending;
  if (!p || p.tenant !== tenant || job.id !== id || !job.specialist || job.status !== 'working')
    deny();
  return { g, scope, job, p };
}
function ticket(job: Job, p: Pending) {
  return {
    work_id: job.id,
    checkpoint: p.checkpoint,
    lease: p.lease,
    until: p.until,
    artifact_id: p.artifact_id,
    base_version: p.base_version,
    feedback: p.feedback,
    source: 'sample-intake:v1',
  };
}
export function pullDraft(tenant: string) {
  return transaction((db) => {
    const now = Date.now();
    const row = db
      .prepare(
        `SELECT j.id ${queueJoin} AND g.expires>? AND json_extract(j.state,'$.pending.until')<=? ORDER BY j.rowid LIMIT 1`,
      )
      .get(tenant, now, now);
    if (!row) return null;
    const { job, p, g, scope } = active(db, tenant, row.id);
    job.updated = Date.now();
    if (p.attempts >= 2) {
      delete job.pending;
      job.status = 'failed';
      job.due = null;
      save(db, scope, job, false);
      return null;
    }
    p.attempts++;
    p.lease = uid();
    job.due = p.until = Math.min(g.expires, job.updated + 60000);
    save(db, scope, job, false);
    if (p.until <= Date.now()) deny();
    return ticket(job, p);
  });
}
export function completeDraft(tenant: string, claim: ReturnType<typeof ticket>, pair: unknown) {
  if (
    !Array.isArray(pair) ||
    pair.length !== 2 ||
    ![0, 1].every(
      (i) =>
        typeof pair[i] === 'string' &&
        /^[A-Za-z0-9 ]{4,31}$/.test(pair[i]) &&
        pair[i]
          .toLowerCase()
          .split(' ')
          .includes(i ? 'brief' : 'audio'),
    ) ||
    pair[0].toLowerCase() === pair[1].toLowerCase()
  )
    deny();
  transaction((db) => {
    const { job, p, g, scope } = active(db, tenant, claim.work_id);
    const expected = ticket(job, p);
    if (
      !p.lease ||
      p.until <= Date.now() ||
      (Object.keys(expected) as (keyof typeof expected)[]).some((k) => expected[k] !== claim[k])
    )
      deny();
    if (p.target === -1) {
      if (job.history.length || p.base_version !== 0) deny();
      job.history = [0, 1].map((i) => [render(g, i, undefined, undefined, pair[i])]);
    } else {
      const versions = job.history[p.target],
        last = versions.at(-1);
      if (
        !last ||
        last.artifact_id !== p.artifact_id ||
        last.version !== p.base_version ||
        !p.feedback ||
        versions.length >= 8
      )
        deny();
      const next = render(g, p.target, last, p.feedback, pair[p.target]);
      if (next.copy === last.copy) deny('No change');
      versions.push(next);
    }
    delete job.pending;
    job.status = 'delivered';
    job.updated = Date.now();
    job.due = null;
    save(db, scope, job, false);
    if (Math.min(g.expires, p.until) <= Date.now()) deny();
  });
}
// Worker-side one-shot pump. The capability takes no arguments: only one fixture
// is supported. Failure leaves a durable leased checkpoint, never a fallback.
export async function consumeDraft(tenant: string, sampleIntake: () => Promise<unknown>) {
  const claim = pullDraft(tenant);
  if (!claim) return false;
  const pair = await sampleIntake();
  completeDraft(tenant, claim, pair);
  return true;
}
