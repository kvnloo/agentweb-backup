/**
 * ENG-2840: HTTP checks a delegate token against the accounts on every request. A socket must too, or support access that was revoked keeps
 * working there until the token expires.
 */
import fs from 'fs';
import path from 'path';
import jwt from 'jsonwebtoken';

const mockUsers: Record<string, any> = {};
const mockGetSession = jest.fn(async () => ({ sessionId: 'sess-1', userId: 'cust-1' }));
const mockRespond = jest.fn(async () => 'a response');

jest.mock('../services/db', () => ({ userDb: { getUserById: async (id: string) => mockUsers[id] ?? null } }));
jest.mock('../services/chatbotService', () => ({
  chatbotDb: { getChatSessionRecord: () => mockGetSession() },
  generateChatResponse: () => mockRespond(),
}));
jest.mock('../services/tokenUsageService', () => ({
  ...jest.requireActual('../services/tokenUsageService'),
  checkTokenUsage: async () => ({ allowed: true }),
}));

import { handleSocketChatMessage } from '../services/chatSocketHandler';
import { delegateTokenStillStands } from '../middleware/auth';
import { getJwtSecret } from '../config/jwt';

const previousSecret = process.env.JWT_SECRET;
beforeAll(() => { process.env.JWT_SECRET = 'unit-test-placeholder'; });
afterAll(() => { process.env.JWT_SECRET = previousSecret; });
beforeEach(() => {
  jest.clearAllMocks();
  for (const id of Object.keys(mockUsers)) delete mockUsers[id];
  mockUsers['admin-1'] = { userId: 'admin-1', email: 'admin@example.test', isAdmin: true };
  mockUsers['contractor-1'] = { userId: 'contractor-1', email: 'c@example.test', isAdmin: false, roles: ['contractor'], contractorAssignedUserIds: ['cust-1'] };
  mockUsers['cust-1'] = { userId: 'cust-1', email: 'cust@example.test', isAdmin: false, sessionVersion: 2, delegateTokenEpoch: 1 };
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

const delegate = (by: string, over: object = {}) => jwt.sign(
  { userId: by, sv: 2, dte: 1, delegateAccess: { adminUserId: by, adminEmail: 'x@example.test', targetUserId: 'cust-1', targetEmail: 'cust@example.test' }, ...over },
  getJwtSecret(),
  { expiresIn: '10m' },
);

async function say(token: string) {
  const socket: any = { id: 's', handshake: { auth: { token } }, emit: jest.fn() };
  await handleSocketChatMessage(socket, { sessionId: 'sess-1', message: 'hello' });
  return socket;
}

describe.each([['an admin', 'admin-1'], ['an assigned contractor', 'contractor-1']])('support access by %s', (_label, by) => {
  it('chats in the customer\'s session while it stands', async () => {
    await say(delegate(by));
    expect(mockRespond).toHaveBeenCalledTimes(1);
    expect(await delegateTokenStillStands(delegate(by))).toBe(true);
  });

  it.each<[string, () => string]>([
    ['was revoked', () => delegate(by, { dte: 0 })],
    ['predates the customer\'s password change', () => delegate(by, { sv: 1 })],
    ['belongs to an account that is gone', () => { const token = delegate(by); delete mockUsers[by]; return token; }],
  ])('is refused once it %s', async (_why, make) => {
    const token = make();
    expect(await delegateTokenStillStands(token)).toBe(false);
    const socket = await say(token);
    expect(mockGetSession).not.toHaveBeenCalled();
    expect(mockRespond).not.toHaveBeenCalled();
    expect(socket.emit).toHaveBeenCalledWith('error', expect.anything());
  });
});

it('a contractor who is no longer assigned to the customer is refused', async () => {
  mockUsers['contractor-1'].contractorAssignedUserIds = [];
  await say(delegate('contractor-1'));
  expect(mockRespond).not.toHaveBeenCalled();
});

// server.ts listens as soon as it is imported, so the handshake's use of the check is pinned by reading it.
it('the socket handshake asks the same question', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.ts'), 'utf8');
  const handshake = server.slice(server.indexOf('io.use(async'), server.indexOf("io.on('connection'"));
  expect(handshake).toContain('if (decoded.delegateAccess && !(await delegateTokenStillStands(token))) {');
});
