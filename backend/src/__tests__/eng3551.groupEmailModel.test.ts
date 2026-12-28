/**
 * ENG-3551: the model in services/groupEmailPendingBatchService.ts, checked against random histories.
 *
 * Each history is weeks of sends, stops, resumes, edits, dismissals, repeats, crashes and changes to the list, by two people, through the real routes and
 * store. A judge that shares no code with the store watches what reaches the provider and what the answers claim:
 *   1. nobody gets the same text twice, while the email that brought it is unfinished or ended less than 24 hours ago, unless somebody chose "send to
 *      everyone again"; no email reaches a person twice at all; and a resume repeats nothing that another send did since it was created;
 *   2. nobody is called "already sent" who was not;
 *   3. every person a request is about is accounted for: emailed, or left out for a reason that is given;
 *   4. nobody who certainly did not get the email is ever unreachable: "send only to the others" gets it to every one of them, and to nobody else;
 *   5. in an outage a send tries six people in a row at most, and leaves at most three uncertain; an email that an
 *      outage stopped tries one. A sender that may not send is tried three times.
 */
jest.mock('../services/outreachPause', () => ({ ...jest.requireActual('../services/outreachPause'), assertOutreachNotPaused: jest.fn(async () => undefined), outreachPauseRefusal: jest.fn(async () => null) }));
jest.mock('../server', () => ({ io: { to: jest.fn().mockReturnValue({ emit: jest.fn() }), emit: jest.fn() }, app: {} }));
jest.mock('../controllers/templates', () => ({ createTemplate: jest.fn(), getTemplates: jest.fn(), getTemplate: jest.fn(), updateTemplate: jest.fn(), deleteTemplate: jest.fn(), publishTemplate: jest.fn() }));

const mockStore: { client: any } = { client: null };
jest.mock('aws-sdk', () => {
  const real = jest.requireActual('../__mocks__/aws-sdk').default;
  const DocumentClient = jest.fn(() => new Proxy({}, { get: (_t, op: string) => (...args: any[]) => mockStore.client[op](...args) }));
  const sdk = { ...real, DynamoDB: { ...real.DynamoDB, DocumentClient } };
  return { __esModule: true, ...sdk, default: sdk };
});

jest.mock('../services/db', () => ({
  crmDb: { getLeadListById: jest.fn(), getLeadById: jest.fn(), getLeadsByListId: jest.fn(), findAllLeadsByEmail: jest.fn().mockResolvedValue([]) },
  taskDb: { getTaskById: jest.fn() },
  subscriberDb: { getAllTaskSubscribers: jest.fn() },
  userDb: { getUserById: jest.fn().mockResolvedValue({ userId: 'owner', emailDomains: [{ domain: 'test.com' }] }) },
  orgDb: { getOrgMembers: jest.fn().mockResolvedValue([]) },
}));
jest.mock('../services/crmAccessControl', () => ({ ...jest.requireActual('../services/crmAccessControl'), canAccessCrmList: jest.fn(async () => true), canDestructiveCrmList: jest.fn(async () => true) }));
jest.mock('../services/emailEventsDb', () => ({ emailEventsDb: { getEventsByEmailDomain: jest.fn(), getEventsByEmailDomainAndLeadEmail: jest.fn() } }));
jest.mock('../services/agentModeService', () => ({ agentModeService: { searchWeb: jest.fn() } }));
jest.mock('../utils/llmService', () => ({ createLLMService: jest.fn(), LLMService: jest.fn() }));
jest.mock('../services/mailingAddress', () => ({ ...jest.requireActual('../services/mailingAddress'), getMailingAddress: jest.fn(async () => 'Acme, 1 Main St, Austin TX') }));
jest.mock('../services/settingsService', () => {
  const senders = [
    { id: 'gm-1', email: 'a@test.com', fromName: 'A', senderType: 'gmail', connectedAccountId: 'a@test.com' },
    { id: 'gm-2', email: 'b@test.com', fromName: 'B', senderType: 'gmail', connectedAccountId: 'b@test.com' },
    { id: 'rs-1', email: 'news@test.com', fromName: 'News' },
  ];
  const getSetting = async () => ({ settingValue: JSON.stringify({ senders }) });
  return { settingsService: { getSetting, getSettingConsistent: getSetting, setSetting: jest.fn() } };
});
const mockStoppedAmong = jest.fn();
jest.mock('../services/outreachStop', () => ({ ...jest.requireActual('../services/outreachStop'), stoppedAmong: (...a: any[]) => mockStoppedAmong(...a) }));
jest.mock('../services/leadListAlertService', () => ({ leadListAlertService: { handleLeadEvent: jest.fn() } }));
jest.mock('../utils/s3Utils', () => ({ uploadFileToS3: jest.fn() }));
jest.mock('../middleware/auth', () => ({ authenticateToken: (_q: any, _s: any, next: any) => next(), AuthenticatedRequest: {} }));
const mockSend = jest.fn();
jest.mock('../services/sendAsSender', () => ({ ...jest.requireActual('../services/sendAsSender'), sendAsSender: (...a: any[]) => mockSend(...a) }));

