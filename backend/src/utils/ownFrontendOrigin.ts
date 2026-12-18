/**
 * ENG-2840: whether a URL points at one of OUR frontends, for a redirect that carries something worth stealing (an OAuth code). Narrower
 * than the API's CORS list (app.ts): not `*.agentwebforms.com`, where customers publish pages, and not just any IP address.
 */

const OWN_HOSTS = /^(?:[a-z0-9-]+\.)?(?:agentweb\.pro|hireemma\.ai)$/;
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1'];
const IPV4 = /^\d+\.\d+\.\d+\.\d+$/;
const PRIVATE_IPV4 = /^(?:10\.\d+|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+$/;
const TUNNEL_HOSTS = /^[a-z0-9-]+\.(?:ngrok-free\.app|ngrok\.io)$/;

function parseUrl(value: unknown): URL | null {
  if (typeof value !== 'string') return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** The origin of `value` when it is one of our frontends, otherwise null. */
export function ownFrontendOrigin(value: unknown, env: NodeJS.ProcessEnv = process.env): string | null {
  const url = parseUrl(value);
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return null;
  const host = url.hostname;
  const secure = url.protocol === 'https:';
  // The same developer opt-in the CORS list asks for before it takes a tunnel.
  const developer = env.NODE_ENV === 'development' || env.CORS_ALLOW_NGROK === '1';
  const ours =
    [env.CUSTOMER_FRONTEND_URL, env.FRONTEND_URL].some((configured) => parseUrl(configured)?.origin === url.origin) ||
    (secure && OWN_HOSTS.test(host)) ||
    LOOPBACK_HOSTS.includes(host) ||
    // A test box that serves the portal and this API from one address.
    (IPV4.test(host) && parseUrl(env.BACKEND_URL)?.hostname === host) ||
    (developer && (PRIVATE_IPV4.test(host) || (secure && TUNNEL_HOSTS.test(host))));
  return ours ? url.origin : null;
}
