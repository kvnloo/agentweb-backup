/**
 * ENG-3628: a body the global parsers can't read is the caller's mistake. It must not be answered 500 (which tells an agent to send the same
 * call again) or reported as a server error. Boots the REAL app, because the parsers and the error handler are both set up there.
 */
jest.mock('aws-sdk', () => ({
  config: { update: jest.fn() },
  EC2: jest.fn(() => ({})),
  SSM: jest.fn(() => ({})),
  IAM: jest.fn(() => ({})),
  DynamoDB: {
    DocumentClient: jest.fn(() => ({
      query: jest.fn().mockReturnThis(),
      put: jest.fn().mockReturnThis(),
      delete: jest.fn().mockReturnThis(),
      get: jest.fn().mockReturnThis(),
      update: jest.fn().mockReturnThis(),
      scan: jest.fn().mockReturnThis(),
      promise: jest.fn(),
    })),
  },
  S3: jest.fn(() => ({
    getObject: jest.fn().mockReturnThis(),
    putObject: jest.fn().mockReturnThis(),
    promise: jest.fn(),
  })),
  SES: jest.fn(() => ({})),
}));

jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn(), getUserByEmail: jest.fn(), getAllUsers: jest.fn() }, taskDb: {}, subscriberDb: {} }));
jest.mock('../utils/errorReporter', () => ({ ...jest.requireActual('../utils/errorReporter'), reportUIError: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../utils/secretsManager', () => ({
  getMetaAccessToken: jest.fn().mockResolvedValue('mock-token'),
  getSecret: jest.fn().mockResolvedValue('mock-secret'),
}));

import request from 'supertest';
import app from '../app';
import { reportUIError } from '../utils/errorReporter';

const TOOL_CALL = '/api/meta-toolkit/tools/meta_ads_read/call';
const post = (path = TOOL_CALL) => request(app).post(path).set('Content-Type', 'application/json');

describe('a body the server cannot read (ENG-3628)', () => {
  let logged: jest.SpyInstance[];
  beforeEach(() => {
    (reportUIError as jest.Mock).mockClear();
    logged = (['error', 'warn', 'log'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => undefined));
  });
  afterEach(() => logged.forEach((spy) => spy.mockRestore()));
  const log = () => logged.flatMap((spy) => spy.mock.calls.flat().map((x) => (x instanceof Error ? x.stack : String(x)))).join('\n');

  it.each([
    ['broken JSON on the Zoma tool route', 400, () => post().send('{"args": secret-value}')],
    ['broken JSON on the Zoma MCP route', 400, () => post('/api/meta-toolkit/mcp').send('{"args": secret-value}')],
    ['broken JSON on a path that does not exist', 400, () => post('/no/such/path').send('secret-value')],
    ['an unsupported encoding', 415, () => post().set('Content-Encoding', 'compress').send('secret-value')],
    ['an unsupported character set', 415, () => request(app).post(TOOL_CALL).set('Content-Type', 'application/json; charset=x-nope').send('{"a":"secret-value"}')],
    ['a body that says it is gzip and is not', 400, () => post().set('Content-Encoding', 'gzip').send('secret-value')],
  ])('answers %s with %i, with no error report and none of the body in the log', async (_what, status, send) => {
    const res = await send();
    expect({ status: res.status, body: res.body }).toEqual({ status, body: { error: 'Invalid request' } });
    expect(reportUIError).not.toHaveBeenCalled();
    expect(log()).toContain('Unreadable request body: POST ');
    expect(log()).not.toMatch(/secret-value|Unhandled route error/);
  });

  it.each([
    '/api/webhooks/whatsapp',
    '/api/webhooks/unipile',
    '/api/stripe/webhook',
    '/api/slack/events',
    '/api/crm/clay/list-1/webhook',
    '/api/webhooks/forward-lead',
    '/api/leads/public/list-1', // the same handler under another address (ENG-3636)
    '/api/leads/public/list-1/',
    '/api/crm/public/leads/list-1', // the other public address for leads (ENG-3636)
  ])('still answers 500 and reports an unreadable delivery to %s, so the sender resends it', async (path) => {
    const res = await post(path).set('Content-Encoding', 'gzip').send('{"event":"x"}');
    expect(res.status).toBe(500);
    expect(reportUIError).toHaveBeenCalledTimes(1);
  });

  it.each(['/api/leads/public/list-1', '/api/crm/public/leads/list-1'])('answers 400 with no report to an unreadable PUT on %s, which only takes POST', async (path) => {
    const res = await request(app).put(path).set('Content-Type', 'application/json').send('{"email": ');
    expect(res.status).toBe(400);
    expect(reportUIError).not.toHaveBeenCalled();
  });

  it('answers too many form fields with 413', async () => {
    const res = await request(app).post(TOOL_CALL).type('form').send('a=1' + '&a=1'.repeat(1200));
    expect({ status: res.status, body: res.body }).toEqual({ status: 413, body: { error: 'Request too large' } });
    expect(reportUIError).not.toHaveBeenCalled();
  });

  it.each([
    ['a plain crash', new Error('boom')],
    ['an error that carries a 4xx status, such as a failed AWS or axios call', Object.assign(new Error('boom'), { status: 400, code: 'ValidationException' })],
    ['a parser error that is the server\'s own fault', Object.assign(new Error('boom'), { status: 500, type: 'stream.not.readable' })],
  ])('still answers 500 and reports %s', async (_what, error) => {
    const handler = (app as any)._router.stack.map((l: any) => l.handle).filter((h: any) => h.length === 4).pop();
    const res = { headersSent: false, status: jest.fn().mockReturnThis(), json: jest.fn() };
    handler(error, { method: 'POST', path: '/x' }, res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(500);
    expect(reportUIError).toHaveBeenCalledTimes(1);
  });
});