import router from '../routes/crm';
import { crmDb } from '../services/db';
import * as store from '../services/groupEmailPendingBatchService';
import { SenderDailyLimitExceededError } from '../services/senderUsageTracker';
import { InMemoryDynamo } from './helpers/inMemoryDynamo';

const TABLE = 'Dev-AW-Configs';
const HOUR = 60 * 60 * 1000;
const T0 = new Date('2026-12-28T10:00:00.000Z').getTime();
// Absent in versions before it: then every failure is unmarked, as it was.
let outcomes: any = { markNotSent: (e: any) => e, provesNotSent: () => false };
try { outcomes = jest.requireActual('../services/sendOutcome'); } catch { /* older version */ }
/** What sendAsSender does with a provider's error. */
const fromProvider = (err: Error) => (outcomes.provesNotSent(err) ? outcomes.markNotSent(err) : err);

/** The ways a provider can be down: the error, and whether the email went out all the same (null: nobody can know). */
const OUTAGES: Array<{ name: string; error: () => Error; sent: false | null }> = [
  { name: 'ENOTFOUND', error: () => Object.assign(new Error('getaddrinfo ENOTFOUND gmail'), { code: 'ENOTFOUND' }), sent: false },
  { name: 'ECONNREFUSED', error: () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED', syscall: 'connect' }), sent: false },
  { name: 'timeout', error: () => new Error('did not finish within 60s'), sent: null },
  { name: 'ECONNRESET', error: () => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), sent: null },
  { name: 'HTTP 503', error: () => Object.assign(new Error('unavailable'), { response: { status: 503 } }), sent: null },
  { name: 'HTTP 429', error: () => Object.assign(new Error('slow down'), { response: { status: 429 } }), sent: false },
  { name: 'HTTP 401', error: () => Object.assign(new Error('revoked'), { response: { status: 401 } }), sent: false },
];

function random(seed: number) {
  let a = seed;
  const next = () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { chance: (p: number) => next() < p, int: (n: number) => Math.floor(next() * n), pick: <T,>(xs: T[]): T => xs[Math.floor(next() * xs.length)] };
}

interface Delivery { address: string; text: string; at: number; email: string; sure: boolean }
type Features = { edits?: boolean; failures?: boolean; listChanges?: boolean; oldRecords?: boolean; crashes?: boolean; parallel?: boolean; ticks?: boolean; large?: boolean; outages?: boolean };

