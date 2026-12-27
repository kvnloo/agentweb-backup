/** Redeeming a code minted with a server-held PKCE verifier (see zomaServerPkce.routes.test.ts). */
const mockGet = jest.fn();
const mockUpdate = jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({}) });
const mockPut = jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({}) });
const mockTransactWrite = jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({}) });

jest.mock('aws-sdk', () => ({
  __esModule: true,
  default: {
    config: { update: jest.fn() },
    DynamoDB: {
      DocumentClient: jest.fn(() => ({
        get: mockGet, update: mockUpdate, put: mockPut,
        delete: jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({}) }),
        transactWrite: mockTransactWrite,
        query: jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({ Items: [] }) }),
      })),
    },
  },
}));

import crypto from 'crypto';
import { McpOAuthService, mintServerPkce } from '../oauthService';

const s256 = (v: string) => crypto.createHash('sha256').update(v).digest('base64url');

function codeRecord(extra: Record<string, unknown>) {
  return {
    code: 'code-1', clientId: 'ms-client', userId: 'user-1', redirectUri: 'https://cb', scope: 'mcp:tools',
    codeChallengeMethod: 'S256', used: false, expiresAt: Math.floor(Date.now() / 1000) + 600, ...extra,
  };
}
const serve = (item: unknown) => mockGet.mockReturnValueOnce({ promise: jest.fn().mockResolvedValue({ Item: item }) });

describe('server-held PKCE verifier', () => {
  let service: McpOAuthService;
  beforeEach(() => { jest.clearAllMocks(); service = new McpOAuthService(); });

  it('mintServerPkce returns a 43-char verifier and its S256 challenge', () => {
    const { verifier, challenge } = mintServerPkce();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challenge).toBe(s256(verifier));
    expect(mintServerPkce().verifier).not.toBe(verifier);
  });

  it('a secret-authenticated client redeems without sending a verifier', async () => {
    const { verifier, challenge } = mintServerPkce();
    serve(codeRecord({ codeChallenge: challenge, serverVerifier: verifier }));
    const result = await service.consumeAuthorizationCode('code-1', 'ms-client', 'https://cb', undefined, true);
    expect(result?.userId).toBe('user-1');
    expect(mockUpdate).toHaveBeenCalledTimes(1);
  });

  it('an unauthenticated (public) client cannot use the held verifier', async () => {
    const { verifier, challenge } = mintServerPkce();
    serve(codeRecord({ codeChallenge: challenge, serverVerifier: verifier }));
    expect(await service.consumeAuthorizationCode('code-1', 'ms-client', 'https://cb', undefined, false)).toBeNull();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('a held verifier that does not match the code challenge is never used', async () => {
    const { challenge } = mintServerPkce();
    serve(codeRecord({ codeChallenge: challenge, serverVerifier: mintServerPkce().verifier }));
    expect(await service.consumeAuthorizationCode('code-1', 'ms-client', 'https://cb', undefined, true)).toBeNull();
  });

  it('a normal code (no held verifier) still needs the client verifier, even for an authenticated client', async () => {
    serve(codeRecord({ codeChallenge: s256('client-verifier-'.padEnd(43, 'x')) }));
    expect(await service.consumeAuthorizationCode('code-1', 'ms-client', 'https://cb', undefined, true)).toBeNull();
  });

  it('a wrong client verifier fails even when the server holds the right one', async () => {
    const { verifier, challenge } = mintServerPkce();
    serve(codeRecord({ codeChallenge: challenge, serverVerifier: verifier }));
    expect(await service.consumeAuthorizationCode('code-1', 'ms-client', 'https://cb', 'wrong'.padEnd(43, 'y'), true)).toBeNull();
  });

  it('an empty client verifier counts as sent and fails; the held verifier is not substituted', async () => {
    const { verifier, challenge } = mintServerPkce();
    serve(codeRecord({ codeChallenge: challenge, serverVerifier: verifier }));
    expect(await service.consumeAuthorizationCode('code-1', 'ms-client', 'https://cb', '', true)).toBeNull();
  });

  it('createAuthorizationCode stores only a held verifier that matches the challenge', async () => {
    const { verifier, challenge } = mintServerPkce();
    const base = { clientId: 'ms-client', userId: 'user-1', redirectUri: 'https://cb', scope: 'mcp:tools', codeChallengeMethod: 'S256' };
    await service.createAuthorizationCode({ ...base, codeChallenge: challenge, serverVerifier: verifier });
    await service.createAuthorizationCode({ ...base, codeChallenge: 'other-challenge', serverVerifier: verifier });
    const items = [
      ...mockPut.mock.calls.map((c: any[]) => c[0].Item),
      ...mockTransactWrite.mock.calls.flatMap((c: any[]) => c[0].TransactItems.map((t: any) => t.Put?.Item)),
    ].filter((i: any) => i && i.clientId === 'ms-client');
    expect(items).toHaveLength(2);
    expect(items.find((i: any) => i.codeChallenge === challenge).serverVerifier).toBe(verifier);
    expect(items.find((i: any) => i.codeChallenge === 'other-challenge').serverVerifier).toBeUndefined();
  });
});
