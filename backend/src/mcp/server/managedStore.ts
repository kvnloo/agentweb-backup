import { createHash, randomBytes } from 'node:crypto';
import type AWS from 'aws-sdk';
class Refusal extends Error {}
export function validateSpecialistEdit(copy: string, feedback: string) {
  if ((feedback === 'shorter' && !copy.includes(' ')) || (feedback === 'bolder' && copy.endsWith('!'))) {
    deny('No change');
  }
}

function deny(reason = 'Draft work unavailable'): never {
  throw new Refusal(reason);
}
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const uid = () => randomBytes(16).toString('hex');
const token = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/;
const valid = (v: unknown): v is string => typeof v === 'string' && token.test(v);
interface Grant {
  shared_id?: string;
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
function authorize(ctx: any) {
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
  return { subject: ctx.userId, client: `${ctx.authMethod}:${client}` };
}
function checkGrant(g: Grant) {
  if (
    !g ||
    (g.shared_id !== undefined && !valid(g.shared_id)) ||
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
  const scope = hash([
    g.tenant,
    g.subject,
    g.shared_id ? ['shared', g.shared_id] : ['private', g.client, g.grant_id],
    g.project,
    g.source,
    g.brand,
  ]);
  return { g, scope };
}

const ref = { type: 'string', pattern: token.source };
const work = { work_id: ref };
export const schemas = {
  request_work: {
    goal: { enum: ['two draft ad concepts'] },
    project_ref: ref,
    source_refs: { type: 'array', items: ref, minItems: 1, maxItems: 1 },
    constraints: { enum: ['draft only'] },
    request_key: ref,
  },
  get_work: work,
  revise_work: {
    ...work,
    artifact_id: ref,
    base_version: { type: 'integer', minimum: 1 },
    feedback: { enum: ['shorter', 'bolder'] },
    request_key: ref,
  },
  cancel_work: { ...work, request_key: ref },
};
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
  review?: {
    owner: string;
    accepted_by: string | null;
    status: 'open' | 'resolved' | 'cancelled';
    checkpoint: 'approve_template';
  };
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
interface Pending {
  client: string;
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
    client: g.client,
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

type Principal = Pick<Grant, 'subject' | 'client'>;
export type Binding = Principal & Pick<Grant, 'tenant' | 'grant_id'>;
const partition = (p: Principal) => 'P#' + hash([p.subject, p.client]);
export function grantItem(g: Grant) {
  if (
    !valid(g.subject) ||
    typeof g.client !== 'string' ||
    !/^(oauth|api_key):[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/.test(g.client) ||
    typeof g.brand !== 'string'
  )
    deny();
  checkGrant(g);
  return { pk: partition(g), sk: 'GRANT', grant: g };
}
interface State {
  jobs: Job[];
  receipts: { key: string; digest: string; job: string }[];
}
function load(s: State, id: string) {
  return s.jobs.find((j) => j.id === id) ?? deny();
}
export class ManagedStore {
  constructor(
    private db: AWS.DynamoDB.DocumentClient,
    private table: string,
  ) {
    if (!['AW-ManagedWork', 'Dev-AW-ManagedWork'].includes(table)) deny();
  }
  private async read(pk: string, sk: string) {
    return (
      await this.db
        .get({
          TableName: sk === 'GRANT' ? this.table + 'Grants' : this.table,
          Key: { pk, sk },
          ConsistentRead: true,
        })
        .promise()
    ).Item;
  }
  // Callback is synchronous, side-effect free outside this isolated snapshot, and replayable.
  private async change<T>(p: Principal, fn: (state: State, g: Grant) => T): Promise<T> {
    let initial: string | undefined;
    const authPk = partition(p),
      TableName = this.table;
    for (let attempt = 0; attempt < 4; attempt++)
      try {
        const g: Grant = (await this.read(authPk, 'GRANT'))?.grant;
        if (!g || g.subject !== p.subject || g.client !== p.client || grantItem(g).pk !== authPk)
          deny();
        const { scope } = checkGrant(g),
          pk = 'S#' + scope,
          sk = 'V1';
        const identity = hash([scope, g.grant_id, g.route]);
        initial ??= identity;
        if (identity !== initial) deny();
        const old = await this.read(pk, sk);
        if (old && (typeof old.body !== 'string' || old.etag !== hash([pk, sk, old.body]))) deny();
        const state: State = old ? JSON.parse(old.body) : { jobs: [], receipts: [] };
        const before = JSON.stringify(state),
          result = fn(state, g),
          body = JSON.stringify(state);
        if (body === before) {
          const fresh = (await this.read(authPk, 'GRANT'))?.grant;
          if (!fresh || hash(fresh) !== hash(g) || g.expires <= Date.now()) deny();
          return result;
        }
        if (Buffer.byteLength(body) > 300 * 1024 || g.expires <= Date.now()) deny();
        await this.db
          .transactWrite({
            ClientRequestToken: uid(),
            TransactItems: [
              {
                ConditionCheck: {
                  TableName: this.table + 'Grants',
                  Key: { pk: authPk, sk: 'GRANT' },
                  ConditionExpression: '#g = :g AND #g.#exp > :now',
                  ExpressionAttributeNames: { '#g': 'grant', '#exp': 'expires' },
                  ExpressionAttributeValues: { ':g': g, ':now': Date.now() },
                },
              },
              {
                Put: {
                  TableName,
                  Item: { pk, sk, body, etag: hash([pk, sk, body]) },
                  ...(old
                    ? {
                        ConditionExpression: 'etag = :old',
                        ExpressionAttributeValues: { ':old': old.etag },
                      }
                    : { ConditionExpression: 'attribute_not_exists(pk)' }),
                },
              },
            ],
          })
          .promise();
        return result;
      } catch (e: any) {
        if (e instanceof Refusal) throw e;
        if (!['TransactionCanceledException', 'TransactionConflictException'].includes(e?.code))
          deny();
        await new Promise((r) => setTimeout(r, 10 * (attempt + 1) + Math.random() * 20));
      }
    return deny();
  }
  async execute(op: Op, args: any, ctx: any) {
    if (!Object.prototype.hasOwnProperty.call(schemas, op)) deny();
    const digest = validate(op, args);
    args = JSON.parse(JSON.stringify(args));
    return this.change(authorize(ctx), (state, g) => {
      if (op === 'get_work') return view(load(state, args.work_id));
      const key = hash([op, args.request_key]);
      const prior = state.receipts.find((r) => r.key === key);
      if (prior) {
        if (prior.digest !== digest) deny('Request key conflict');
        return view(load(state, prior.job));
      }
      const now = Date.now();
      let job: Job;
      if (op === 'request_work') {
        if ((args.project_ref ?? g.project) !== g.project || args.source_refs[0] !== g.source)
          deny('Choose the approved project and versioned source');
        if (state.jobs.length >= 10) deny('Pilot limit reached');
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
        if (manual)
          job.review = {
            owner: g.owner,
            accepted_by: null,
            status: 'open',
            checkpoint: 'approve_template',
          };
        state.jobs.push(job);
      } else {
        job = load(state, args.work_id);
        if (job.status === 'cancelled') deny('Work cancelled');
        if (op === 'cancel_work') {
          delete job.pending;
          job.status = 'cancelled';
          if (job.review?.status === 'open') job.review.status = 'cancelled';
          job.due = null;
        } else {
          if (job.status !== 'delivered' || g.route !== (job.specialist ? 'hermes' : 'template'))
            deny('Draft capacity required');
          const i = job.history.findIndex((h) => h[0].artifact_id === args.artifact_id);
          if (i < 0) deny('Select a returned artifact ID');
          const versions = job.history[i];
          const last = versions[versions.length - 1];
          if (last.version !== args.base_version)
            deny(`Stale edit; latest version ${last.version}`);
          if (versions.length >= 8) deny('Revision limit reached');
          if (job.specialist) validateSpecialistEdit(last.copy, args.feedback);
          if (job.specialist) enqueue(job, g, i, args.feedback);
          else {
            const next = render(g, i, last, args.feedback);
            if (next.copy === last.copy) deny('No change');
            versions.push(next);
          }
        }
        job.updated = now;
      }
      state.receipts.push({ key, digest, job: job.id });
      return view(job);
    });
  }

  // Internal callers supply an operator provisioned binding, never tool arguments.
  private bound<T>(b: Binding, fn: (s: State, g: Grant) => T) {
    return this.change(b, (s, g) => {
      if (b.tenant !== g.tenant || b.grant_id !== g.grant_id) deny();
      return fn(s, g);
    });
  }
  async pullDraft(b: Binding) {
    return this.bound(b, (s, g) => {
      if (g.route !== 'hermes') deny();
      const job = s.jobs.find(
        (j) =>
          j.pending &&
          j.pending.client === g.client &&
          j.pending.grant === g.grant_id &&
          j.pending.until <= Date.now(),
      );
      if (!job) return null;
      const p = active(job, g);
      job.updated = Date.now();
      if (p.attempts >= 2) {
        delete job.pending;
        job.status = 'failed';
        job.due = null;
        return null;
      }
      p.attempts++;
      p.lease = uid();
      job.due = p.until = Math.min(g.expires, job.updated + 60000);
      return ticket(job, p);
    });
  }
  async completeDraft(b: Binding, claim: ReturnType<typeof ticket>, pair: unknown) {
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
    return this.bound(b, (s, g) => {
      const job = load(s, claim.work_id),
        p = active(job, g);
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
      if (Math.min(g.expires, p.until) <= Date.now()) deny();
    });
  }
  async consumeDraft(b: Binding, sampleIntake: () => Promise<unknown>) {
    const claim = await this.pullDraft(b);
    if (!claim) return false;
    await this.completeDraft(b, claim, await sampleIntake());
    return true;
  }
  // authenticatedOwner comes ONLY from staff auth; omitted on scheduled reconciliation.
  async reconcileDraft(b: Binding, id: string, authenticatedOwner?: string) {
    return this.bound(b, (s, g) => {
      const job = load(s, id),
        r = job.review,
        now = Date.now();
      if (
        !r ||
        r.status !== 'open' ||
        r.checkpoint !== 'approve_template' ||
        job.status !== 'waiting_team' ||
        job.history.length ||
        !job.due ||
        ![g.owner, g.backup].includes(r.owner)
      )
        deny();
      if (job.due <= now && r.owner !== g.backup) {
        r.owner = g.backup;
        r.accepted_by = null;
        job.due = now + 3600000;
      } else {
        if (authenticatedOwner !== undefined) {
          if (authenticatedOwner !== r.owner) deny();
          r.accepted_by = r.owner;
        }
        if (g.route === 'template' && r.accepted_by === r.owner) {
          job.history = [[render(g, 0)], [render(g, 1)]];
          job.status = 'delivered';
          job.due = null;
          r.status = 'resolved';
        } else if (!authenticatedOwner) return;
      }
      job.updated = now;
    });
  }
}
function active(job: Job, g: Grant) {
  const p = job.pending;
  if (
    !p ||
    g.route !== 'hermes' ||
    p.client !== g.client ||
    p.grant !== g.grant_id ||
    p.tenant !== g.tenant ||
    !job.specialist ||
    job.status !== 'working'
  )
    deny();
  return p;
}
