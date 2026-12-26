/**
 * The "stop sending me this digest" link in each reply digest email: a token signed for one recipient of one account, so the link takes exactly that person
 * off that account's list and nothing else. It expires after STOP_LINK_DAYS (an old, forwarded copy cannot take someone off again months after they were
 * added back); every digest carries a fresh one, and using one twice changes nothing. Signed with a key derived
 * (HMAC) from the app's JWT secret but different from it and from every other link's key, so it can never be accepted as a login token or as another link.
 */
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { getJwtSecret } from '../config/jwt';
import { scopeFromKey, scopeKey, type DigestScope } from './replyDigestConfig';

const PURPOSE = 'reply-digest-stop';
export const STOP_LINK_DAYS = 60;

function stopLinkKey(): Buffer {
  return crypto.createHmac('sha256', getJwtSecret()).update('agentweb:reply-digest-stop:v1').digest();
}

export function signStopToken(scope: DigestScope, userId: string): string {
  return jwt.sign({ purpose: PURPOSE, scope: scopeKey(scope), userId: String(userId) }, stopLinkKey(), { algorithm: 'HS256', expiresIn: `${STOP_LINK_DAYS}d` });
}

/** What a stop token was signed for, or null when it is not a valid one. Never throws. */
export function readStopToken(token: unknown): { scope: DigestScope; userId: string } | null {
  if (typeof token !== 'string' || !token || token.length > 2000) return null;
  try {
    const decoded = jwt.verify(token, stopLinkKey(), { algorithms: ['HS256'] }) as any;
    const scope = scopeFromKey(decoded?.scope);
    if (decoded?.purpose !== PURPOSE || !scope || typeof decoded.userId !== 'string' || !decoded.userId.trim() || decoded.userId.length > 200) return null;
    return { scope, userId: decoded.userId };
  } catch {
    return null;
  }
}

/** The link itself, on the backend (it shows a page with a button; the page's form, and a mail program's one-click unsubscribe, POST to the same address). */
export function stopUrl(scope: DigestScope, userId: string, backendUrl: string = process.env.BACKEND_URL || 'https://api.agentweb.pro'): string {
  return `${backendUrl.replace(/\/+$/, '')}/api/reply-digest/stop?token=${encodeURIComponent(signStopToken(scope, userId))}`;
}
