/**
 * ENG-2840: the login secret also signs the `state` of account-connect links and other one-purpose links, which travel in URLs and are
 * handed to agents. None of them may open a session, over HTTP or the socket.
 */
import fs from 'fs';
import path from 'path';
import jwt from 'jsonwebtoken';

const ADMIN = { userId: 'admin-1', email: 'admin@example.test', isAdmin: true, roles: ['partner'] };
const CUSTOMER = { userId: 'cust-1', email: 'cust@example.test', isAdmin: false, roles: ['customer'] };
const mockGetUserById = jest.fn(async (id: string) => [ADMIN, CUSTOMER].find((u) => u.userId === id) ?? null);
const mockCheckTokenUsage = jest.fn(async () => ({ allowed: false, month: '2026-12' }));

jest.mock('../services/db', () => ({ userDb: { getUserById: (id: string) => mockGetUserById(id) } }));
jest.mock('../services/chatbotService', () => ({ chatbotDb: {}, generateChatResponse: jest.fn() }));
jest.mock('../services/tokenUsageService', () => ({
  ...jest.requireActual('../services/tokenUsageService'),
  checkTokenUsage: () => mockCheckTokenUsage(),
}));
const mockOAuthConfig = { clientId: 'client', redirectUri: 'https://api.example.test/cb', authorizationUrl: 'https://provider.example.test/auth', scopes: [] };
jest.mock('../config/integrations', () => ({
  ...jest.requireActual('../config/integrations'),
  getGoogleAdsConfig: async () => mockOAuthConfig,
  getLinkedInAdsConfig: async () => mockOAuthConfig,
}));
jest.mock('../utils/secretsManager', () => ({
  ...jest.requireActual('../utils/secretsManager'),
  getMetaCredentials: async () => ({ clientId: 'client' }),
}));

import { authenticateToken, getUserFromToken } from '../middleware/auth';
import { verifyLoginToken } from '../utils/loginToken';
import { getJwtSecret } from '../config/jwt';
import { encryptPassword } from '../utils/crypto';
import { handleSocketChatMessage } from '../services/chatSocketHandler';
import { buildMetaConnectUrl } from '../services/metaConnectUrl';
import { buildGoogleAdsConnectUrl } from '../services/googleAdsConnectUrl';
import { buildLinkedInAdsConnectUrl } from '../services/linkedInAdsConnectUrl';
import { buildXAdsConnectLink } from '../mcp/zomaXAdsConnect';
import { generateSelfCallToken } from '../mcp/server/httpClient';
import { mintDelegateToken } from '../services/delegateAccessToken';

