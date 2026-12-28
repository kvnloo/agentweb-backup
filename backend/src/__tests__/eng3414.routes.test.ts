jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn() } }));
jest.mock('../utils/loginToken', () => ({ verifyLoginToken: jest.fn() }));
jest.mock('../services/evaluationPolicy', () => ({ ...jest.requireActual('../services/evaluationPolicy'), isEvaluationUser: () => false }));
jest.mock('../services/paidAdsDashboard/service', () => ({ dashboardAccess: jest.fn(), dashboardReport: jest.fn() }));
import router from '../routes/paidAdsDashboard';
import { userDb } from '../services/db';
import { verifyLoginToken } from '../utils/loginToken';
import { dashboardAccess, dashboardReport } from '../services/paidAdsDashboard/service';
import { DashboardError } from '../services/paidAdsDashboard/metrics';
// Invoke the Express middleware stack without binding a socket or starting a server.
async function invoke(path: string, token?: string, query: any = {}) {
  const req: any = { headers: token ? { authorization: `Bearer ${token}` } : {}, query };
  const res: any = { statusCode: 200, headers: {}, setHeader(k: string,v: string) { this.headers[k] = v; }, status(n: number) { this.statusCode = n; return this; }, json(body: any) { this.body = body; return this; } };
  for (const layer of (router as any).stack) {
    if (layer.route && layer.route.path !== path) continue;
    const handlers = layer.route ? layer.route.stack.map((s: any) => s.handle) : [layer.handle];
    for (const handler of handlers) {
      let next = false;
      await handler(req, res, () => { next = true; });
      if (!next) return res;
    }
  }
  return res;
}
beforeEach(() => {
  jest.resetAllMocks();
  (verifyLoginToken as jest.Mock).mockReturnValue({ userId: 'viewer' });
  (userDb.getUserById as jest.Mock).mockResolvedValue({ userId: 'viewer', email: 'fixture@example.invalid' });
  (dashboardAccess as jest.Mock).mockResolvedValue({ allowed: true });
  (dashboardReport as jest.Mock).mockResolvedValue({ accounts: [] });
});
test.each(['/access','/'])('%s requires authenticated portal token and no-store even on 401', async path => {
  const res = await invoke(path);
  expect(res.statusCode).toBe(401); expect(res.headers['Cache-Control']).toBe('no-store');
  expect(dashboardAccess).not.toHaveBeenCalled(); expect(dashboardReport).not.toHaveBeenCalled();
});
test('invalid token rejected with no data', async () => {
  (verifyLoginToken as jest.Mock).mockImplementation(() => { throw new Error('bad signature'); });
  expect((await invoke('/', 'bad')).statusCode).toBe(401);
});
test('authenticated access and reporting use only attached identity and query', async () => {
  expect((await invoke('/access', 'valid')).body).toEqual({ allowed: true });
  const query = { range: '7', channel: 'google' };
  expect((await invoke('/', 'valid', query)).statusCode).toBe(200);
  expect(dashboardReport).toHaveBeenCalledWith(expect.objectContaining({ user: expect.objectContaining({ userId: 'viewer' }) }), query);
});
test.each([['forbidden',403],['invalid_query',400],['unavailable',503]])('safe %s response', async (code, status) => {
  (dashboardReport as jest.Mock).mockRejectedValue(new DashboardError(code as any));
  const res = await invoke('/', 'valid'); expect(res.statusCode).toBe(status); expect(res.body).toEqual({ error: code });
});
test('unknown error never echoed/logged', async () => {
  (dashboardReport as jest.Mock).mockRejectedValue(new Error('secret raw provider response'));
  const res = await invoke('/', 'valid'); expect(res.statusCode).toBe(503); expect(res.body).toEqual({ error: 'unavailable' });
});
test('access takes no account or tenant query', async () => {
  const res = await invoke('/access','valid',{ orgId: 'forged' });
  expect(res.statusCode).toBe(400); expect(dashboardAccess).not.toHaveBeenCalled();
});
