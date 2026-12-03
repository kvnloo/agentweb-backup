/**
 * ENG-2840: dropping a delegate socket must end every voice call it opened, whatever order its starts finished in. Real server.ts and real
 * liveVoiceService, driven with a socket.io client; only I/O is mocked. The boot sequence is held at its first await.
 */
import type { AddressInfo } from 'net';
import type { Server as HttpServer } from 'http';
import jwt from 'jsonwebtoken';
import { io as connectClient, Socket as Client } from 'socket.io-client';

const mockUsers: Record<string, any> = {};
const mockRead = jest.fn(async (id: string) => mockUsers[id]);
const mockConnect = jest.fn();
const mockUsage = jest.fn(async () => ({ allowed: true, month: '2026-12' }));
const mockClosed: string[] = [];

jest.mock('../app', () => ({ __esModule: true, default: (_req: any, res: any) => res.end() }));
jest.mock('../utils/secretsManager', () => ({ getStripeCredentials: () => new Promise(() => {}), getSecret: async () => 'unit-test-placeholder' }));
jest.mock('../middleware/serviceAuth', () => ({ logServiceSecretResolutionAtBoot: async () => {} }));
jest.mock('../services/sandbox/bootstrap', () => ({ installSandboxMetaInterceptorAtBoot: jest.fn() }));
jest.mock('../services/fathomLinearProductionPort', () => ({ createFathomLinearPort: () => ({}) }));
jest.mock('../services/fathomLinearPortRegistry', () => ({ registerFathomLinearPort: jest.fn() }));
jest.mock('../services/agentModeService', () => ({ agentModeService: { getFilteredTools: async () => [], executeTool: jest.fn(), callLLM: async () => ({}) } }));
jest.mock('../services/generateMarketingResponseWorkerService', () => ({ generateMarketingResponseWorkerService: {} }));
jest.mock('../services/onboardingTelemetry', () => ({ ONBOARDING_TELEMETRY_EVENTS: {}, recordOnboardingEvent: async () => {}, recordOnboardingFailure: async () => {} }));
jest.mock('../services/db', () => ({
  userDb: { getUserById: (id: string) => mockRead(id), getUserByIdConsistent: (id: string) => mockRead(id), getUserByEmailConsistent: async () => undefined },
}));
jest.mock('../services/chatbotService', () => ({
  chatbotDb: {
    getChatSessionRecord: async () => ({ sessionId: 'sess-1', userId: 'cust-1' }),
    getMessagesFromMessagesTable: async () => [],
    addMessagesToSession: async () => {},
    addToolCostToSession: async () => {},
  },
  generateChatResponse: async () => 'a response',
}));
jest.mock('../services/tokenUsageService', () => ({ TURN_ADMISSION: {}, checkTokenUsage: () => mockUsage(), toCustomerTokenUsage: () => ({}) }));
jest.mock('../services/usageRecorderService', () => ({ meterUserUsage: async () => {} }));
jest.mock('../services/funding/runFunding', () => ({ resolveRunFunding: async () => ({}), withRunFunding: (_f: unknown, run: () => unknown) => run() }));
jest.mock('@google/genai', () => ({
  GoogleGenAI: jest.fn().mockImplementation(() => ({ live: { connect: (...a: any[]) => mockConnect(...a) } })),
  Modality: { AUDIO: 'AUDIO' },
  StartSensitivity: {},
  EndSensitivity: {},
  ActivityHandling: {},
}));

import { getJwtSecret } from '../config/jwt';
import { mintDelegateToken } from '../services/delegateAccessToken';

let io: any;
let live: typeof import('../services/liveVoiceService');
let url: string;
let opened = 0;
const clients: Client[] = [];
const previous = { jwt: process.env.JWT_SECRET, gemini: process.env.GEMINI_API_KEY };

beforeAll(async () => {
  process.env.JWT_SECRET = 'unit-test-placeholder';
  process.env.GEMINI_API_KEY = 'unit-test-placeholder';
  jest.spyOn(console, 'log').mockImplementation(() => {});
  ({ io } = require('../server'));
  live = require('../services/liveVoiceService');
  const http: HttpServer = io.httpServer;
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((resolve) => io.close(() => resolve()));
  process.env.JWT_SECRET = previous.jwt;
  process.env.GEMINI_API_KEY = previous.gemini;
});