async function history(seed: number, features: Features, steps: number): Promise<{ sends: number; asked: number; outages: number; checked: number }> {
  const rnd = random(seed);
  const trace: string[] = [];
  const db = new InMemoryDynamo({ [TABLE]: { hash: 'userId', range: 'configId', indexes: { ConfigIdIndex: { hash: 'configId' } } } });
  mockStore.client = new db.documentClient();
  jest.setSystemTime(T0);
  let now = T0;
  const seen = { sends: 0, asked: 0, outages: 0, checked: 0 };
  // Kept, not only thrown: thrown inside a send, it would be taken for a failed send.
  let wrong: Error | null = null;
  const fail = (what: string): never => { wrong ??= new Error(`seed ${seed}: ${what}\n  ${trace.join('\n  ')}`); throw wrong; };

  let nextLead = 0;
  const lead = (address: string) => ({ leadId: `L${nextLead++}`, email: rnd.chance(0.2) ? address.toUpperCase() : address, createdAt: new Date(now).toISOString() });
  const newAddress = () => `p${nextLead}@x.com`;
  const size = features.large && rnd.chance(0.15) ? 52 + rnd.int(4) : 3 + rnd.int(9);
  let leads: any[] = [];
  for (let i = 0; i < size; i++) leads.push(lead(newAddress()));
  if (features.listChanges && rnd.chance(0.5)) leads.push(lead(leads[0].email));
  (crmDb.getLeadsByListId as jest.Mock).mockImplementation(async () => ({ items: leads.map((l) => ({ ...l })), lastEvaluatedKey: undefined }));

  // ---- the judge
  const person = (email: string) => email.trim().toLowerCase();
  const deliveries: Delivery[] = [];
  const endedAt = new Map<string, number>();
  const wasOpen = new Set<string>();
  /** Emails started by "send to everyone again", with the text that was chosen. */
  const chosenAgain = new Map<string, string>();
  /** From the raw table, only: which emails are unfinished, and which one is being sent. */
  const openEmails = () => db.items(TABLE)
    .filter((i) => !i.idle && (i.configId === 'pending:current' || i.configId.startsWith('pending:waiting:') || i.configId.startsWith('groupEmailPendingBatch:')))
    .map((i) => String(i.createdAt));
  const lookAtEmails = () => {
    const open = new Set(openEmails());
    for (const e of wasOpen) if (!open.has(e) && !endedAt.has(e)) endedAt.set(e, now);
    for (const e of open) wasOpen.add(e);
  };
  const remembered = (d: Delivery) => !endedAt.has(d.email) || now - endedAt.get(d.email)! < 24 * HOUR;
  const judge = (address: string, text: string, email: string) => {
    for (const d of deliveries) {
      if (d.address !== address) continue;
      if (d.email === email) fail(`${address} got the email ${email} twice`);
      if (d.text !== text) continue;
      if (d.at > new Date(email).getTime()) fail(`${address} got "${text}" from ${email} although another send had brought it since that was created`);
      if (chosenAgain.get(email) !== text && remembered(d)) {
        fail(`${address} got "${text}" twice unasked: ${((now - d.at) / HOUR).toFixed(1)} h after ${d.email}, which ${endedAt.has(d.email) ? `ended ${((now - endedAt.get(d.email)!) / HOUR).toFixed(1)} h ago` : 'is unfinished'}`);
      }
    }
  };
  const reallyGot = (address: string, text: string) => deliveries.some((d) => d.address === address && d.text === text && d.sure);

  // ---- the provider
  let left = Infinity; // sends before the daily cap
  let again = false;
  let hangAt = -1;
  let outage: { kind: (typeof OUTAGES)[number]; after: number; length: number } | null = null;
  let wake: Array<() => void> = [];
  /** Emails that stopped because the provider was down, as the page showed them. */
  const stoppedByOutage = new Set<string>();
  const seeRun = () => {
    const run = String(db.items(TABLE).find((i) => i.configId === 'pending:progress')?.runId);
    const email = String(db.items(TABLE).find((i) => i.configId === 'pending:current')?.createdAt);
    if (down.run !== run) down = { run, inARow: 0, uncertain: 0, patient: !stoppedByOutage.has(email) };
  };
  let down = { run: '', inARow: 0, uncertain: 0, patient: true };
  mockSend.mockImplementation(async (_u: string, _s: any, m: any) => {
    const email = String(db.items(TABLE).find((i) => i.configId === 'pending:current')?.createdAt);
    const address = person(m.to);
    if (again && !wasOpen.has(email)) chosenAgain.set(email, m.subject);
    wasOpen.add(email);
    if (left <= 0) throw new SenderDailyLimitExceededError('gm-1', 1);
    left--;
    if (outage && outage.after-- <= 0 && outage.length-- > 0) {
      const { kind } = outage;
      seeRun();
      down.inARow++;
      if (kind.sent === null) down.uncertain++;
      const most = kind.name === 'HTTP 401' ? 3 : down.patient ? 6 : 1; // 401 is the sender, not the provider: never waited for
      if (down.inARow > most || down.uncertain > 3) fail(`sent into the outage ${down.inARow} times in a row, ${down.uncertain} of them uncertain (${down.patient ? 'a new send' : 'after an outage'})`);
      if (kind.sent === null) {
        judge(address, m.subject, email);
        deliveries.push({ address, text: m.subject, at: now, email, sure: false });
      }
      throw fromProvider(kind.error());
    }
    seeRun();
    Object.assign(down, { inARow: 0, uncertain: 0, patient: true });
    if (features.failures && rnd.chance(0.08)) throw fromProvider(Object.assign(new Error('no such mailbox'), { response: { status: 422 } }));
    judge(address, m.subject, email);
    const uncertain = features.failures && rnd.chance(0.06);
    const hang = hangAt >= 0 && hangAt-- === 0;
    const delivery = { address, text: m.subject, at: now, email, sure: !uncertain && !hang };
    deliveries.push(delivery);
    if (hang) await new Promise<void>((r) => wake.push(r));
    if (uncertain) throw new Error('socket hang up');
    delivery.sure = true;
  });

  // ---- the people
  const texts = features.edits ? ['A', 'B', 'C'] : ['A'];
  const known: any[] = []; // batches somebody still has on the screen, also stale ones
  const call = async (method: string, path: string, body: any, user: string) => {
    const layer = (router as any).stack.find((r: any) => r.route?.path === `/lists/:listId/group-email/${path}` && r.route?.methods?.[method]);
    const out: { status: number; body: any } = { status: 200, body: undefined };
    const res: any = { status: (s: number) => { out.status = s; return res; }, json: (b: any) => { out.body = JSON.parse(JSON.stringify(b)); return res; } };
    await layer.route.stack[layer.route.stack.length - 1].handle({ user: { userId: user, email: `${user}@test.com` }, params: { listId: 'list-1' }, query: {}, body }, res, jest.fn());
    return out;
  };
  const idle = async () => {
    for (let i = 0; i < 3000; i++) {
      if (!db.items(TABLE).some((x) => x.configId === 'pending:progress')) break;
      await new Promise((r) => setImmediate(r));
    }
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); // what a send tidies up after its end
  };
  const peopleOf = (named: string[] | undefined) => new Set(leads.filter((l) => !named || named.includes(l.leadId)).map((l) => person(l.email)));
  /** The answer of a send in the request, and the list page right after it, name the same people as still owed. */
  const checkOwed = async (answer: { status: number; body: any }) => {
    if (answer.status !== 200 || answer.body.alreadySent || !answer.body.skippedLeadIds) return;
    const open = db.items(TABLE).filter((i) => i.configId === 'pending:current' && !i.idle && !i.backgroundRunId);
    const owed = open.length > 0 ? open[0].skippedLeadIds : [];
    if (answer.body.total > 0 && JSON.stringify(owed) !== JSON.stringify(answer.body.skippedLeadIds)) fail(`the answer names ${answer.body.skippedLeadIds} as still owed, the record ${owed}`);
  };
  const checkAnswer = (body: any, answer: { status: number; body: any }) => {
    const named = body.leadIds as string[] | undefined;
    const about = peopleOf(named);
    const got = [...about].filter((a) => reallyGot(a, body.subject)).length;
    if (answer.status >= 500) fail(`answered ${answer.status} ${JSON.stringify(answer.body)}`);
    if (answer.body.code === 'GROUP_EMAIL_REPEAT') {
      seen.asked++;
      const { alreadySentCount, notYetSentCount, uncertainCount = 0 } = answer.body;
      if (alreadySentCount > got) fail(`says ${alreadySentCount} already got "${body.subject}", but ${got} did`);
      if (alreadySentCount + notYetSentCount + uncertainCount !== about.size) fail(`speaks of ${alreadySentCount} + ${uncertainCount} + ${notYetSentCount} people, but there are ${about.size}`);
    } else if (answer.status < 300 && !answer.body.alreadySent && answer.body.skippedAlreadySent !== undefined) {
      if (answer.body.skippedAlreadySent > got) fail(`left out ${answer.body.skippedAlreadySent} as already sent, but ${got} were`);
      const leadsNamed = leads.filter((l) => !named || named.includes(l.leadId)).length;
      const { total, skippedDuplicate, skippedAlreadySent, skippedMaybeSent } = answer.body;
      if (!body.resumeOf && total + skippedDuplicate + skippedAlreadySent + skippedMaybeSent !== leadsNamed) fail(`accounts for ${total}+${skippedDuplicate}+${skippedAlreadySent}+${skippedMaybeSent} of ${leadsNamed} leads`);
    }
  };
  const send = async (body: any, user: string) => {
    seen.sends++;
    const request = { senderId: 'gm-1', senderEmail: 'a@test.com', senderName: 'A', htmlContent: '<p>Hi</p>', ...body };
    const before = db.items(TABLE).length;
    const answer = await call('post', 'send', request, user);
    trace.push(`${((now - T0) / HOUR).toFixed(1)}h ${user} send ${JSON.stringify(body)} (cap ${left}) -> ${answer.status} ${JSON.stringify({ ...answer.body, message: undefined, failureReasons: undefined })} [${before}]`);
    return { body: request, answer };
  };

  if (features.oldRecords) {
    // An email of the old version, by one or both people: part of the list got it, and nothing says who.
    for (const user of rnd.chance(0.3) ? ['owner', 'mate'] : [rnd.pick(['owner', 'mate'])]) {
      const createdAt = new Date(T0 - (1 + rnd.int(200)) * HOUR - (user === 'mate' ? 1 : 0)).toISOString();
      leads = leads.map((l) => ({ ...l, createdAt: '2026-01-01T00:00:00.000Z' }));
      const chosen = leads.filter(() => rnd.chance(0.9));
      const reached = rnd.int(chosen.length);
      for (const l of chosen.slice(0, reached)) deliveries.push({ address: person(l.email), text: 'A', at: new Date(createdAt).getTime(), email: createdAt, sure: true });
      const owed = chosen.slice(reached);
      db.seed(TABLE, { userId: user, configId: 'groupEmailPendingBatch:list-1', senderId: 'gm-1', senderEmail: 'a@test.com', senderName: 'A', subject: 'A', htmlContent: '<p>Hi</p>',
        skippedLeadIds: owed.map((l) => l.leadId), sentSoFar: reached, totalOriginal: chosen.length, createdAt, updatedAt: createdAt });
      wasOpen.add(createdAt);
      trace.push(`old email of ${user} from ${createdAt}: ${reached} of ${chosen.length} got it, owed ${owed.map((l) => l.leadId)}`);
    }
  }

  /** Tries it on a copy: the store and the judge are put back afterwards. */
  const checkReachable = async (text: string) => {
    if (db.items(TABLE).some((i) => i.configId === 'pending:progress')) return;
    if (!deliveries.some((d) => d.text === text)) return;
    const table = db.tables.get(TABLE)!;
    const saved = { items: new Map(table), deliveries: deliveries.length, wasOpen: [...wasOpen], endedAt: [...endedAt], chosenAgain: [...chosenAgain], left, outage };
    const without = [...peopleOf(undefined)].filter((a) => !deliveries.some((d) => d.address === a && d.text === text));
    left = Infinity;
    outage = null;
    const quiet = features.failures;
    features.failures = false;
    const answer = await call('post', 'send', { senderId: 'gm-1', senderEmail: 'a@test.com', senderName: 'A', htmlContent: '<p>Hi</p>', subject: text, repeat: 'skip' }, 'owner');
    await idle();
    features.failures = quiet;
    const now2 = deliveries.slice(saved.deliveries).map((d) => d.address);
    const missed = without.filter((a) => !now2.includes(a));
    seen.checked++;
    if (missed.length > 0) fail(`${missed.length} people certainly did not get "${text}" (${missed.slice(0, 4)}), and "send only to the others" does not reach them: ${answer.status} ${JSON.stringify(answer.body).slice(0, 300)}`);
    table.clear();
    for (const [k, v] of saved.items) table.set(k, v);
    deliveries.length = saved.deliveries;
    wasOpen.clear(); saved.wasOpen.forEach((e) => wasOpen.add(e));
    endedAt.clear(); saved.endedAt.forEach(([k, v]) => endedAt.set(k, v));
    chosenAgain.clear(); saved.chosenAgain.forEach(([k, v]) => chosenAgain.set(k, v));
    ({ left, outage } = saved);
  };

  for (let step = 0; step < steps; step++) {
    now += rnd.pick([1000, 60_000, 60_000, HOUR, HOUR, 5 * HOUR, 11 * HOUR, 23 * HOUR, 25 * HOUR, 60 * HOUR]);
    jest.setSystemTime(now);
    const user = rnd.pick(['owner', 'mate']);
    const batch = (await call('get', 'pending', {}, user)).body.batch;
    if (batch) known.push(batch);
    left = rnd.chance(0.4) ? Infinity : rnd.int(leads.length);
    again = false;
    outage = null;
    if (features.outages && rnd.chance(0.3)) {
      outage = { kind: rnd.pick(OUTAGES), after: rnd.int(leads.length), length: 1 + rnd.int(leads.length) };
      seen.outages++;
      trace.push(`the provider is down (${outage.kind.name}) after ${outage.after} sends, for ${outage.length}`);
    }
    const what = rnd.int(100);

    if (what < 12 && features.listChanges) {
      const i = rnd.int(leads.length);
      const change = rnd.int(5);
      if (change === 0) leads.push(lead(newAddress()));
      else if (change === 1) leads.unshift(lead(rnd.pick(leads).email));
      else if (change === 2 && leads.length > 2) leads.splice(i, 1);
      else if (change === 3) leads[i] = { ...leads[i], email: rnd.chance(0.5) ? newAddress() : rnd.pick(leads).email };
      else leads = leads.map((l) => lead(person(l.email)));
      nextLead++;
      trace.push(`list is now ${leads.map((l) => `${l.leadId}=${l.email}`).join(' ')}`);
    } else if (what < 12 && features.oldRecords) {
      leads.push(lead(newAddress()));
      trace.push(`added ${leads[leads.length - 1].email}`);
    } else if (what < 45 && known.length > 0) {
      const b = rnd.chance(0.75) ? known[known.length - 1] : rnd.pick(known);
      const body = { subject: features.edits && rnd.chance(0.3) ? rnd.pick(texts) : b.subject, leadIds: b.skippedLeadIds, ...(rnd.chance(0.8) ? { resumeOf: b.createdAt } : {}) };
      const { answer } = await send(body, user);
      await idle();
      checkAnswer({ ...body, resumeOf: 'x' }, answer.body?.code === 'GROUP_EMAIL_REPEAT' ? { status: 200, body: { alreadySent: true } } : answer);
    } else if (what < 53 && batch) {
      await call('delete', 'pending', {}, user);
      trace.push(`${((now - T0) / HOUR).toFixed(1)}h ${user} dismisses ${batch?.createdAt}`);
    } else if (what < 60 && features.crashes) {
      hangAt = rnd.int(4);
      left = Infinity;
      const hung = call('post', 'send', { senderId: 'gm-1', senderEmail: 'a@test.com', senderName: 'A', htmlContent: '<p>Hi</p>', subject: rnd.pick(texts), repeat: 'skip' }, user);
      await Promise.race([hung, (async () => { for (let i = 0; i < 400 && wake.length === 0; i++) await new Promise((r) => setImmediate(r)); })()]);
      hangAt = -1;
      trace.push(`${((now - T0) / HOUR).toFixed(1)}h ${user} a send hangs: ${wake.length > 0}`);
      if (wake.length > 0) {
        now += 3 * 60_000;
        jest.setSystemTime(now);
        if (rnd.chance(0.5)) {
          await send({ subject: rnd.pick(texts), repeat: 'skip' }, 'mate'); // takes over, while the first may wake up
        } else await call('delete', 'pending', {}, user);
        lookAtEmails();
        left = Infinity; // a replaced run that went on would be seen
        wake.forEach((w) => w());
        wake = [];
        for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
      }
    } else {
      const named = features.ticks && rnd.chance(0.3) ? leads.filter(() => rnd.chance(0.4)).map((l) => l.leadId) : undefined;
      const body: any = { subject: rnd.pick(texts), ...(named && named.length > 0 ? { leadIds: named } : {}) };
      const choice = rnd.int(10);
      if (choice < 4) body.repeat = 'skip';
      if (choice === 4) { body.repeat = 'send'; again = true; }
      if (features.parallel && rnd.chance(0.15) && !again) {
        const both = await Promise.all([send(body, 'owner'), send({ ...body, subject: rnd.pick(texts) }, 'mate')]);
        await idle();
        if (both.every((b) => b.answer.status < 300 && b.answer.body.sent > 0)) trace.push('both sent');
      } else {
        const { answer } = await send(body, user);
        checkAnswer(body, answer);
        await idle();
        await checkOwed(answer);
      }
    }
    await idle(); // or the judge would only see the end of a background send after the clock has moved on
    lookAtEmails();
    stoppedByOutage.clear();
    for (const i of db.items(TABLE)) if (i.stopReason === 'provider_unreachable') stoppedByOutage.add(String(i.createdAt));
    outage = null;
    if (features.outages && !wrong && rnd.chance(0.4)) await checkReachable(rnd.pick(texts));
    if (wrong) throw wrong;
  }
  return seen;
}

