import jwt from 'jsonwebtoken';
import { getJwtSecret } from '../config/jwt';

const NOT_LOGIN_CLAIMS = ['nonce', 'purpose', 'password'];

/**
 * Verifies a LOGIN token and returns its claims; throws when the token is not one.
 *
 * ENG-2840: the login secret also signs things that are not logins: the `state` of an account-connect link (Meta, Google, LinkedIn and the
 * other integrations), one-purpose links, and the wrapper around a stored password (utils/crypto.ts). Those must never open a session. Each
 * claims `nonce`, `purpose` or `password`; no login, delegated, self-call or agent-engine token does. Verify a login with this, never with
 * `jwt.verify` and the login secret (security.loginToken.test.ts lists every signer and verifier).
 */
export function verifyLoginToken<T = { userId: string }>(token: string): T {
  const claims = jwt.verify(token, getJwtSecret()) as unknown as Record<string, unknown> | string | null;
  if (!claims || typeof claims !== 'object' || NOT_LOGIN_CLAIMS.some((name) => name in claims) || typeof claims.userId !== 'string' || !claims.userId) {
    throw new Error('not a login token');
  }
  return claims as T;
}
