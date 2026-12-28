/**
 * ENG-2840: the sockets as server.ts wires them, driven with a real socket.io client. Only I/O is mocked (accounts, the voice model, chat,
 * boot-time secrets). The boot sequence is held at its first await, so nothing there listens or loads anything; the test listens itself.
 */
import type { AddressInfo } from 'net';
import type { Server as HttpServer } from 'http';
import jwt from 'jsonwebtoken';
import { io as connectClient, Socket as Client } from 'socket.io-client';

const mockUsers: Record<string, any> = {};
const mockRead = jest.fn(async (id: string) => mockUsers[id]);
const mockReadByEmail = jest.fn(async (email: string) => Object.values(mockUsers).find((u: any) => u.email === email));
const mockEvaluation = jest.fn();
const mockStartLive = jest.fn(async () => {});
const mockSendText = jest.fn(async () => {});
const mockSendAudio = jest.fn(async () => {});
const mockCloseLive = jest.fn();
const mockCloseOfSocket = jest.fn();
const mockRespond = jest.fn(async () => 'a response');

jest.mock('../app', () => ({ __esModule: true, default: (_req: any, res: any) => res.end() }));
// createTestAccount().then() starts by loading these: never resolving holds the whole boot there.
jest.mock('../utils/secretsManager', () => ({ getStripeCredentials: () => new Promise(() => {}) }));
jest.mock('../middleware/serviceAuth', () => ({ logServiceSecretResolutionAtBoot: async () => {} }));
jest.mock('../services/sandbox/bootstrap', () => ({ installSandboxMetaInterceptorAtBoot: jest.fn() }));
jest.mock('../services/fathomLinearProductionPort', () => ({ createFathomLinearPort: () => ({}) }));
jest.mock('../services/fathomLinearPortRegistry', () => ({ registerFathomLinearPort: jest.fn() }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../services/generateMarketingResponseWorkerService', () => ({ generateMarketingResponseWorkerService: {} }));
jest.mock('../services/onboardingTelemetry', () => ({ ONBOARDING_TELEMETRY_EVENTS: {}, recordOnboardingEvent: jest.fn() }));
jest.mock('../services/db', () => ({
  userDb: {
    getUserById: (id: string) => mockRead(id),
    getUserByIdConsistent: (id: string) => mockRead(id),
    getUserByEmailConsistent: (email: string) => mockReadByEmail(email),
  },
}));
jest.mock('../services/evaluationStore', () => ({ evaluationStore: { get: (id: string) => mockEvaluation(id) } }));
jest.mock('../services/chatbotService', () => ({
  chatbotDb: { getChatSessionRecord: async () => ({ sessionId: 'sess-1', userId: 'cust-1' }) },
  generateChatResponse: () => mockRespond(),
}));
jest.mock('../services/tokenUsageService', () => ({ TURN_ADMISSION: {}, checkTokenUsage: async () => ({ allowed: true }), toCustomerTokenUsage: () => ({}) }));
jest.mock('../services/funding/runFunding', () => ({ resolveRunFunding: async () => ({}), withRunFunding: (_f: unknown, run: () => unknown) => run() }));
jest.mock('../services/liveVoiceService', () => ({
  startLiveSession: (...a: any[]) => (mockStartLive as any)(...a),
  sendTextTurn: (...a: any[]) => (mockSendText as any)(...a),
  sendAudioChunk: (...a: any[]) => (mockSendAudio as any)(...a),
  sendAudioStreamEnd: jest.fn(async () => {}),
  closeLiveSession: (...a: any[]) => mockCloseLive(...a),
  closeLiveSessionsOfSocket: (...a: any[]) => mockCloseOfSocket(...a),
  hasLiveSession: () => true,
  drainLiveVoiceToolExecutions: jest.fn(),
  LiveSessionStartCancelledError: class extends Error {},
}));

import { getJwtSecret } from '../config/jwt';
import { disconnectStaleUserSockets } from '../services/sessionSockets';
import { mintDelegateToken, mintEvaluationDelegateToken } from '../services/delegateAccessToken';

const HOUR = 60 * 60 * 1000;
let io: any;
let url: string;
const clients: Client[] = [];

const previousSecret = process.env.JWT_SECRET;
beforeAll(async () => {
  process.env.JWT_SECRET = 'unit-test-placeholder';
  jest.spyOn(console, 'log').mockImplementation(() => {});
  ({ io } = require('../server'));
  const http: HttpServer = io.httpServer;
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((resolve) => io.close(() => resolve()));
  process.env.JWT_SECRET = previousSecret;
});

beforeEach(() => {
  // Only intervals are faked: the sockets and the clock stay real.
  jest.useFakeTimers({
    doNotFake: ['Date', 'hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout'],
  });
  jest.clearAllMocks();
  mockRead.mockImplementation(async (id: string) => mockUsers[id]);
  for (const id of Object.keys(mockUsers)) delete mockUsers[id];
  mockUsers['admin-1'] = { userId: 'admin-1', email: 'admin@example.test', isAdmin: true, isActive: true };
  mockUsers['contractor-1'] = { userId: 'contractor-1', email: 'c@example.test', isAdmin: false, roles: ['contractor'], contractorAssignedUserIds: ['cust-1'] };
  mockUsers['cust-1'] = { userId: 'cust-1', email: 'cust@example.test', isAdmin: false, roles: ['customer'], sessionVersion: 2, delegateTokenEpoch: 1 };
  mockUsers['eval_1'] = { userId: 'eval_1', email: 'sandbox@example.test', isActive: true, isAdmin: false, sessionVersion: 0, delegateTokenEpoch: 0 };
  mockEvaluation.mockImplementation(async () => ({ userId: 'eval_1', email: 'sandbox@example.test', status: 'active', expiresAt: Date.now() + 24 * HOUR }));
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  for (const client of clients.splice(0)) client.disconnect();
  await until(() => io.sockets.sockets.size === 0);
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const pause = (ms = 60) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until(condition: () => boolean, label = 'condition'): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (condition()) return;
    await pause(5);
  }
  throw new Error(`timed out waiting for ${label}`);
}

const byAdmin = () => mintDelegateToken(mockUsers['admin-1'], mockUsers['cust-1'], '1h');
const byContractor = () => mintDelegateToken(mockUsers['contractor-1'], mockUsers['cust-1'], '1h');
const bySandboxAdmin = () => mintEvaluationDelegateToken(mockUsers['admin-1'], mockUsers['eval_1'], '1h');
const ownLogin = () => jwt.sign({ userId: 'cust-1', email: 'cust@example.test', sv: 2 }, getJwtSecret(), { expiresIn: '1h' });
const shortLived = () => mintDelegateToken(mockUsers['admin-1'], mockUsers['cust-1'], '30s');
/** Moves the clock past a short-lived token, not so far that the socket client thinks the server stopped pinging. */
const passExpiry = () => { const later = Date.now() + 31_000; jest.spyOn(Date, 'now').mockReturnValue(later); };

/** 'admitted', or why the handshake said no. */
const handshake = (token: string) => dial(token).then(() => 'admitted', (error: Error) => error.message);

function dial(token: string): Promise<Client> {
  const client = connectClient(url, { auth: { token }, forceNew: true, reconnection: false, transports: ['websocket'] });
  clients.push(client);
  return new Promise((resolve, reject) => {
    client.once('connect', () => resolve(client));
    client.once('connect_error', reject);
  });
}

/** The voice errors the client is told, and why it was dropped. */
function listen(client: Client) {
  const heard = { errors: [] as any[], dropped: undefined as string | undefined };
  client.on('live:error', (e) => heard.errors.push(e));
  client.on('disconnect', (reason) => { heard.dropped = reason; });
  return heard;
}

const serverSocket = (client: Client) => io.sockets.sockets.get(client.id);

async function openCall(token: string) {
  const client = await dial(token);
  const heard = listen(client);
  const socket = serverSocket(client);
  client.emit('live:start', { sessionId: 'sess-1' });
  await until(() => socket.data.liveSessions?.has('sess-1') === true, 'the voice call to open');
  mockStartLive.mockClear();
  return { client, heard, socket };
}

const WITHDRAWALS: Array<[string, () => string, () => void]> = [
  ['support access is revoked', byAdmin, () => { mockUsers['cust-1'].delegateTokenEpoch = 2; }],
  ['the customer changes their password', byAdmin, () => { mockUsers['cust-1'].sessionVersion = 3; }],
  ['the admin is demoted', byAdmin, () => { mockUsers['admin-1'].isAdmin = false; }],
  ['the contractor is unassigned', byContractor, () => { mockUsers['contractor-1'].contractorAssignedUserIds = []; }],
  ['the contractor is frozen', byContractor, () => { mockUsers['contractor-1'].isActive = false; }],
  ['the token expires', shortLived, passExpiry],
  ['a sandbox delegator is demoted', bySandboxAdmin, () => { mockUsers['admin-1'].isAdmin = false; }],
];

describe('the socket handshake', () => {
  it.each<[string, () => string]>([['an admin', byAdmin], ['an assigned contractor', byContractor], ['a sandbox delegator', bySandboxAdmin], ['the customer', ownLogin]])(
    'admits %s',
    async (_label, mint) => {
      expect(await handshake(mint())).toBe('admitted');
    },
  );

  it('refuses the login of a frozen account until it is unfrozen, and still admits support (ENG-3620)', async () => {
    const token = ownLogin();
    mockUsers['cust-1'].isActive = false;
    expect(await handshake(token)).toBe('Authentication error');
    expect(await handshake(byAdmin())).toBe('admitted');
    mockUsers['cust-1'].isActive = true;
    expect(await handshake(token)).toBe('admitted');
  });

  it('drops every open socket of an account when it is frozen (ENG-3620)', async () => {
    const heard = listen(await dial(ownLogin()));
    await disconnectStaleUserSockets('cust-1', Infinity);
    await until(() => heard.dropped !== undefined, 'the socket to be dropped');
    expect(heard.dropped).toBe('io server disconnect');
  });

  it.each(WITHDRAWALS)('refuses a delegate once %s', async (_label, mint, withdraw) => {
    const token = mint();
    withdraw();
    expect(await handshake(token)).toBe('Authentication error');
  });

  it.each<[string, () => void]>([
    ['is deactivated', () => { mockUsers['admin-1'].isActive = false; }],
    ['is gone', () => { delete mockUsers['admin-1']; }],
  ])('refuses a sandbox delegate whose delegator %s', async (_label, withdraw) => {
    const token = bySandboxAdmin();
    withdraw();
    expect(await handshake(token)).toBe('Authentication error');
  });

  it('refuses a delegate while the accounts cannot be read', async () => {
    const token = byAdmin();
    mockRead.mockRejectedValue(new Error('read failed'));
    expect(await handshake(token)).toBe('Authentication error');
  });

  it('refuses the customer\'s own token from before their password change', async () => {
    const token = ownLogin();
    mockUsers['cust-1'].sessionVersion = 3;
    expect(await handshake(token)).toBe('Authentication error');
  });
});

describe('an open delegate socket', () => {
  it.each(WITHDRAWALS)('refuses live:start and is dropped once %s', async (_label, mint, withdraw) => {
    const client = await dial(mint());
    const heard = listen(client);
    withdraw();
    client.emit('live:start', { sessionId: 'sess-1' });
    await until(() => heard.dropped !== undefined, 'the socket to be dropped');
    expect(mockStartLive).not.toHaveBeenCalled();
    expect(heard.dropped).toBe('io server disconnect');
    expect(heard.errors).toEqual([{ sessionId: 'sess-1', error: 'Support access has ended' }]);
  });

  it.each(WITHDRAWALS)('refuses live:text, ends the call and is dropped once %s', async (_label, mint, withdraw) => {
    const { client, heard, socket } = await openCall(mint());
    withdraw();
    client.emit('live:text', { sessionId: 'sess-1', text: 'post this' });
    await until(() => heard.dropped !== undefined, 'the socket to be dropped');
    expect(mockSendText).not.toHaveBeenCalled();
    expect(mockCloseOfSocket).toHaveBeenCalledWith(socket.id);
  });

  it.each(WITHDRAWALS)('is dropped within a minute, with no message from it, once %s', async (_label, mint, withdraw) => {
    const { heard, socket } = await openCall(mint());
    const room = `user:${socket.data.user.userId}`;
    withdraw();
    await jest.advanceTimersByTimeAsync(60_000);
    await until(() => heard.dropped !== undefined, 'the socket to be dropped');
    expect(mockCloseOfSocket).toHaveBeenCalledWith(socket.id);
    expect(await io.in(room).fetchSockets()).toHaveLength(0);
  });

  it('stays while its access stands', async () => {
    const { client, heard } = await openCall(byContractor());
    await jest.advanceTimersByTimeAsync(5 * 60_000);
    client.emit('live:text', { sessionId: 'sess-1', text: 'hello' });
    await until(() => mockSendText.mock.calls.length === 1, 'the text to be sent');
    expect(heard.dropped).toBeUndefined();
    expect(mockCloseLive).not.toHaveBeenCalled();
    expect(mockCloseOfSocket).not.toHaveBeenCalled();
  });

  it('survives a failed account read, and is dropped once the reads recover and refuse it', async () => {
    const { heard } = await openCall(byAdmin());
    mockRead.mockRejectedValue(new Error('read failed'));
    await jest.advanceTimersByTimeAsync(3 * 60_000);
    await pause();
    expect(heard.dropped).toBeUndefined();
    expect(mockCloseLive).not.toHaveBeenCalled();
    expect(mockCloseOfSocket).not.toHaveBeenCalled();

    mockUsers['cust-1'].delegateTokenEpoch = 2;
    mockRead.mockImplementation(async (id: string) => mockUsers[id]);
    await jest.advanceTimersByTimeAsync(60_000);
    await until(() => heard.dropped !== undefined, 'the socket to be dropped');
  });

  it('survives a failed read of a sandbox record', async () => {
    const { heard } = await openCall(bySandboxAdmin());
    mockEvaluation.mockRejectedValue(new Error('read failed'));
    await jest.advanceTimersByTimeAsync(2 * 60_000);
    await pause();
    expect(heard.dropped).toBeUndefined();
  });

  it('is dropped at expiry even while the accounts cannot be read', async () => {
    const { heard } = await openCall(shortLived());
    mockRead.mockRejectedValue(new Error('read failed'));
    passExpiry();
    await jest.advanceTimersByTimeAsync(60_000);
    await until(() => heard.dropped !== undefined, 'the socket to be dropped');
  });

  it('is dropped at expiry even when an earlier account read never came back', async () => {
    const { heard } = await openCall(shortLived());
    mockRead.mockReturnValue(new Promise<never>(() => {}));
    await jest.advanceTimersByTimeAsync(60_000);
    passExpiry();
    await jest.advanceTimersByTimeAsync(60_000);
    await until(() => heard.dropped !== undefined, 'the socket to be dropped');
  });

  it.each<[string, object]>([['live:start', {}], ['live:text', { text: 'hello' }]])('refuses %s while the accounts cannot be read, and keeps the socket and call', async (event, extra) => {
    const { client, heard } = await openCall(byAdmin());
    mockRead.mockRejectedValue(new Error('read failed'));
    client.emit(event, { sessionId: 'sess-1', ...extra });
    await until(() => heard.errors.length === 1, 'the refusal');
    await pause();
    expect(heard.errors[0].error).toBe('Support access could not be checked. Please try again.');
    expect(mockStartLive).not.toHaveBeenCalled();
    expect(mockSendText).not.toHaveBeenCalled();
    expect(mockCloseLive).not.toHaveBeenCalled();
    expect(mockCloseOfSocket).not.toHaveBeenCalled();
    expect(heard.dropped).toBeUndefined();
  });

  it('does not read the accounts for each audio chunk', async () => {
    const { client } = await openCall(byAdmin());
    mockRead.mockClear();
    for (let i = 0; i < 20; i++) client.emit('live:audio', { sessionId: 'sess-1', chunk: 'AA==' });
    await until(() => mockSendAudio.mock.calls.length === 20, 'the audio');
    expect(mockRead).not.toHaveBeenCalled();
  });

  it('stops being checked once it disconnects', async () => {
    const { client } = await openCall(byAdmin());
    client.disconnect();
    await until(() => io.sockets.sockets.size === 0, 'the server to see the disconnect');
    mockRead.mockClear();
    await jest.advanceTimersByTimeAsync(5 * 60_000);
    expect(mockRead).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });
});

it('a person\'s own socket is not re-checked, at live:start, live:text or later', async () => {
  const { client, heard } = await openCall(ownLogin());
  mockRead.mockClear();
  client.emit('live:text', { sessionId: 'sess-1', text: 'hello' });
  await until(() => mockSendText.mock.calls.length === 1, 'the text to be sent');
  await jest.advanceTimersByTimeAsync(5 * 60_000);
  expect(mockRead).not.toHaveBeenCalled();
  expect(jest.getTimerCount()).toBe(0);
  expect(heard.dropped).toBeUndefined();
});

describe('a typed chat message on an open delegate socket', () => {
  const logged = () => (console.warn as jest.Mock).mock.calls.flat().map(String).join('\n');

  it.each<[string, () => void, object, RegExp, RegExp]>([
    ['access is revoked', () => { mockUsers['cust-1'].delegateTokenEpoch = 2; },
      { message: 'Support access has ended', code: 'DELEGATE_ACCESS_ENDED' }, /delegated access has ended/, /could not be checked/],
    ['the accounts cannot be read', () => { mockRead.mockRejectedValue(new Error('read failed')); },
      { message: 'Support access could not be checked. Please try again.', code: 'DELEGATE_ACCESS_UNCHECKED' }, /delegated access could not be checked/, /has ended/],
  ])('is refused when %s, and the client and the log say which', async (_label, withdraw, told, says, never) => {
    const client = await dial(byAdmin());
    const errors: any[] = [];
    client.on('error' as any, (e: any) => errors.push(e));
    client.on('message', (m) => errors.push(m));
    withdraw();
    client.emit('message', { sessionId: 'sess-1', message: 'hello' });
    await until(() => errors.length === 1, 'the refusal');
    expect(errors[0]).toEqual(told);
    expect(mockRespond).not.toHaveBeenCalled();
    expect(logged()).toMatch(says);
    expect(logged()).not.toMatch(never);
  });
});