const previousSecret = process.env.JWT_SECRET;
beforeAll(() => { process.env.JWT_SECRET = 'unit-test-placeholder'; });
afterAll(() => { process.env.JWT_SECRET = previousSecret; });
beforeEach(() => {
  mockGetUserById.mockClear();
  mockCheckTokenUsage.mockClear();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

const sign = (claims: object) => jwt.sign(claims, getJwtSecret(), { expiresIn: '10m' });
const param = (url: string, name: string) => new URL(url).searchParams.get(name)!;

/** What encryptPassword signs before it encrypts, taken from the real function so that a renamed claim fails here. */
function storedPasswordToken(): string {
  const sign = jest.spyOn(jwt, 'sign');
  encryptPassword('placeholder', ADMIN.userId);
  const token = sign.mock.results[0].value as unknown as string;
  sign.mockRestore();
  return token;
}

async function overHttp(token: string) {
  const req: any = { headers: { authorization: `Bearer ${token}` }, cookies: {} };
  const res: any = { status: jest.fn(() => res), json: jest.fn(() => res) };
  const next = jest.fn();
  await authenticateToken(req, res, next);
  return { req, res, next };
}

const NOT_LOGINS: Array<[string, () => string | Promise<string>]> = [
  ['the state of a Meta connect link', async () => param(await buildMetaConnectUrl(ADMIN.userId), 'state')],
  ['the state of a Google Ads connect link', async () => param(await buildGoogleAdsConnectUrl(ADMIN.userId), 'state')],
  ['the state of a LinkedIn Ads connect link', async () => param(await buildLinkedInAdsConnectUrl(ADMIN.userId, {}, []), 'state')],
  ['an X Ads connect link', () => param(buildXAdsConnectLink(ADMIN.userId, 'https://api.example.test'), 't')],
  ['a plain integration state', () => sign({ userId: ADMIN.userId, nonce: 'n' })],
  ['a state with extra claims', () => sign({ userId: ADMIN.userId, nonce: 'n', codeVerifier: 'v', accountType: 'a' })],
  ['a one-purpose token naming a user', () => sign({ userId: ADMIN.userId, purpose: 'anything' })],
  ['the token that wraps a stored password, without its wrapper or an expiry', () => storedPasswordToken()],
  ['a token naming nobody', () => sign({ sub: ADMIN.userId })],
];

describe.each(NOT_LOGINS)('%s', (_label, make) => {
  it('does not open an HTTP session', async () => {
    const { res, next } = await overHttp(await make());
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(mockGetUserById).not.toHaveBeenCalled();
  });

  it('is refused by the login verifier the sockets use', async () => {
    const token = await make();
    expect(() => verifyLoginToken(token)).toThrow('not a login token');
  });

  it('does not send a chat message over the socket', async () => {
    const socket: any = { id: 's', handshake: { auth: { token: await make() } }, emit: jest.fn() };
    await handleSocketChatMessage(socket, { sessionId: 'session', message: 'hello' });
    expect(mockCheckTokenUsage).not.toHaveBeenCalled();
  });
});

describe('real logins still work', () => {
  it.each<[string, () => string]>([
    ['a sign-in token', () => sign({ userId: CUSTOMER.userId, email: CUSTOMER.email, roles: CUSTOMER.roles, isAdmin: false, sv: 0 })],
    ['a bare token, as the agent engine mints', () => sign({ userId: CUSTOMER.userId })],
    ['a self-call token', () => generateSelfCallToken(CUSTOMER as any)],
    ['a delegated access token', () => mintDelegateToken(ADMIN, CUSTOMER, '1h')],
  ])('%s', async (_label, make) => {
    const token = make();
    expect((await getUserFromToken({ headers: { authorization: `Bearer ${token}` } } as any)).user?.userId).toBe(CUSTOMER.userId);
    expect(verifyLoginToken<{ userId: string }>(token).userId).toBe(CUSTOMER.userId);
  });
});

/**
 * Who signs and who verifies with `jsonwebtoken`. A new call changes a count here: a token that is not a login must carry a claim the login
 * verifier refuses (or use a key of its own), and a login is verified only with `verifyLoginToken`.
 */
describe('token call sites', () => {
  const SRC = path.join(__dirname, '..');
  const sources = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      if (e.isDirectory()) return e.name === '__tests__' ? [] : sources(path.join(dir, e.name));
      return e.name.endsWith('.ts') ? [path.join(dir, e.name)] : [];
    });
  const calls = (needle: RegExp) =>
    Object.fromEntries(
      sources(SRC)
        .map((f) => [path.relative(SRC, f), (fs.readFileSync(f, 'utf8').match(needle) ?? []).length] as const)
        .filter(([, n]) => n > 0),
    );

  const LOGIN_SIGNERS = {
    'controllers/auth.ts': 4,
    'mcp/server/httpClient.ts': 1,
    'routes/admin.ts': 1,
    'routes/contractor.ts': 1,
    'services/delegateAccessToken.ts': 1,
  };
  /** Sign something else with the login secret. Each claims `nonce` or `purpose`. */
  const OTHER_SIGNERS = {
    'mcp/zomaXAdsConnect.ts': 1,
    'routes/attioAuth.ts': 1,
    'routes/calendlyAuth.ts': 1,
    'routes/clickupAuth.ts': 1,
    'routes/fathomAuth.ts': 1,
    'routes/gmailAuth.ts': 1,
    'routes/googleDriveAuth.ts': 1,
    'routes/hubspotAuth.ts': 1,
    'routes/linkedInAdsAuth.ts': 1,
    'routes/linkedinAuth.ts': 1,
    'routes/outlookAuth.ts': 1,
    'routes/stripeConnect.ts': 1,
    'routes/youtubeAuth.ts': 1,
    'services/googleAdsConnectUrl.ts': 1,
    'services/linkedInAdsConnectUrl.ts': 1,
    'services/metaConnectUrl.ts': 1,
  };
  /** Use a key of their own. */
  const OWN_KEY_SIGNERS = {
    'mcp/zomaSetupLinks.ts': 1,
    'services/featurebaseService.ts': 1,
    'services/replyDigestStopLink.ts': 1,
    'services/subscriberTokens.ts': 2,
  };
  /** Wraps a stored password with the login secret; the `password` claim is what the login verifier refuses. */
  const PASSWORD_WRAPPERS = { 'utils/crypto.ts': 1 };

  it('every signer is accounted for', () => {
    expect(calls(/\bjwt\.sign\(/g)).toEqual({ ...LOGIN_SIGNERS, ...OTHER_SIGNERS, ...OWN_KEY_SIGNERS, ...PASSWORD_WRAPPERS });
  });

  it.each(Object.keys(OTHER_SIGNERS))('%s marks what it signs as not a login', (file) => {
    expect(fs.readFileSync(path.join(SRC, file), 'utf8')).toMatch(/\bnonce\b|\bpurpose\b/);
  });

  it('every verifier is accounted for, and no login is verified outside verifyLoginToken', () => {
    expect(calls(/\bjwt\.verify\(/g)).toEqual({
      'mcp/zomaDeviceFlow.ts': 1,
      'mcp/zomaGoogleConnect.ts': 1,
      'mcp/zomaLinkedInAdsConnect.ts': 1,
      'mcp/zomaSetupLinks.ts': 1,
      'mcp/zomaXAdsConnect.ts': 1,
      'routes/attioAuth.ts': 1,
      'routes/calendlyAuth.ts': 1,
      'routes/clickupAuth.ts': 1,
      'routes/fathomAuth.ts': 1,
      'routes/gmailAuth.ts': 1,
      'routes/googleAdsAuth.ts': 2,
      'routes/googleDriveAuth.ts': 1,
      'routes/hubspotAuth.ts': 1,
      'routes/linkedInAdsAuth.ts': 2,
      'routes/linkedinAuth.ts': 1,
      'routes/metaAuth.ts': 1,
      'routes/outlookAuth.ts': 1,
      'routes/stripeConnect.ts': 1,
      'routes/youtubeAuth.ts': 1,
      // ENG-3234: routing-only read of a Meta connect state (needs `nonce`); returns flow/zoma, never userId.
      'services/metaConnectUrl.ts': 1,
      // The stop link in a digest email, signed with its own derived key.
      'services/replyDigestStopLink.ts': 1,
      'services/subscriberTokens.ts': 2,
      'utils/crypto.ts': 1,
      'utils/loginToken.ts': 1,
    });
  });
});
