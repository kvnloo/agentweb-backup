/**
 * Starting a browser run spends on AgentWeb's account: an account over its usage limit is refused before the run is
 * queued. The real admission runs; only the account's usage lookup is stubbed.
 */
import express from 'express';
import request from 'supertest';

const mockCheckTokenUsage = jest.fn();
const mockExecuteTask = jest.fn((_req: any, res: any) => res.status(200).end());
const mockCreateRevision = jest.fn((_req: any, res: any) => res.status(200).end());

jest.mock('../services/tokenUsageService', () => ({
  TURN_ADMISSION: { recordAdmission: true },
  checkTokenUsage: (...a: any[]) => mockCheckTokenUsage(...a),
  toCustomerTokenUsage: (status: any) => status,
}));
jest.mock('../middleware/auth', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: 'user123', isAdmin: false };
    next();
  },
}));
jest.mock('../controllers/tasks', () => {
  const noop = (_req: any, res: any) => res.status(200).end();
  return new Proxy(
    {
      __esModule: true,
      executeTask: (req: any, res: any) => mockExecuteTask(req, res),
      createRevisionExecution: (req: any, res: any) => mockCreateRevision(req, res),
    } as Record<string | symbol, unknown>,
    { get: (target, key) => (key in target ? target[key] : noop) },
  );
});

// eslint-disable-next-line @typescript-eslint/no-var-requires
const router = require('../routes/tasks').default;
const app = express();
app.use(express.json());
app.use('/api/tasks', router);

const STARTS = [
  ['execute', '/api/tasks/t1/execute', mockExecuteTask],
  ['revision', '/api/tasks/t1/executions/revision', mockCreateRevision],
] as const;

describe.each(STARTS)('POST %s', (_label, url, start) => {
  beforeEach(() => jest.clearAllMocks());

  it('is refused for an account over its limit, and nothing is started', async () => {
    mockCheckTokenUsage.mockResolvedValue({ allowed: false, month: '2026-12' });

    const res = await request(app).post(url).send({});

    expect(res.status).toBe(429);
    expect(res.body.usageBlock).toBeDefined();
    expect(mockCheckTokenUsage).toHaveBeenCalledWith('user123', { recordAdmission: true });
    expect(start).not.toHaveBeenCalled();
  });

  it('runs for an account within its limit', async () => {
    mockCheckTokenUsage.mockResolvedValue({ allowed: true, month: '2026-12' });

    expect((await request(app).post(url).send({})).status).toBe(200);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('is not started when the usage cannot be read', async () => {
    mockCheckTokenUsage.mockRejectedValue(new Error('meter unavailable'));

    expect((await request(app).post(url).send({})).status).toBe(500);
    expect(start).not.toHaveBeenCalled();
  });
});
