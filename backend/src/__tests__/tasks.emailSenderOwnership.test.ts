/** ENG-3401: a task's notification sender can only be saved on a sending domain registered to the account. */
import express from 'express';
import request from 'supertest';

jest.mock('../middleware/auth', () => ({
  authenticateToken: (req: any, _res: any, next: any) => { req.user = { userId: 'user-a', isAdmin: false }; next(); },
}));
jest.mock('../controllers/tasks', () => {
  const noop = (_req: any, res: any) => res.status(200).end();
  return new Proxy({ __esModule: true } as Record<string | symbol, unknown>, { get: (target, key) => (key in target ? target[key] : noop) });
});

import { taskDb, userDb } from '../services/db';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const router = require('../routes/tasks').default;
const app = express();
app.use(express.json());
app.use('/api/tasks', router);

const put = (body: object) => request(app).put('/api/tasks/t1/email-sender').send(body);

describe('PUT /api/tasks/:id/email-sender', () => {
  let update: jest.SpyInstance;
  beforeEach(() => {
    jest.restoreAllMocks();
    jest.spyOn(taskDb, 'getTaskById').mockResolvedValue({ taskId: 't1', userId: 'user-a' } as any);
    jest.spyOn(userDb, 'getUserById').mockResolvedValue({ userId: 'user-a', emailDomains: [{ domain: 'tenant-a.com' }] } as any);
    update = jest.spyOn(taskDb, 'updateTask').mockResolvedValue(undefined as any);
  });

  it('saves a sender on the account\'s own domain', async () => {
    expect((await put({ emailSender: 'news@tenant-a.com', fromName: 'News' })).status).toBe(200);
    expect(update).toHaveBeenCalledWith('t1', { emailSender: 'news@tenant-a.com', fromName: 'News' });
  });

  it.each(['news@tenant-b.com', 'news@mail.tenant-a.com'])('does not save %s', async (emailSender) => {
    const res = await put({ emailSender, fromName: 'News' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('sender_not_allowed');
    expect(res.body.message).toMatch(/^Not saved: /);
    expect(update).not.toHaveBeenCalled();
  });

  it('clears the sender without a domain check', async () => {
    expect((await put({ emailSender: '', fromName: '' })).status).toBe(200);
    expect(update).toHaveBeenCalledTimes(1);
  });
});