async function histories(from: number, count: number, features: Features, steps = 25) {
  let sends = 0;
  let asked = 0;
  let outages = 0;
  let checked = 0;
  for (let seed = from; seed < from + count; seed++) {
    const seen = await history(seed, { ...features }, steps);
    sends += seen.sends;
    asked += seen.asked;
    outages += seen.outages;
    checked += seen.checked;
  }
  expect(sends).toBeGreaterThan(count * 5); // the histories do something
  expect(asked).toBeGreaterThan(count);
  if (features.outages) {
    expect(outages).toBeGreaterThan(count * 3);
    expect(checked).toBeGreaterThan(count * 3);
  }
}

beforeEach(() => {
  jest.useFakeTimers({ now: T0, doNotFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'nextTick', 'queueMicrotask', 'performance', 'hrtime'] });
  Object.assign((store as any).GROUP_EMAIL_STORE_RETRY, { attempts: 8, baseDelayMs: 0, maxDelayMs: 0 });
  mockStoppedAmong.mockResolvedValue(new Map());
  (crmDb.getLeadListById as jest.Mock).mockImplementation(async (listId: string) => ({ listId, userId: 'owner' }));
  (crmDb.findAllLeadsByEmail as jest.Mock).mockResolvedValue([]);
  for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  // A pause of the send takes no time here. How long it is has its own tests.
  const real = global.setTimeout;
  jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...rest: any[]) => (ms && ms >= 1000 ? setImmediate(fn) : real(fn, ms, ...rest))) as any);
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const RUNS = Number(process.env.GROUP_EMAIL_HISTORIES || 200);
const LONG = 600_000;

it('one text, stops over many days, resumes, dismissals and repeats', () => histories(1, RUNS, {}), LONG);
it('the same with edits, ticked leads and refused or uncertain sends', () => histories(10_000, RUNS, { edits: true, ticks: true, failures: true }), LONG);
it('the same with corrected, duplicated, deleted and imported leads', () => histories(20_000, RUNS, { edits: true, ticks: true, listChanges: true }), LONG);
it('the same after emails of the old version', () => histories(30_000, RUNS, { ticks: true, edits: true, oldRecords: true }), LONG);
it('outages of every kind and length: everyone they hit can still be reached', () => histories(50_000, RUNS, { ticks: true, outages: true, large: true }), LONG);
it('everything together, with crashes, outages and two people at once', () => histories(40_000, RUNS, { outages: true, edits: true, ticks: true, failures: true, listChanges: true, crashes: true, parallel: true, large: true }), LONG);