beforeEach(() => {
  // Only intervals are faked: the sockets and the clock stay real.
  jest.useFakeTimers({
    doNotFake: ['Date', 'hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout'],
  });
  jest.clearAllMocks();
  mockClosed.length = 0;
  opened = 0;
  mockRead.mockImplementation(async (id: string) => mockUsers[id]);
  mockUsage.mockImplementation(async () => ({ allowed: true, month: '2026-12' }));
  mockUsers['admin-1'] = { userId: 'admin-1', email: 'admin@example.test', isAdmin: true, isActive: true };
  mockUsers['cust-1'] = { userId: 'cust-1', email: 'cust@example.test', isAdmin: false, roles: ['customer'], sessionVersion: 2, delegateTokenEpoch: 1 };
  mockConnect.mockImplementation(async () => {
    const label = `call-${++opened}`;
    return { close: () => mockClosed.push(label), sendClientContent: jest.fn(), sendRealtimeInput: jest.fn(), sendToolResponse: jest.fn() };
  });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  for (const client of clients.splice(0)) client.disconnect();
  await until(() => io.sockets.sockets.size === 0);
  live.closeLiveSession('sess-1');
  live.closeLiveSession('sess-2');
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

const ownLogin = () => jwt.sign({ userId: 'cust-1', email: 'cust@example.test', sv: 2 }, getJwtSecret(), { expiresIn: '1h' });

async function dialDelegate(token: string = mintDelegateToken(mockUsers['admin-1'], mockUsers['cust-1'], '1h')) {
  const client = connectClient(url, {
    auth: { token },
    forceNew: true,
    reconnection: false,
    transports: ['websocket'],
  });
  clients.push(client);
  await new Promise<void>((resolve, reject) => {
    client.once('connect', () => resolve());
    client.once('connect_error', reject);
  });
  const heard = { errors: [] as any[], ready: 0, dropped: undefined as string | undefined };
  client.on('live:error', (e) => heard.errors.push(e));
  client.on('live:ready', () => heard.ready++);
  client.on('disconnect', (reason) => { heard.dropped = reason; });
  return { client, heard, socket: io.sockets.sockets.get(client.id!) };
}

async function revokeAndDrop(heard: { dropped?: string }) {
  mockUsers['cust-1'].delegateTokenEpoch = 2;
  await jest.advanceTimersByTimeAsync(60_000);
  await until(() => heard.dropped !== undefined, 'the drop');
  await pause();
}

/** Holds the next account read until released, so a later start can finish first. */
function holdNextRead(outcome: 'answers' | 'fails' = 'answers') {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  mockRead.mockImplementationOnce(async (id: string) => {
    await held;
    if (outcome === 'fails') throw new Error('read failed');
    return mockUsers[id];
  });
  return () => release();
}

describe.each([
  ['a restart', false],
  ['a stop and a start', true],
])('%s whose account check overtakes the first start', (_label, stopInBetween) => {
  it('keeps the newer call tracked, and dropping the socket ends it', async () => {
    const { client, heard, socket } = await dialDelegate();
    const release = holdNextRead();
    client.emit('live:start', { sessionId: 'sess-1' });
    await pause(20);
    if (stopInBetween) client.emit('live:close', { sessionId: 'sess-1' });
    client.emit('live:start', { sessionId: 'sess-1' });
    await until(() => heard.ready === 1, 'the second start');
    release();
    await pause(100);

    expect(socket.data.liveSessions?.has('sess-1')).toBe(true);
    expect(heard.errors).toEqual([]);
    await revokeAndDrop(heard);
    expect(live.hasLiveSession('sess-1')).toBe(false);
    expect(mockClosed).toHaveLength(opened);
  });
});

it('a superseded start whose account read fails late says nothing about the newer call', async () => {
  const { client, heard } = await dialDelegate();
  const release = holdNextRead('fails');
  client.emit('live:start', { sessionId: 'sess-1' });
  await pause(20);
  client.emit('live:start', { sessionId: 'sess-1' });
  await until(() => heard.ready === 1, 'the second start');
  release();
  await pause(100);
  expect(heard.errors).toEqual([]);
  expect(live.hasLiveSession('sess-1')).toBe(true);
});

it('a restart that fails leaves no call behind when the socket is dropped', async () => {
  const { client, heard } = await dialDelegate();
  client.emit('live:start', { sessionId: 'sess-1' });
  await until(() => heard.ready === 1, 'the first start');
  mockUsage.mockImplementationOnce(async () => { throw new Error('usage check failed'); });
  client.emit('live:start', { sessionId: 'sess-1' });
  await until(() => heard.errors.length === 1, 'the failed restart');
  await revokeAndDrop(heard);
  expect(live.hasLiveSession('sess-1')).toBe(false);
  expect(mockClosed).toHaveLength(opened);
});

it('dropping one socket leaves the calls of other sockets open', async () => {
  const own = await dialDelegate(ownLogin());
  own.client.emit('live:start', { sessionId: 'sess-2' });
  await until(() => own.heard.ready === 1, 'the account holder\'s call');
  const support = await dialDelegate();
  support.client.emit('live:start', { sessionId: 'sess-1' });
  await until(() => support.heard.ready === 1, 'the support call');

  await revokeAndDrop(support.heard);

  expect(live.hasLiveSession('sess-1')).toBe(false);
  expect(live.hasLiveSession('sess-2')).toBe(true);
  expect(own.heard.dropped).toBeUndefined();
});
