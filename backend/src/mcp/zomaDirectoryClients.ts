/**
 * Which app directory an OAuth client connects from: the Claude connectors directory or the ChatGPT
 * apps directory. OpenAI's app rules forbid selling or promoting a subscription inside the chat
 * (prices, trial offers, checkout links, upgrade prompts), so billing text for a ChatGPT caller is
 * neutral (zomaBilling.ts restrictsInChatSelling). Claude's directory rules do not, so a Claude caller
 * keeps today's text, as does every other client; it is still detected for funnel dimensions.
 *
 * Recognised the same way as a Databricks caller (zomaDatabricksOrigin.ts): from the redirect URIs
 * the client registered through DCR. Only the exact callbacks each platform documents count:
 *   - Claude (claude.ai web, Desktop, mobile, Cowork): https://claude.ai/api/mcp/auth_callback
 *     (https://claude.com/api/mcp/auth_callback is accepted too, in case the same callback is
 *     served from claude.com). Claude Code uses a loopback redirect, which says nothing about the
 *     app, so it is not matched.
 *   - ChatGPT: https://chatgpt.com/connector/oauth/{callback_id}, or the stable
 *     https://chatgpt.com/connector_platform_oauth_redirect.
 * Anything else (no client, a loopback, a lookalike host or path) is undefined: today's behaviour.
 */

export type ZomaDirectoryClient = 'claude' | 'chatgpt';

/**
 * App directories whose review of Zoma is still open. Tools added after the submission (LinkedIn Ads, Meta product
 * catalogs) are held back from callers connected from them, so the reviewers see the tool list they scanned. Every
 * other client (Claude Code, Cursor, Codex, Copilot, Databricks, Zoma tokens) gets them. Remove a directory once its
 * verdict is in. Claude directory: submitted 2026-12-14. ChatGPT app directory: submitted 2026-12-16.
 */
export const DIRECTORIES_IN_REVIEW: ReadonlySet<ZomaDirectoryClient> = new Set<ZomaDirectoryClient>(['claude', 'chatgpt']);

const CLAUDE_HOSTS = new Set(['claude.ai', 'claude.com']);
const CLAUDE_CALLBACK_PATH = '/api/mcp/auth_callback';
const CHATGPT_HOST = 'chatgpt.com';
const CHATGPT_STABLE_PATH = '/connector_platform_oauth_redirect';
/** /connector/oauth/{callback_id}: one non-empty path segment after the prefix. */
const CHATGPT_CALLBACK_PATH = /^\/connector\/oauth\/[^/]+$/;

function parseHttps(uri: string): URL | null {
  try {
    const url = new URL(uri);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

/** The directory a single redirect URI belongs to, or undefined. */
export function directoryClientOfRedirectUri(uri: string): ZomaDirectoryClient | undefined {
  const url = parseHttps(uri);
  if (!url) return undefined;
  const host = url.hostname.toLowerCase();
  // The lookbehind keeps this fast on a very long run of slashes (ENG-3768); the client chose this address itself.
  const path = url.pathname.replace(/(?<!\/)\/+$/, '');
  if (CLAUDE_HOSTS.has(host) && path === CLAUDE_CALLBACK_PATH) return 'claude';
  if (host === CHATGPT_HOST && (path === CHATGPT_STABLE_PATH || CHATGPT_CALLBACK_PATH.test(path))) return 'chatgpt';
  return undefined;
}

/** The directory an OAuth client connects from, from its registered redirect URIs (first match wins). */
export function directoryClientOf(redirectUris: readonly string[] | null | undefined): ZomaDirectoryClient | undefined {
  if (!Array.isArray(redirectUris)) return undefined;
  for (const uri of redirectUris) {
    if (typeof uri !== 'string') continue;
    const client = directoryClientOfRedirectUri(uri);
    if (client) return client;
  }
  return undefined;
}
