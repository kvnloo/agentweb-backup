// The calls a host app makes. Each one checks the shape of what it is given, builds one row that
// states what happened, and queues it for the log. No call throws, waits for the disk or the
// network, or decides what a row is worth: that is decided on the platform, from these fields.
import { createHash, randomBytes } from 'node:crypto';
import nodeFs from 'node:fs';
import { enabled, guard, withSecret } from './safe.mjs';
import { makeCode, checkCode, DOORS } from './codes.mjs';
import { accountRef, credentialRef, clean, cut, hasEmail, ID_SHAPE } from './clean.mjs';
import { createLog, logDir, testRunDir } from './log.mjs';
import { pageText, CHOSEN_VALUES } from './page.mjs';
import { trailFrom, testTicket, sendTrail } from './trail.mjs';

export const KIT = Object.freeze({ name: 'aim-thin', version: '0.1.38' });
export const PATHS = Object.freeze(['web', 'api', 'cli', 'mcp', 'agent']);
const ORIGINS = ['new', 'existing', 'unknown'];
const WORD = /^[a-z][a-z0-9_]{0,31}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MILESTONE = /^[a-z][a-z0-9_]{0,39}$/;
const TOOL = /^[A-Za-z][A-Za-z0-9_.\/-]{0,63}$/;
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const KEY_LIKE = /^(sk|rk|pk)[-_]|secret|token|bearer/i;          // an API key is not a key id
const isId = (v) => (typeof v === 'string' || Number.isSafeInteger(v)) && ID.test(String(v));
const isKeyId = (v) => isId(v) && String(v).length <= 64 && !KEY_LIKE.test(String(v));
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const usable = (s) => typeof s === 'string' && s.length >= 32;
const short = (text) => createHash('sha256').update(text).digest('hex').slice(0, 24);
const no = (error) => ({ ok: false, error });
/** The answers to "who chose" a sign-up may carry: the ones the page asks for, and the older words the dashboard
 *  already reads. Any other word is left out of the row, never stored and never read as another word; the sign-up
 *  itself is still written: a wrong label must never cost a whole sign-up. */
export const CHOSEN_OK = Object.freeze([...CHOSEN_VALUES, 'human', 'agent', 'agent_chose']);
/** The words already warned about in this process: one console line per word, however often it comes. */
const warnedWords = new Set();
const secretsNamed = new Set();
export const missingSecretWords = (names) => `aim: not recorded. ${names.join(' and ')} ${names.length === 1 ? 'is' : 'are'} not set where your app runs. Run node aim.mjs apply secrets --file .env --yes (your env file's name in place of .env), or add the three secrets to your host's settings, then restart your app.`;
/** The words a host is told when its chosenBy was not an allowed word. */
export const droppedWords = (w) => `aim: chosenBy ${JSON.stringify(cut(w, 40))} is not one of the allowed words `
  + `(${CHOSEN_VALUES.join(', ')}). It was left out, and the sign-up was still sent, with no "who chose" answer.`;
/** The words a host is told, once per process, when refunded() gets no refundId. The row is still written. */
export const NO_REFUND_ID = 'aim: refunded() was called with no refundId. Pass the refund\'s own id from your payment provider '
  + '(Stripe: refund.id) every time. Without it, one refund reported twice can be stored as two rows, and two refunds '
  + 'of the same amount as one. This refund was still recorded.';
let warnedRefund = false;
/** (since 0.1.36) The words a host is told, once per process, when paid() or refunded() gets a paymentId or refundId
 *  that is not an id's shape (ID_SHAPE in clean.mjs). Nothing is written for that call, as before; before 0.1.36 it
 *  answered bad_input with no word at all. */
export const BAD_PAYMENT_ID = 'aim: payment not recorded. paymentId and refundId must be your payment provider\'s own id: '
  + '4 to 100 letters, digits, - or _, with at least one letter (Stripe: pi_..., ch_..., re_...). A number alone, or an id '
  + 'with spaces or other signs, is not recorded.';
let warnedPaymentId = false;

/** seen() writes a row only for an account made at most this long ago. */
export const NEW_FOR_MS = 24 * 3600 * 1000;
const SKEW_MS = 5 * 60 * 1000;                                      // a server clock a little ahead is fine
/** The shape of a sign-up code. Only this shape is read from a cookie; anything else is left alone. */
export const CODE_SHAPE = /^aim1\.[a-z]\.[0-9a-f]{16}\.[0-9a-z]{1,10}\.[0-9a-f]{24}$/;
export const COOKIE = 'aim_code';

/** A time as milliseconds: a Date, an ISO date text, or a number (below 1e11 it is read as seconds), also as text of
 *  digits only ("1795852800", "1795852800000": Firebase's metadata.createdAt is such a text). Else null. */
function toMs(v) {
  if (typeof v === 'string' && /^\d{1,16}$/.test(v.trim())) v = Number(v.trim());
  const t = v instanceof Date ? v.getTime() : typeof v === 'string' ? Date.parse(v)
    : typeof v === 'number' ? (v < 1e11 ? v * 1000 : v) : NaN;
  return Number.isFinite(t) && t > 0 && t <= Number.MAX_SAFE_INTEGER ? Math.round(t) : null;
}

/** The sign-up code from the aim_code cookie, or null. Takes what the host has: the Cookie header text, a cookie
 *  store with get() (Next.js gives { value }), or a plain object of cookies. Never throws. */
export function codeFrom(cookies) {
  try {
    let v = null;
    if (typeof cookies === 'string') {
      for (const part of cookies.split(';')) {
        const i = part.indexOf('=');
        if (i > 0 && part.slice(0, i).trim() === COOKIE) { v = part.slice(i + 1).trim(); break; }
      }
    } else if (cookies && typeof cookies.get === 'function') {
      v = cookies.get(COOKIE);
    } else if (cookies && typeof cookies === 'object') {
      v = cookies[COOKIE];
    }
    if (v && typeof v === 'object') v = v.value;
    if (typeof v !== 'string' || v.length > 200) return null;
    v = decodeURIComponent(v).trim();
    return CODE_SHAPE.test(v) ? v : null;
  } catch { return null; }
}

/** Only the named fields are accepted; any other field, or any e-mail-shaped text, refuses the call. */
function take(input, allowed) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  for (const [k, v] of Object.entries(input)) {
    if (!allowed.includes(k)) return null;
    // headers, url: only the trail ticket is read from them. client, agent: nameOf() keeps a program's name and drops the
    // rest. code: only whether it is one of ours is kept (checkCode), never its text, so a wrong one must not lose the sign-up
    if (k !== 'page' && k !== 'headers' && k !== 'url' && k !== 'client' && k !== 'agent' && k !== 'code' && hasEmail(v)) return null;
  }
  return input;
}

/** The name a program gives for itself: an MCP client's clientInfo (its name), or the AI product an agent names at
 *  sign-up (the aim_agent field). Kept as at most 60 characters of letters, digits, space and . _ : / ( ) + -; null when
 *  nothing is left or it looks like an e-mail address. It names a program, never a person, and is only what the program
 *  says: the platform works out the AI product (claude, chatgpt, cursor...) from it and never trusts it. */
export function nameOf(v) {
  const raw = v && typeof v === 'object' && !Array.isArray(v) ? v.name : v;
  if (typeof raw !== 'string' || hasEmail(raw)) return null;
  const name = raw.slice(0, 200).replace(/[^A-Za-z0-9 ._:/()+-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60).trim();
  return name || null;
}

/** The AI agents a page read is labelled with: [token in the User-Agent, family, class], the platform's own list
 *  (its hosting connects use the same one). 'agent': fetched for a person who asked an assistant just now; 'crawler':
 *  read ahead of time for an index or a model. Longer names before shorter ones. */
export const AI_AGENTS = Object.freeze([
  ['ChatGPT-User', 'chatgpt', 'agent'], ['OAI-SearchBot', 'chatgpt', 'crawler'], ['GPTBot', 'chatgpt', 'crawler'],
  ['Claude-User', 'claude', 'agent'], ['Claude-SearchBot', 'claude', 'crawler'], ['ClaudeBot', 'claude', 'crawler'],
  ['Perplexity-User', 'perplexity', 'agent'], ['PerplexityBot', 'perplexity', 'crawler'], ['MistralAI-User', 'mistral', 'agent'],
  ['meta-externalagent', 'meta', 'crawler'], ['Amazonbot', 'amazon', 'crawler'], ['Bytespider', 'bytedance', 'crawler'],
  ['CCBot', 'commoncrawl', 'crawler'], ['DuckAssistBot', 'duckduckgo', 'crawler'], ['cohere-ai', 'cohere', 'crawler'],
].map((a) => Object.freeze(a)));
/** The known AI agent a request names in its User-Agent, as { family, cls }, or null. Only this label is ever kept:
 *  the User-Agent itself is not stored, sent or logged. A reader that is not on the list gets no label; on an MCP
 *  server's tool list its program's name is kept instead (programOf). */
export function agentOf(headers) {
  try {
    if (!headers) return null;
    const raw = typeof headers.get === 'function' ? headers.get('user-agent') : headers['user-agent'] ?? headers['User-Agent'];
    if (typeof raw !== 'string' || !raw) return null;
    const ua = raw.slice(0, 1024).toLowerCase();
    const hit = AI_AGENTS.find(([token]) => ua.includes(token.toLowerCase()));
    return hit ? { family: hit[1], cls: hit[2] } : null;
  } catch { return null; }
}

/** (since 0.1.38) The name of the program that asked an MCP server for its tools, from its User-Agent: what stands before
 *  the version, so "claude-code/2.1.354 (cli)" gives "claude-code", and never the rest of the header (version, system,
 *  device). AI apps name themselves there in words AI_AGENTS does not hold: openai-mcp, claude-code, Cursor. A browser
 *  gives null. Only letters, digits, space and . _ - from a first letter, 40 at most. Never throws. */
function programOf(headers) {
  try {
    const name = header(headers, 'user-agent').split(/[/(;,]|\sv?\d/i)[0].trim();
    return /^[A-Za-z][A-Za-z0-9 ._-]{1,39}$/.test(name) && !/^mozilla$/i.test(name) ? name : null;
  } catch { return null; }
}

/** The networks AI companies publish for their agents and crawlers: each company's IPv4 ranges, merged, space-separated.
 *  As this kit's release read them from openai.com/chatgpt-user.json, /searchbot.json, /gptbot.json and /chatgpt-connectors.json (since 0.1.38: ChatGPT's calls to an MCP server); claude.com/crawling/bots.json and
 *  Anthropic's outbound addresses (platform.claude.com/docs/en/api/ip-addresses: Claude's own calls, an MCP server's
 *  included); perplexity.com/perplexity-user.json and /perplexitybot.json. A company's later additions are not here: a read
 *  from one gets no network, never another company's. */
export const AI_NETWORKS = Object.freeze({
  openai: '3.12.200.18/32 3.140.2.201/32 3.227.175.240/32 4.7.10.112/30 4.7.11.196/30 4.14.111.0/28 4.17.25.128/29 4.19.160.0/28 4.38.166.228/30 4.53.139.144/28 4.151.71.176/28 4.151.119.48/28 4.184.61.192/28 4.185.216.109/32 4.189.118.208/28 4.189.119.48/28 4.193.45.192/28 4.197.22.112/28 4.197.64.0/27 4.197.64.48/28 4.197.64.64/28 4.197.115.112/28 4.201.52.48/28 4.201.58.144/28 4.201.67.32/28 4.201.102.32/27 4.201.102.96/28 4.201.232.64/28 4.205.27.128/28 4.205.128.176/28 4.218.24.64/28 4.226.200.16/28 4.226.226.32/28 4.227.36.0/25 4.228.101.112/28 4.232.94.208/28 8.244.149.100/30 9.129.0.0/16 9.160.34.144/28 9.160.36.16/28 9.160.96.16/28 9.160.107.48/28 9.160.107.112/28 9.160.128.16/28 9.160.128.64/28 9.160.163.128/28 9.163.101.48/28 9.205.8.48/28 9.205.8.64/28 9.205.25.128/28 9.205.30.128/27 9.205.30.176/28 9.205.93.224/27 9.205.94.0/28 9.205.94.144/28 9.205.128.32/27 9.223.181.208/28 9.234.96.192/28 9.234.97.96/28 12.12.47.194/32 12.12.56.24/29 12.12.56.32/29 12.12.56.224/27 12.77.42.78/32 12.79.34.30/32 12.79.201.188/30 12.79.202.152/29 12.79.202.228/30 12.79.202.232/30 12.79.225.144/30 12.105.90.64/27 12.108.172.96/28 12.117.245.68/30 12.129.184.64/26 12.162.186.200/29 13.65.138.112/28 13.66.216.176/28 13.67.72.16/28 13.71.2.208/28 13.76.32.208/28 13.76.116.80/28 13.78.76.112/28 13.83.167.128/28 13.83.237.176/28 13.223.161.115/32 13.237.176.161/32 13.238.110.96/32 15.168.252.168/32 18.218.234.253/32 20.14.99.96/28 20.15.237.208/28 20.17.108.192/28 20.24.18.144/28 20.24.189.176/28 20.25.151.224/28 20.41.226.160/28 20.42.10.176/28 20.44.100.224/28 20.45.178.144/28 20.52.118.0/28 20.55.229.144/28 20.56.38.160/28 20.57.199.192/28 20.59.229.32/28 20.63.180.96/28 20.63.221.64/28 20.65.156.80/28 20.65.170.144/28 20.68.151.224/28 20.70.48.32/28 20.78.100.240/28 20.78.130.48/28 20.78.132.48/28 20.78.197.96/28 20.80.77.144/28 20.83.39.160/28 20.83.243.176/28 20.89.220.64/28 20.98.18.80/28 20.102.212.144/28 20.113.211.112/28 20.113.225.112/28 20.118.254.192/26 20.125.40.252/32 20.125.66.80/28 20.125.112.224/28 20.125.144.144/28 20.161.75.208/28 20.165.109.32/28 20.168.7.192/28 20.168.18.32/28 20.169.6.224/28 20.169.7.48/28 20.169.73.32/28 20.169.73.64/28 20.169.77.0/25 20.169.78.48/28 20.169.78.64/28 20.169.78.128/28 20.169.78.160/28 20.169.78.192/28 20.169.86.224/27 20.169.118.16/28 20.170.184.16/28 20.170.184.32/27 20.170.184.64/27 20.171.53.224/28 20.171.123.64/28 20.171.137.175/32 20.171.206.0/23 20.172.29.32/28 20.189.206.112/28 20.192.5.176/28 20.194.1.0/28 20.195.206.224/28 20.196.92.176/28 20.196.213.160/28 20.197.251.144/28 20.199.211.160/28 20.199.242.0/28 20.199.243.192/28 20.200.212.240/28 20.203.190.208/28 20.204.112.64/28 20.206.101.192/28 20.206.103.80/28 20.208.196.80/28 20.210.211.192/28 20.212.62.208/28 20.215.187.208/28 20.215.219.128/28 20.215.219.160/28 20.215.219.208/28 20.218.30.240/28 20.218.31.128/28 20.218.47.192/26 20.219.29.208/28 20.219.30.112/28 20.219.71.192/28 20.219.161.192/28 20.219.184.96/28 20.221.78.80/28 20.222.28.96/28 20.222.36.192/28 20.222.59.224/28 20.226.108.176/28 20.227.140.32/28 20.228.106.176/28 20.235.87.224/28 20.235.167.48/28 20.241.32.36/32 20.249.63.208/28 20.250.6.128/28 20.250.136.64/28 20.254.201.208/28 23.98.142.176/28 23.98.186.64/28 23.98.186.96/28 23.98.186.176/28 23.98.186.192/28 23.101.217.176/28 23.102.140.144/28 23.102.141.32/28 23.102.145.48/28 24.82.185.0/29 35.85.104.4/32 35.164.6.66/32 35.164.191.49/32 40.67.164.144/28 40.67.175.0/25 40.74.200.208/28 40.74.202.80/28 40.81.67.96/28 40.81.234.144/28 40.84.221.208/28 40.84.221.224/28 40.88.27.77/32 40.90.214.16/28 40.116.73.208/28 40.119.36.240/28 40.122.118.93/32 40.122.118.119/32 40.122.118.202/32 40.124.155.160/28 40.124.161.0/28 40.124.164.32/28 40.124.218.208/28 40.124.218.224/28 40.124.227.208/28 40.124.234.176/28 40.124.249.160/27 43.202.230.227/32 44.221.134.118/32 44.249.227.138/32 45.147.211.96/29 48.210.238.0/28 48.215.128.176/28 48.215.128.192/28 48.218.181.198/32 48.221.40.176/28 48.221.184.80/28 48.221.184.96/28 50.145.17.208/28 50.145.17.224/29 50.151.105.128/30 50.151.105.136/29 50.213.205.80/29 50.235.235.72/29 51.8.102.0/24 51.8.155.48/28 51.8.155.112/28 51.57.0.96/28 51.57.158.96/27 51.57.158.128/27 51.57.163.16/28 51.57.163.32/28 51.59.24.64/27 51.59.48.80/28 51.107.73.176/28 51.116.2.80/28 51.116.221.96/28 51.142.84.16/28 52.2.184.223/32 52.6.94.121/32 52.17.188.55/32 52.43.161.225/32 52.119.123.85/32 52.141.1.0/28 52.141.1.208/28 52.141.20.16/28 52.147.52.144/28 52.148.4.16/28 52.148.129.32/28 52.156.77.144/28 52.159.227.32/28 52.159.249.96/28 52.161.49.96/28 52.165.212.48/28 52.172.129.160/28 52.173.219.96/27 52.173.221.16/28 52.173.221.176/28 52.173.221.208/28 52.173.234.16/28 52.173.234.80/28 52.173.235.0/28 52.176.139.64/28 52.183.217.240/28 52.190.137.16/28 52.190.137.144/28 52.190.139.48/28 52.190.142.64/28 52.190.190.16/28 52.190.251.112/28 52.208.217.159/32 52.225.75.208/28 52.230.152.0/24 52.231.30.48/28 52.231.34.176/28 52.231.39.144/28 52.231.50.64/28 52.236.94.144/28 52.241.146.208/28 52.242.132.224/27 52.248.46.224/28 52.253.140.64/28 52.255.109.80/28 52.255.109.96/28 52.255.109.144/28 52.255.111.0/28 52.255.111.80/28 54.146.117.34/32 54.180.197.31/32 54.186.130.118/32 54.204.77.0/32 54.227.131.66/32 56.155.71.179/32 57.133.92.112/31 57.153.213.64/28 57.154.174.112/28 57.154.175.0/28 57.154.187.32/28 61.105.58.228/30 62.96.221.184/29 64.71.12.112/28 64.124.21.196/32 64.124.191.96/28 66.193.99.66/32 67.207.103.240/28 68.154.28.96/28 68.220.57.64/28 68.221.77.176/28 68.221.180.96/28 70.153.32.16/28 70.153.32.32/28 70.153.87.224/28 70.153.189.192/28 70.156.152.96/28 74.7.35.48/28 74.7.35.112/28 74.7.36.64/27 74.7.36.96/28 74.7.36.128/27 74.7.36.224/28 74.7.104.240/28 74.7.108.96/28 74.7.175.128/25 74.7.227.0/24 74.7.228.0/23 74.7.230.0/25 74.7.241.0/24 74.7.242.0/23 74.7.244.0/25 74.152.51.224/28 74.152.65.144/28 74.152.67.176/28 74.159.8.16/28 74.159.51.96/28 74.159.127.128/28 74.161.200.96/28 74.224.217.64/28 74.226.253.160/28 74.248.37.160/28 76.77.188.112/29 77.75.96.48/29 79.244.198.212/30 80.169.53.32/28 85.211.128.16/28 85.211.128.32/28 98.87.72.221/32 100.31.168.162/32 100.60.156.189/32 104.44.128.240/28 104.192.219.204/30 104.208.184.192/28 104.210.139.192/28 104.210.139.224/28 104.210.140.16/28 104.210.140.128/28 108.179.20.6/31 112.220.228.112/29 115.42.241.224/29 128.85.198.32/28 128.177.85.168/30 128.177.174.162/32 130.33.24.99/32 132.196.82.48/28 132.196.86.0/24 134.33.102.192/28 134.138.52.16/28 134.138.52.64/28 134.138.52.96/28 134.138.52.128/28 134.138.57.64/27 134.138.57.176/28 134.138.58.32/28 134.149.233.80/28 135.13.64.240/28 135.116.84.112/28 135.116.136.160/28 135.119.98.112/28 135.220.73.208/28 135.220.73.240/28 135.220.208.92/32 135.233.181.16/28 135.234.27.89/32 135.234.64.0/24 135.237.131.208/28 135.237.133.48/28 137.135.191.176/28 138.91.46.96/28 145.132.136.96/28 148.76.185.192/27 148.109.10.28/30 148.109.36.240/28 149.97.160.16/28 152.44.170.32/29 158.158.5.32/28 158.158.7.32/28 158.158.103.32/28 159.180.234.92/30 168.63.252.240/28 172.132.67.96/28 172.134.248.0/27 172.162.248.64/28 172.167.32.228/32 172.167.161.96/32 172.170.1.80/28 172.170.225.0/28 172.170.241.80/28 172.171.234.186/32 172.172.206.48/28 172.175.152.224/28 172.177.53.240/28 172.178.140.144/28 172.178.141.112/28 172.178.141.128/28 172.182.193.80/28 172.182.193.224/28 172.182.194.32/28 172.182.194.144/28 172.182.195.48/28 172.182.202.0/25 172.182.207.0/25 172.182.209.208/28 172.182.211.192/28 172.182.213.192/28 172.182.224.0/28 172.183.143.224/28 172.183.222.128/28 172.191.70.179/32 172.191.238.68/32 172.192.112.208/28 172.197.160.192/28 172.197.163.32/28 172.197.202.176/28 172.197.203.16/28 172.198.52.224/27 172.198.58.176/28 172.198.78.192/28 172.198.79.112/28 172.198.161.128/28 172.199.137.80/28 172.202.52.96/28 172.203.190.80/28 172.203.190.112/28 172.203.190.128/28 172.204.18.48/28 172.204.28.224/28 172.204.29.176/28 172.204.29.192/28 172.204.96.80/28 172.205.189.192/28 172.206.38.240/28 172.207.1.32/28 172.212.172.160/28 172.212.231.96/27 172.215.215.32/28 173.195.76.0/26 180.222.194.124/30 184.73.124.134/32 191.232.238.96/28 191.233.197.0/28 191.233.199.160/28 191.234.167.144/28 191.235.99.160/28 191.237.249.64/28 194.46.223.16/28 195.171.64.176/28 199.47.142.0/23 199.241.201.152/29 203.125.229.136/29 203.149.223.128/29 208.52.97.112/29 208.69.43.136/29 208.80.35.32/27 208.184.8.84/30 208.184.8.104/29 209.247.142.56/30 209.247.151.176/28 209.249.37.128/26 209.249.246.178/31 213.122.44.84/31 216.64.170.234/32 217.111.182.45/32 217.111.242.24/29',
  anthropic: '34.152.124.140/32 34.153.21.190/32 34.162.27.34/32 34.162.86.102/32 34.162.90.102/32 34.162.111.78/32 34.162.153.71/32 34.162.191.81/32 34.162.230.222/32 34.162.244.71/32 34.186.252.4/32 136.79.143.251/32 136.83.20.215/32 153.61.208.0/20 160.79.104.0/21 216.73.216.0/22',
  perplexity: '3.41.218.160/29 3.222.232.239/32 3.224.62.45/32 18.97.1.228/32 18.97.9.96/29 18.97.43.80/29 18.210.92.235/32 34.193.163.52/32 44.208.221.197/32 107.20.236.150/32',
});

/** The AI products a person can come from, as [site, name]: a link's referrer on that site (or under it), or a link's
 *  utm_source naming the site or the name, says the visit came from that product. Only the name is ever kept. The
 *  browser script (aim-carry.mjs) holds the same list. Longer sites before shorter ones. */
export const AI_SOURCES = Object.freeze([
  ['chat.openai.com', 'chatgpt'], ['chatgpt.com', 'chatgpt'], ['claude.ai', 'claude'], ['perplexity.ai', 'perplexity'],
  ['gemini.google.com', 'gemini'], ['copilot.microsoft.com', 'copilot'], ['chat.mistral.ai', 'mistral'], ['meta.ai', 'meta'],
  ['chat.deepseek.com', 'deepseek'], ['grok.com', 'grok'],
].map((a) => Object.freeze(a)));
const AI_NAMES = new Set(AI_SOURCES.map(([, n]) => n));
/** Names that mean something else as a bare utm_source word: utm_source=meta tags Facebook and Instagram ads. Only the
 *  site (meta.ai) counts for them. */
const NOT_BARE = new Set(['meta']);
/** The AI product a site name or a utm_source word stands for, or null. */
function aiNamed(v) {
  if (typeof v !== 'string' || !v || v.length > 255) return null;
  const h = v.trim().toLowerCase().replace(/^www\./, '');
  if (AI_NAMES.has(h) && !NOT_BARE.has(h)) return h;
  const hit = AI_SOURCES.find(([site]) => h === site || h.endsWith(`.${site}`));
  return hit ? hit[1] : null;
}
const header = (headers, name) => {
  const v = typeof headers.get === 'function' ? headers.get(name) : headers[name] ?? headers[name.replace(/(^|-)\w/g, (c) => c.toUpperCase())];
  return typeof (Array.isArray(v) ? v[0] : v) === 'string' ? (Array.isArray(v) ? v[0] : v) : '';
};
const ipv4 = (text) => {
  const m = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i.exec(text);
  return m && m.slice(1).every((p) => Number(p) <= 255) ? m.slice(1).reduce((n, p) => n * 256 + Number(p), 0) : null;
};
let networks = null; // [[company, [[first, last], ...]], ...]: AI_NETWORKS as numbers, built on the first call
/** The AI company whose published network a request came from ('openai', 'anthropic' or 'perplexity'), or null. The address
 *  is the one the host writes: on Vercel (env.VERCEL) its x-vercel-forwarded-for, x-real-ip or x-forwarded-for, which it
 *  overwrites; on Netlify (env.NETLIFY) only x-nf-client-connection-ip; on Cloudflare Workers only cf-connecting-ip. A
 *  header a visitor sent that the host does not set is never read there. Elsewhere the first present of those, in that
 *  order, then x-forwarded-for's first entry: a proxy in front may pass a visitor's own text in them, so there it is a
 *  best effort, as the User-Agent is. The address is only compared here: never kept, sent or logged. A person's address
 *  is on no such list, so a person's read gets null. Never throws. */
export function networkOf(headers, env = {}) {
  try {
    if (!headers) return null;
    const on = (k) => typeof env?.[k] === 'string' && env[k] !== '';
    const names = on('VERCEL') ? ['x-vercel-forwarded-for', 'x-real-ip', 'x-forwarded-for'] : on('NETLIFY') ? ['x-nf-client-connection-ip']
      : onWorkers() ? ['cf-connecting-ip']
      : ['cf-connecting-ip', 'x-vercel-forwarded-for', 'x-nf-client-connection-ip', 'x-real-ip', 'x-forwarded-for'];
    const name = names.find((h) => header(headers, h));
    const ip = name ? ipv4(header(headers, name).split(',')[0].trim()) : null;
    if (ip === null) return null;
    networks ??= Object.entries(AI_NETWORKS).map(([who, list]) => [who, list.split(' ').map((r) => {
      const [base, bits] = r.split('/');
      const first = ipv4(base);
      return [first, first + 2 ** (32 - Number(bits)) - 1];
    })]);
    return networks.find(([, ranges]) => ranges.some(([a, b]) => ip >= a && ip <= b))?.[0] ?? null;
  } catch { return null; }
}
/** The AI product a page request came from, from its Referer header or its address's utm_source, or null. Neither is
 *  kept: only the product's name is returned. Never throws. */
export function aiFrom({ headers, url } = {}) {
  try {
    if (headers) {
      const ref = header(headers, 'referer');
      if (ref) { try { const n = aiNamed(new URL(ref).hostname); if (n) return n; } catch { /* not an address */ } }
    }
    if (url) {
      const u = String(url).split('#')[0];
      const q = u.indexOf('?');
      return q < 0 ? null : aiNamed(new URLSearchParams(u.slice(q + 1)).get('utm_source'));
    }
    return null;
  } catch { return null; }
}
export const FROM_COOKIE = 'aim_from';
/** The AI product the browser came from, from the aim_from cookie that aim-carry.js keeps, or null. Takes what codeFrom
 *  takes: the Cookie header text, a cookie store with get(), or a plain object of cookies. Never throws. */
export function fromOf(cookies) {
  try {
    let v = null;
    if (typeof cookies === 'string') {
      for (const part of cookies.split(';')) {
        const i = part.indexOf('=');
        if (i > 0 && part.slice(0, i).trim() === FROM_COOKIE) { v = part.slice(i + 1).trim(); break; }
      }
    } else if (cookies && typeof cookies.get === 'function') v = cookies.get(FROM_COOKIE);
    else if (cookies && typeof cookies === 'object') v = cookies[FROM_COOKIE];
    if (v && typeof v === 'object') v = v.value;
    return typeof v === 'string' && AI_NAMES.has(v.trim()) ? v.trim() : null;
  } catch { return null; }
}
/** At most this many visit rows a minute from one running app: made-up referrers cost little. */
export const VISITS_PER_MINUTE = 120;

/** The kit sends its own rows: a first send a little after start, then every 5 minutes, in this process; once more on SIGTERM/SIGINT. */
export const FIRST_SEND_MS = 2 * 60 * 1000;
export const SEND_EVERY_MS = 5 * 60 * 1000;
/** AIM_AUTO_SEND=0 (or false, off, no) stops the kit's own sending, for an install that keeps its own hourly job. */
export const autoSendOn = (env = {}) => enabled({ AIM_ENABLED: env.AIM_AUTO_SEND });
/** The shape of a platform connection key (aik_<company>_<32 letters or digits>). The kit sends only with such a key. */
export const PLATFORM_KEY = /^aik_([a-z0-9-]{1,32})_[A-Za-z0-9]{32}$/;
/** Serverless hosts, where no process stays running: the kit starts no timer there (they would be frozen between
 *  requests, or hold a request open). Such a host sends with waitUntil or its own scheduled job. */
export const SERVERLESS_HOSTS = Object.freeze(['VERCEL', 'AWS_LAMBDA_FUNCTION_NAME', 'NETLIFY',
  'K_SERVICE',                  // Google Cloud Run and Cloud Functions
  'FUNCTIONS_WORKER_RUNTIME']); // Azure Functions
export const onServerless = (env = {}) => SERVERLESS_HOSTS.some((name) => typeof env[name] === 'string' && env[name] !== '');
/** Cloudflare Workers and Pages Functions (workerd), which name themselves in navigator.userAgent. Their env holds none of
 *  the SERVERLESS_HOSTS names, but no disk there lasts or can be written, and no timer outlives a request: the kit sends
 *  there as on a serverless host. */
const onWorkers = () => { try { return globalThis.navigator?.userAgent === 'Cloudflare-Workers'; } catch { return false; } };
/** A test run of the host app (jest, vitest, node --test, or NODE_ENV=test): the kit starts no sender there, so the
 *  test runner's fake timers never meet the kit's timer, and nothing is sent automatically during the run.
 *  The rows are still written, but to the test-run folder inside the log folder (testRunDir), which no sender reads:
 *  a later send from the log folder (the app's own sender or node aim/push.mjs) never sends test rows (SENIOR-581 L3).
 *  With AIM_ENABLED=0 for its tests the host writes no rows at all (PRR-574 M1). A server started with NODE_ENV=test
 *  sends nothing by itself. */
export const TEST_RUNNERS = Object.freeze(['JEST_WORKER_ID', 'VITEST', 'NODE_TEST_CONTEXT']);
export const inTestRun = (env = {}) => env.NODE_ENV === 'test'
  || TEST_RUNNERS.some((name) => typeof env[name] === 'string' && env[name] !== '');
/** The kit's own words where the hourly job's words name a command to run again. */
export const KIT_WORDS = Object.freeze({
  bad_url: 'aim: not sent. The aim.config.json your app gives the kit names no valid platform address. Correct its "platform" field, then restart your app.',
  wrong_company: "aim: not sent. The connection key where your app runs (AIM_SECRET) belongs to a different company than the one aim.config.json names. Use this company's key, then restart your app.",
  not_set: 'aim: not sent. The connection key where your app runs (AIM_SECRET) is not a C-suite connection key. Put the connection key from C-suite (Settings, then Connection keys) there, then restart your app.',
  redirect: 'aim: rows were not sent. The platform address in aim.config.json answered with a redirect, so the kit did not follow it. Nothing was lost: the rows stay on this computer. Correct its "platform" field, then restart your app.',
  no_key: 'aim: this app sends nothing by itself. The connection key (AIM_SECRET) is not set where it runs, so its rows wait on this computer. On your live server, set it (C-suite: Settings, then Connection keys), then restart your app. On your own computer, or where an hourly job sends the rows, this is fine.',
});
/** The one line said when a send failed before push() could answer. */
export const SEND_FAILED = 'aim: the automatic send stopped before anything was sent. Nothing was lost: the rows stay on this computer and go with the next send, in about 5 minutes.';
/** Said once per log folder when a server started with NODE_ENV=test (no test runner) has a platform key: most likely a
 *  live server started by mistake, whose rows go to the test-run folder and are not sent (SENIOR-574 LOW). */
export const TEST_RUN_WORDS = 'aim: this is a test run (NODE_ENV=test), so rows go to the test-run folder inside your log folder and are not sent. Start your live server without NODE_ENV=test.';
/** Log folders whose test-run line (TEST_RUN_WORDS) was already said in this process. */
const testRunNamed = new Set();
/** One sender per log folder in this process, however often createAim() is called. */
const senders = new Map();
/** Log folders whose key that is set but is not a platform key was already named in this process: said once. */
const keyNamed = new Set();
/** Who writes to each log folder in this process: the first company and platform that do. A folder's sender sends every
 *  row in it with one key, so a kit of another company or platform writes no row there (folder_taken). */
const folderOwners = new Map();
const folderTakenSaid = new Set();
/** Said once per folder and company when a second company or platform of this app would write to the same log folder. */
export const folderTakenWords = (dir) => `aim: rows were not written. The log folder ${dir} already holds the rows of another company or platform in this app, and every row in one folder is sent with one connection key. Give each company its own folder: set "log_dir" in its aim.config.json, then restart your app.`;
/** The connection key without the spaces or line ends around it (a .env file saved with Windows line ends adds a CR). */
export const platformKey = (env = {}) => String((env && env.AIM_PLATFORM_KEY) || '').trim();

/** Starts the kit's own sending for one log folder: one timer for the first send and one every 5 minutes, both unref'd, so
 *  they never keep the process alive; and, once per process, the send on SIGTERM or SIGINT (hookShutdown, below).
 *  Each send is the same push() as `node aim/push.mjs`, which takes the folder's lock (send.lock): two processes on one
 *  disk, or this and an hourly job, never send at the same time. Nothing here throws into the host app: a failed send
 *  writes one plain line (warn) and the rows wait for the next send. `timers`, `fetch`, `warn`, `proc`, `budgetMs`: tests. */
export function startSender({ config = {}, env = process.env, store, fetch, warn = console.warn,
  timers = globalThis, firstMs = FIRST_SEND_MS, everyMs = SEND_EVERY_MS, modeNow, proc = globalThis.process, budgetMs = SHUTDOWN_BUDGET_MS } = {}) {
  try {
    const key = store && typeof store.dir === 'string' ? store.dir : null;
    if (!key) return null;
    if (senders.has(key)) return senders.get(key);
    let running = null;
    const said = new Set();                                        // each failure line once, until a send works again
    const say = (line) => { try { if (line) warn(line); } catch { /* a broken console must not reach the host */ } };
    const sayOnce = (line) => { if (line && !said.has(line)) { said.add(line); say(line); } };
    async function once() {
      try {
        const { push, failWords } = await import('./push.mjs');
        // the check-in says the mode the rows are written in now (go-live or test-mode since the app started)
        const r = await push({ config: typeof modeNow === 'function' ? { ...config, mode: modeNow() } : config, env, log: store, fetch: fetch || globalThis.fetch });
        if (r.ok === true) { said.clear(); say(r.notice); return r; }
        if (r.skipped !== 'sending') sayOnce(KIT_WORDS[r.skipped || r.error] || failWords(r, { kit: true }) || r.notice); // "sending": another process sends these rows now
        return r;
      } catch {
        sayOnce(SEND_FAILED);
        return { ok: false, error: 'failed' };
      }
    }
    const send = () => {
      if (!running) running = once().catch(() => ({ ok: false, error: 'failed' })).finally(() => { running = null; });
      return running;
    };
    const tick = () => { send().catch(() => {}); };
    const first = timers.setTimeout(tick, firstMs + Math.floor(Math.random() * 30000)); // spread: cluster workers start together
    const every = timers.setInterval(tick, everyMs);
    for (const t of [first, every]) if (t && typeof t.unref === 'function') t.unref();
    const sender = {
      dir: key, send, shutdown: async () => { try { await store.flush(); } catch { /* the send takes what is on disk */ } return send(); },
      stop: () => { try { timers.clearTimeout(first); timers.clearInterval(every); } catch { /* gone already */ } senders.delete(key); },
    };
    senders.set(key, sender); hookShutdown(proc, timers, budgetMs);
    return sender;
  } catch { return null; }
}

/** How often a running server looks at aim.config.json for a new mode (go-live, test-mode). */
export const MODE_WATCH_MS = 2000;
const modeFiles = new Map();
/** aim.config.json beside the aim/ folder, where the install tool writes it, or null where that is not known. */
const configBeside = () => { try { return new URL('../aim.config.json', import.meta.url); } catch { return null; } };
/** Watches the config file for a new mode, so a server that runs all the time takes go-live or test-mode from its next
 *  row, with no restart. The look is fs.watchFile (it never keeps the process alive and never runs inside a call, so no
 *  call waits for the disk). Only a file of the same company and platform counts. Not watchable here: null, and the
 *  mode the app started with stays. */
export function watchMode(file, config, interval = MODE_WATCH_MS) {
  if (!file) return null;
  const key = String(file);
  let watch = modeFiles.get(key);
  if (config === undefined && watch?.owners.size === 1) return watch.owners.values().next().value;
  if (typeof config?.company !== 'string' || typeof config.platform !== 'string') return null;
  if (!watch) {
    const owners = new Map();
    // reads can end out of order: a read started before a newer one never replaces the newer one's mode for its owner
    const applied = new WeakMap();
    let nextRead = 0;
    const changed = (now) => {
      if (!(now?.mtimeMs > 0)) return;
      const readNumber = ++nextRead;
      nodeFs.readFile(file, 'utf8', (err, text) => {
        if (err) return;
        let updated;
        try { updated = JSON.parse(text); } catch { return; }
        if (typeof updated?.company !== 'string' || typeof updated.platform !== 'string') return;
        const target = owners.get(JSON.stringify([updated.company, updated.platform]));
        if (!target || readNumber <= (applied.get(target) ?? 0)) return;
        applied.set(target, readNumber);
        target.mode = updated.mode === 'live' ? 'live' : 'test';
      });
    };
    try { nodeFs.watchFile(file, { interval, persistent: false }, changed); } catch { return null; }
    watch = { file, owners, changed };
    modeFiles.set(key, watch);
  }
  const owner = JSON.stringify([config.company, config.platform]);
  if (!watch.owners.has(owner)) watch.owners.set(owner, { mode: null, file });
  return watch.owners.get(owner);
}

export function stopModeWatch() {
  for (const { file, owners, changed } of modeFiles.values()) {
    owners.clear();
    try { nodeFs.unwatchFile(file, changed); } catch { /* already gone: nothing to stop */ }
  }
  modeFiles.clear();
}

/** The sender of one log folder in this process, or null. Its send() runs one send now, or returns the one running. */
export const senderFor = (dir) => senders.get(dir) || null;
/** Stops every sender of this process (for tests and a clean shutdown). */
export function stopSenders() { for (const s of [...senders.values()]) s.stop(); unhookAll(); }

/** Serverless (waitUntil): rows a send could not take yet, per platform and company, in this running copy of the app. */
const parked = new Map();
/** At most this many rows wait in memory; older ones past it are dropped and counted (the next ping says how many). */
export const PARKED_MAX = 1000;
const marked = new Set();
/** Serverless counts per platform and company, kept for this running copy: the hourly ping reports them. */
const counts = new Map();
const warnedSends = new Set();
/** The one line said, once per kind of failure, when a serverless send did not reach the platform: what happened in
 *  plain words (no raw code), when the rows go again, and what is lost. `why` is sendRows' error word. */
export function waitWords(why) {
  const w = String(why || 'failed');
  const http = /^http_(\d{3})$/.exec(w);
  const what = w === 'busy' ? 'The platform is busy (503 or 429) and asked the kit to wait.'
    : w === 'timeout' ? 'The platform did not answer in time.'
    : w === 'fetch_failed' ? "The platform could not be reached (network error). If this continues, check that your host allows outgoing requests to the platform's address."
    : w === 'out_of_time' ? 'The kit ran out of its 3 seconds for this request before every row was sent.'
    : http ? `The platform answered with an error (HTTP ${http[1]}). If this continues, send this line to support.`
    : 'The kit met an unexpected error. If this continues, send this line to support.';
  const when = w === 'busy' ? 'once the wait the platform asked for has passed (at most one hour)'
    : w === 'out_of_time' ? 'with the next request this instance handles'
    : w === 'http_403' ? 'with a request this instance handles at least one hour from now'
    : 'with a request this instance handles at least one minute from now';
  return `aim: some rows were not sent yet. ${what} They are sent ${when}. Up to ${PARKED_MAX.toLocaleString('en-US')} rows wait in memory; `
    + 'older rows beyond that limit are dropped and counted in the next status ping. Rows still waiting when the instance stops are lost.';
}
/** Serverless words where the hourly job's words name a command to run again: a serverless app is deployed, not run. */
export const WAIT_WORDS = Object.freeze({
  not_set: 'aim: rows were not sent. The connection key where your app runs (AIM_SECRET) is missing, or is not a C-suite connection key. '
    + 'Put the connection key from C-suite (Settings, then Connection keys) on your host with node aim.mjs host, then deploy again. '
    + "On Cloudflare Workers, also pass the Worker's env to createAim.",
  bad_url: 'aim: rows were not sent. The aim.config.json your app gives the kit names no valid platform address. Correct its "platform" field, then deploy again.',
  wrong_company: "aim: rows were not sent. The connection key where your app runs (AIM_SECRET) belongs to a different company than the one aim.config.json names. Use this company's key, then deploy again.",
  redirect: 'aim: rows were not sent. The platform address in aim.config.json answered with a redirect, so the kit did not follow it. Correct its "platform" field, then deploy again.',
  bad_key: 'aim: rows were not sent. C-suite refused the connection key in AIM_SECRET (401). Create a new connection key in C-suite (Settings, then Connection keys), '
    + "put it on your host with node aim.mjs host, then deploy again. Until then, this instance tries again once an hour. "
    + `Up to ${PARKED_MAX.toLocaleString('en-US')} rows wait in memory and are lost when the instance stops.`,
  key_type: 'aim: rows were not sent. C-suite refused the connection key in AIM_SECRET (403) because this type of key cannot send rows. '
    + 'Create a new connection key in C-suite (Settings, then Connection keys) that can send your figures, put it on your host with node aim.mjs host, '
    + 'then deploy again. Until then, this instance tries again once an hour. '
    + `Up to ${PARKED_MAX.toLocaleString('en-US')} rows wait in memory and are lost when the instance stops.`,
  rows_refused: 'aim: the platform refused some rows (for example, a row dated ahead of its clock), so they were not stored. The other '
    + 'rows were stored. Refused rows are not sent again; if this continues, send this line to support.',
});

/** A serverless send that has not ended this long after it started is taken as dead: the host stopped it (a Cloudflare
 *  Worker's request ended with no waitUntil, an AWS Lambda function was frozen when its handler returned). A send that
 *  runs ends within its time budget (3 seconds), so a live one is never taken. Its rows go with the next send, which
 *  starts at once. The platform stores a row once, so a dead send that still ends after all costs nothing. */
export const SEND_DEAD_MS = 10 * 1000;
/** True when the work ends within ms; false when the time runs out first, or when the work can never end here (on
 *  Cloudflare, a request cannot wait for a promise of a request that has ended). Never throws. */
const endsWithin = (work, ms) => new Promise((done) => {
  let timer = null;
  try { timer = setTimeout(() => done(false), ms); } catch { /* no timer here: wait for the work alone */ }
  Promise.resolve(work).then(() => done(true), () => done(false)).finally(() => { try { clearTimeout(timer); } catch { /* gone */ } });
});

/** The serverless log: rows stay in memory and go to the platform in the background, in one small batch, through
 *  the host's waitUntil (Vercel `waitUntil`, Cloudflare `ctx.waitUntil`). No file and no lock; each send has a short time
 *  budget, and no timer runs except while flush() waits. Rows a send could not take wait for the next send of this running
 *  copy. Never throws. `clock` is for tests. */
function waitLog({ config = {}, env, waitUntil, fetch, warn = console.warn, budgetMs, clock = Date.now, lambda = false } = {}) {
  const id = `${config.platform}|${config.company}`;
  if (!counts.has(id)) counts.set(id, { written: 0, dropped: 0, errors: 0, bad_lines: 0, refused: 0 });
  const stats = counts.get(id);
  let rows = [], current = null;                                   // current: the send that runs, { since, taken, dead, done }
  const deadMs = Math.max(SEND_DEAD_MS, (Number(budgetMs) || 0) + 2000);
  const age = (send) => { try { return clock() - send.since; } catch { return 0; } };
  const say = (why, line) => {
    try { if (line && !warnedSends.has(why)) { warnedSends.add(why); warn(line); } } catch { /* a broken console must not reach the host */ }
  };
  const keep = (list) => {
    const next = [...(Array.isArray(list) ? list : []), ...(parked.get(id) || [])];
    if (next.length > PARKED_MAX) { stats.dropped += next.length - PARKED_MAX; next.splice(0, next.length - PARKED_MAX); }
    if (next.length) parked.set(id, next); else parked.delete(id);
  };
  /** A send outlived the request or handler that started it. On AWS Lambda that is a handler that returned with no
   *  await aim.flush(): one line, once per process, says so. */
  const outlived = () => {
    if (!lambda || noFlushSaid) return;
    noFlushSaid = true;
    try { warn(NO_FLUSH_LAMBDA); } catch { /* a broken console must not reach the host */ }
  };
  /** A send taken as dead: the rows it took wait for the next send, and what it may still answer is not read. */
  const bury = (send) => {
    send.dead = true;
    if (send.taken) keep(send.taken);
    if (current === send) current = null;
    outlived();
  };
  async function sendSoon(send) {
    await null; await null;                                          // the rows of the same call chain go together
    if (send.dead) return { ok: false, error: 'failed' };
    const all = [...(parked.get(id) || []), ...rows];
    rows = []; parked.delete(id);
    send.taken = all;
    try {
      const { sendRows, failWords } = await import('./push.mjs');
      const r = await sendRows({ config, env, fetch: fetch || globalThis.fetch, rows: all, stats, ...(budgetMs ? { budgetMs } : {}) });
      if (send.dead) return r;                                       // its rows already wait for the next send
      keep(r.left);
      stats.refused += Number(r.refused) || 0;                       // the next ping counts them
      if (age(send) > deadMs) outlived();                            // the host froze it mid-send: its error words would mislead
      else if (r.skipped && r.skipped !== 'off') say(r.skipped, WAIT_WORDS[r.skipped] || failWords(r));
      else if (r.error) say(r.error, WAIT_WORDS[r.error] || waitWords(r.error));
      if (r.ok) warnedSends.clear();                                 // SENIOR-522 L1: a later outage is said again
      return r;
    } catch {
      if (send.dead) return { ok: false, error: 'failed' };
      keep(all);
      say('failed', waitWords('failed'));
      return { ok: false, error: 'failed' };
    }
  }
  function schedule() {
    if (current && age(current) <= deadMs) return;
    if (current) bury(current);                                      // dead: a later request or invocation sends again
    const send = { since: clock(), taken: null, dead: false, done: null };
    current = send;
    send.done = sendSoon(send).catch(() => ({ ok: false, error: 'failed' })).finally(() => {
      if (current !== send) return;
      current = null;
      if (rows.length) schedule();
    });
    try { waitUntil(send.done); } catch { /* the host refused it: the send still runs while this copy lives */ }
  }
  return {
    dir: null, stats,
    append(obj) {
      try {
        rows.push(obj); stats.written += 1;
        // Also while a send runs (SEC-522 L1). PRR-522 LOW 4, kept on purpose: the rows in that send are older, but they
        // may still be stored, so they are not dropped before its answer; once it ends, keep() and the next send drop
        // the oldest of all. Only rows past the cap within one send's 3 seconds are trimmed here, and each is counted.
        if (rows.length > PARKED_MAX) { stats.dropped += rows.length - PARKED_MAX; rows.splice(0, rows.length - PARKED_MAX); }
        schedule(); return true;
      } catch { stats.errors += 1; return false; }
    },
    /** Waits for the send that is running (for a host without waitUntil, and for tests), at most until it is taken as
     *  dead. A dead send, or one this request cannot wait for (Cloudflare: started by a request that has ended), is
     *  replaced by a new send of its rows, and flush() waits for that one. */
    flush: async () => {
      while (current) {
        const send = current;
        const left = deadMs - age(send);
        if (left > 0 && await endsWithin(send.done, left)) continue;
        if (current !== send) continue;
        bury(send);
        if (rows.length || parked.has(id)) schedule();
      }
    },
    markOnce(name) { const k = `${id}|${name}`; if (marked.has(k)) return false; marked.add(k); return true; },
  };
}
/** For tests: forgets the rows waiting in memory and the warnings already said. */
export function resetWaiting() { parked.clear(); marked.clear(); warnedSends.clear(); counts.clear(); noWaitSaid = false; noFlushSaid = false; }

/** Said once per process on Vercel when createAim is given no waitUntil (and no log). It says what happens (the rows
 *  are still sent, in the background, and some may not arrive), and only on the host that has a waitUntil to pass. */
export const NO_WAIT_UNTIL = 'aim: Rows are sent in the background without waitUntil, so Vercel may stop the function before some of them reach the platform. To send every row, pass waitUntil from @vercel/functions to createAim.';
/** The same, once per process, on Cloudflare Workers and Pages Functions (onWorkers). */
const NO_WAIT_UNTIL_WORKERS = 'aim: Rows are sent in the background without waitUntil, so Cloudflare may stop the Worker before some of them reach the platform. To send every row, pass ctx.waitUntil.bind(ctx) and the Worker\'s env to createAim.';
let noWaitSaid = false;
/** Said once per process on AWS Lambda, which has no waitUntil, when a send was still running after the handler had
 *  returned: Lambda freezes the function then, and the send is cut. Seen when the function runs again (SEND_DEAD_MS). */
export const NO_FLUSH_LAMBDA = 'aim: Rows were still being sent when your handler returned, so AWS Lambda may freeze the function before some of them reach the platform. To send every row, put await aim.flush() before each return in your handler.';
let noFlushSaid = false;
/** The stand-in for a missing waitUntil: the send is left to run while this copy of the app lives. */
const standInWait = (work) => { Promise.resolve(work).catch(() => {}); };

const remoteLive = new Set();
const remoteIdentity = (config, env) => {
  const key = platformKey(withSecret(env));
  const match = key.match(PLATFORM_KEY);
  return match && match[1] === config.company ? short(JSON.stringify([config.platform, config.company, key])) : null;
};
export function acceptRemoteMode(config, env, response) {
  if (response?.ok !== true || response.mode !== 'live') return;
  const id = remoteIdentity(config, env);
  if (!id) return;
  if (remoteLive.size >= 128 && !remoteLive.has(id)) remoteLive.delete(remoteLive.values().next().value);
  remoteLive.add(id);
}
/** The rule for every row (since kit 0.1.24): TEST when a person chose test (stay_test) or the app runs
 *  as a local development server (NODE_ENV=development, as next dev and vite set it); otherwise LIVE when this install's
 *  file says live (new installs do since tool 0.1.32) or the platform said so. A test run (NODE_ENV=test) sends nothing. */
export const devServer = (env = {}) => env.NODE_ENV === 'development';
export function effectiveMode(config, env) {
  if (config.stay_test === true || devServer(env)) return 'test';
  return config.mode === 'live' || remoteLive.has(remoteIdentity(config, env)) ? 'live' : 'test';
}

export function createAim({ config = {}, env: given = process.env, now = Date.now, log, autoSend = true, waitUntil, sender: options = {} } = {}) {
  const env = withSecret(given);                                  // AIM_SECRET fills an old name that is not set
  const stats = { errors: 0, slow: 0, held: 0, refused: 0 };
  const on = enabled(env);
  const more = options && typeof options === 'object' ? options : {};
  const workers = onWorkers();
  // A server's own disk log (no log given, not serverless): the config file is watched for a new mode (watchMode).
  // `sender.configFile` names another file (for tests).
  const watched = !log && !onServerless(env) && !workers && !inTestRun(env) ? watchMode(typeof more.configFile === 'string' ? more.configFile : configBeside(), config,
    Number.isSafeInteger(more.modeWatchMs) && more.modeWatchMs > 0 ? more.modeWatchMs : MODE_WATCH_MS) : null;
  const modeNow = () => (devServer(env) ? 'test' : (watched && watched.mode) || effectiveMode(config, env));
  const paths = Array.isArray(config.paths) ? config.paths.filter((p) => PATHS.includes(p)) : [];
  // The kit sends by itself when the connection key is set: no hourly job to set up. Off with AIM_AUTO_SEND=0.
  // Not in a test run of the host app (inTestRun): no timer and no waitUntil send; the rows go to the test-run folder.
  const sending = on && autoSend !== false && autoSendOn(env) && !inTestRun(env);
  // Serverless (Vercel, Cloudflare Workers): the host passes its waitUntil, and rows go in the background. With no
  // usable key nothing is sent and one aim: line says so; the rows never go to a disk log there (it does not last).
  // A serverless host that is not handed waitUntil (and no log): one aim: line says so, once per process, and the rows go
  // through the same background send with a stand-in waitUntil. The send runs while this copy of the app lives, which
  // the host may cut short, so stats.sending is false: the kit's own numbers say the rows may not arrive.
  // Cloudflare Workers count too (onWorkers): before, a Worker not handed ctx.waitUntil got the disk log, which workerd
  // cannot write, so every row was dropped while each call answered ok.
  const noWait = sending && !log && typeof waitUntil !== 'function' && (onServerless(env) || workers);
  // the line only on Vercel and Cloudflare, the hosts with a waitUntil to pass; elsewhere (Cloud Run, Azure Functions,
  // Lambda, Netlify) there is none, so the line could not be acted on. The rows go the same way on every such host.
  // AWS Lambda gets its own line instead (NO_FLUSH_LAMBDA), and only once a send has outlived its handler: there the
  // fix is await aim.flush() before the handler returns.
  const vercelHost = typeof env.VERCEL === 'string' && env.VERCEL !== '';
  const lambdaHost = typeof env.AWS_LAMBDA_FUNCTION_NAME === 'string' && env.AWS_LAMBDA_FUNCTION_NAME !== '';
  if (noWait && !noWaitSaid && (vercelHost || workers)) {
    noWaitSaid = true;
    try { (typeof more.warn === 'function' ? more.warn : console.warn)(vercelHost ? NO_WAIT_UNTIL : NO_WAIT_UNTIL_WORKERS); } catch { /* a broken console must not reach the host */ }
  }
  if (noWait) stats.sending = false;
  const serverless = sending && !log && (typeof waitUntil === 'function' || noWait);
  const folder = inTestRun(env) ? testRunDir(logDir(config, env)) : logDir(config, env);   // SENIOR-581 L3
  const store = log || (serverless ? waitLog({ config, env: given, waitUntil: noWait ? standInWait : waitUntil, ...more, lambda: noWait && lambdaHost })
    : createLog({ dir: folder }));
  const recent = new Set();                                        // payment rows written by this process
  // A disk log folder belongs to the first company and platform that write to it in this process (folderOwners): its
  // one sender sends every row in it with that one's key. A kit of another company or platform writes nothing there.
  const folderKey = store && typeof store.dir === 'string' ? store.dir : null;
  const owner = JSON.stringify([config.company ?? null, config.platform ?? null]);
  if (on && folderKey !== null && !folderOwners.has(folderKey)) folderOwners.set(folderKey, owner);
  const folderTaken = on && folderKey !== null && folderOwners.get(folderKey) !== owner;
  if (folderTaken && !folderTakenSaid.has(`${folderKey}\n${owner}`)) {
    folderTakenSaid.add(`${folderKey}\n${owner}`);
    try { (typeof more.warn === 'function' ? more.warn : console.warn)(folderTakenWords(folderKey)); } catch { /* a broken console must not reach the host */ }
  }
  // Timers only where a process stays running: not on a serverless host (there, waitUntil or a scheduled job sends), and
  // not in a test run of the host app (inTestRun).
  // A key that is set but is not a platform key (a typo, quotes) starts no sender and is named once, in plain words: the
  // customer must not learn of it only when the checklist turns red. A key that is not set at all is said once too, when the
  // app's own secrets are there and it is no dev server: it was set up, so its rows would wait here unsent with no word. The key
  // is read without the spaces or line ends around it (platformKey). With waitUntil, the send itself names a bad key
  // (WAIT_WORDS.not_set), with the same trimmed read in push.mjs.
  if (sending && !serverless && !folderTaken && !onServerless(env) && !inTestRun(env)) {
    const key = platformKey(env);
    if (PLATFORM_KEY.test(key)) startSender({ config, env: given, store, ...more, modeNow });
    else if ((key || (usable(env.AIM_SALT) && !devServer(env))) && typeof store.dir === 'string' && !keyNamed.has(store.dir)) {
      keyNamed.add(store.dir);
      try { (typeof more.warn === 'function' ? more.warn : console.warn)(key ? KIT_WORDS.not_set : KIT_WORDS.no_key); } catch { /* a broken console must not reach the host */ }
    }
  }
  // SENIOR-574 LOW: NODE_ENV=test with no test runner and a platform key is most likely a live server started by mistake.
  // Its rows are not sent, so one line says so, once per log folder. Under a test runner the kit says nothing, so the
  // host's test output stays clean.
  if (on && autoSend !== false && autoSendOn(env) && env.NODE_ENV === 'test' && !inTestRun({ ...env, NODE_ENV: '' })
    && PLATFORM_KEY.test(platformKey(env)) && !testRunNamed.has(folder)) {
    testRunNamed.add(folder);
    try { (typeof more.warn === 'function' ? more.warn : console.warn)(TEST_RUN_WORDS); } catch { /* a broken console must not reach the host */ }
  }

  let heldWhy = null;
  const kept = (ok) => (ok || !heldWhy ? { ok } : { ok: false, error: 'held', held: heldWhy });
  function write(type, fields, data, eventId, at) {
    if (folderTaken) { heldWhy = null; return false; }            // the folder is another company's: see folderOwners
    // Serverless: the first row of each running copy brings one install row with it, so the install is recorded with
    // no call for it (the hourly job's run() does the same on a server). The row says `serverless`: the platform keeps
    // the first one (later ones are "already") and never takes a new running copy for a reinstall.
    if (serverless && type !== 'kit.installed' && store.markOnce('installed')) installRow(KIT.version);
    const row = { v: 1, event_id: eventId || `e_${randomBytes(12).toString('hex')}`, ts: at ?? now(), type, mode: modeNow(),
      account_ref: null, credential_ref: null, code_id: null, ...fields, data };
    const c = clean(row);
    heldWhy = c.held;
    if (c.held) { stats.held += 1; return false; }
    return store.append(c.changed ? { e: c.row, cleaned: true } : { e: c.row });
  }
  const installRow = (version) => write('kit.installed', {}, { version, kit: KIT.name, paths, ...(serverless ? { serverless: true } : {}) });
  /** Sends a trail answer in the background (the host's waitUntil keeps a serverless copy alive for it). */
  const tell = (ticket, door) => {
    const told = sendTrail({ config, key: platformKey(env), ticket, door, kit: KIT.version, fetch: more.fetch });
    if (typeof waitUntil === 'function') { try { waitUntil(told); } catch { /* sent anyway */ } }
    return told;
  };
  const call = (allowed, fallback, fn) => (input) => {
    if (!on) return fallback;
    return guard(() => {
      const a = take(input === undefined ? {} : input, allowed);
      if (!a) { stats.refused += 1; return no('not_accepted'); }
      return fn(a);
    }, fallback, stats);
  };
  const acct = (id) => (usable(env.AIM_SALT) && isId(id) ? accountRef(env.AIM_SALT, id) : null);
  const cred = (id) => (usable(env.AIM_KEYS_SECRET) && isKeyId(id) ? credentialRef(env.AIM_KEYS_SECRET, id) : null);
  const lacks = (...names) => {
    const gone = names.filter((n) => !usable(env[n]));
    if (!gone.length) return null;
    // (since 0.1.37) the check-in carries the log's counters, so the platform hears which secret is missing, not only this console
    if (store.stats) store.stats.missing = [...new Set([...(store.stats.missing || []), ...gone])];
    const warning = missingSecretWords(gone);
    if (!secretsNamed.has(gone.join())) {
      if (secretsNamed.size >= 20) secretsNamed.clear();
      secretsNamed.add(gone.join());
      try { (typeof more.warn === 'function' ? more.warn : console.warn)(warning); } catch {}
    }
    return { ok: false, error: 'missing_secret', missing: gone, warning };
  };
  const badPaymentId = () => {
    if (!warnedPaymentId) {
      warnedPaymentId = true;
      try { (typeof more.warn === 'function' ? more.warn : console.warn)(BAD_PAYMENT_ID); } catch { /* a broken console must not reach the host */ }
    }
    return { ok: false, error: 'bad_input', warning: BAD_PAYMENT_ID };
  };
  const remember = (id, ok) => { if (ok) { if (recent.size >= 5000) recent.clear(); recent.add(id); } return ok; };
  const seenIds = new Set();                                       // accounts seen() wrote a row for in this process
  const visitTimes = [];                                           // the visit rows of the last minute (VISITS_PER_MINUTE)

  /** The sign-up row, for signup() and seen(). The path and the account are already checked. */
  function record(a, account_ref, eventId) {
    if (a.code !== undefined && typeof a.code !== 'string') return no('bad_input');
    if (a.createdAt !== undefined && !count(a.createdAt)) return no('bad_input');
    // a word that is not allowed is dropped: never stored, never guessed into another word. The sign-up goes on.
    const bad = a.chosenBy !== undefined && a.chosenBy !== null && !CHOSEN_OK.includes(a.chosenBy);
    const chosen = bad ? null : a.chosenBy;
    const checked = checkCode(env.AIM_CODES_SECRET, a.code, now());
    const presented = checked.status !== 'absent';
    const data = { path: a.path, code_presented: presented, channel: presented ? 'ai' : 'none', code_status: checked.status,
      origin: ORIGINS.includes(a.origin) ? a.origin : 'unknown', answer_state: chosen ? 'answered' : 'none' };
    if (chosen) data.chosen_by = chosen;
    if (checked.door) data.door = checked.door;
    if (typeof a.from === 'string' && AI_NAMES.has(a.from)) data.ai_from = a.from; // fromOf(cookies); anything else is left out
    if (a.createdAt !== undefined) data.account_created_at = a.createdAt;
    const said = nameOf(a.agent);                                    // the AI product the agent says it is (aim_agent)
    if (said) data.declared_agent = said;
    const logged = write('signup.created', { account_ref, code_id: checked.code_id }, data, eventId);
    if (!bad) return { ok: logged, code_id: checked.code_id };
    const warning = droppedWords(a.chosenBy);
    const word = cut(a.chosenBy, 40);
    if (!warnedWords.has(word)) { if (warnedWords.size >= 100) warnedWords.clear(); warnedWords.add(word); console.warn(warning); }
    return { ok: logged, code_id: checked.code_id, dropped: { field: 'chosenBy', allowed: [...CHOSEN_VALUES] }, warning };
  }

  const api = {
    stats, log: store,

    /** "Send a test": the platform's direct check, GET /aim-test?n=<ticket> (the host adds that route and passes its
     *  address or headers here). It writes no row and tells the platform this app is running. It never turns a page's
     *  check green by itself: only a page visit does. */
    answerTest: call(['headers', 'url', 'n'], { ok: false, trail: false }, (a) => {
      const ticket = testTicket(a);
      if (!ticket) return { ...no('bad_input'), trail: false };
      return { ok: true, trail: true, logged: false, told: tell(ticket, null) };
    }),

    /** A doc or page was read through a door. Hands back a one-time code and the lines to show with it. */
    servePage: call(['door', 'page', 'headers', 'client'], { ok: false, code: null, text: '' }, (a) => {
      const lack = DOORS[a.door] ? lacks('AIM_CODES_SECRET') : null;
      if (lack) return { ...lack, code: null, text: '' };
      const made = DOORS[a.door] ? makeCode(env.AIM_CODES_SECRET, a.door, now()) : null;
      if (!made) return { ...no('bad_input'), code: null, text: '' };
      // "Send a test": a visit of the platform's test trail writes no row; this app tells the platform at once.
      const ticket = trailFrom(a.headers);
      if (ticket) return { ok: true, trail: true, logged: false, code: made.code, text: pageText(made.code), told: tell(ticket, a.door) };
      const data = { surface: a.door };
      if (typeof a.page === 'string') data.page = a.page;            // cleaned (and marked) in write()
      const agent = agentOf(a.headers);                              // a known AI agent's name, never the User-Agent
      if (agent) { data.ua_family = agent.family; data.ua_class = agent.cls; }
      // an MCP client's own name: the one it connected with, else the program's name when no known agent is named above
      const client = nameOf(a.client) || (a.door === 'mcp' && !agent ? programOf(a.headers) : null);
      if (client) data.mcp_client = client;
      const network = networkOf(a.headers, env);                     // the AI company whose published network read it, never the address
      if (network) data.network = network;
      const logged = write('doc.read', { code_id: made.code_id }, data);
      return { ok: true, logged, code: made.code, text: pageText(made.code) };
    }),

    /** An account was created. `code` and `chosenBy` are the two optional sign-up fields, as received. */
    signup: call(['accountId', 'path', 'code', 'origin', 'chosenBy', 'createdAt', 'from', 'agent'], no('skipped'), (a) => {
      const lack = lacks('AIM_SALT');
      if (lack) return lack;
      const account_ref = acct(a.accountId);
      if (!account_ref || !PATHS.includes(a.path)) return no('bad_input');
      if (!paths.includes(a.path)) return no('path_off');
      return record(a, account_ref);
    }),

    /** One line for a website: call it on any request that has the signed-in user. It writes one sign-up row for an
     *  account made in the last 24 hours, and nothing for an older one. `createdAt` is when the account was made
     *  (a Date, an ISO date text, or a number of milliseconds or seconds); `isNew: true` can be given instead.
     *  `code` is what codeFrom(cookies) found. The row's id is made from the account, so the same account sent
     *  again after a restart, or from a second server, is stored once on the platform. */
    seen: call(['accountId', 'createdAt', 'isNew', 'code', 'chosenBy', 'path', 'from', 'agent'], no('skipped'), (a) => {
      if (a.path !== undefined && a.path !== 'web') return no('web_only');
      if (a.isNew !== undefined && typeof a.isNew !== 'boolean') return no('bad_input');
      let made;
      if (a.createdAt !== undefined && a.createdAt !== null) {
        made = toMs(a.createdAt);
        if (made === null || made > now() + SKEW_MS) return no('bad_input');
        if (now() - made > NEW_FOR_MS) return no('not_new');            // checked first: cheap on every request
      } else if (a.isNew !== true) return no(a.isNew === false ? 'not_new' : 'bad_input');
      if (!isId(a.accountId)) return no('bad_input');
      const id = String(a.accountId);
      if (seenIds.has(id)) return { ok: true, repeat: true };
      const lack = lacks('AIM_SALT');
      if (lack) return lack;
      const account_ref = acct(id);
      if (!account_ref) return no('bad_input');
      if (!paths.includes('web')) return no('path_off');
      const code = a.code === null ? undefined : a.code;
      const r = record({ path: 'web', code, chosenBy: a.chosenBy, origin: 'new', createdAt: made, from: a.from, agent: a.agent }, account_ref,
        `e_${short(`signup:${account_ref}`)}`);
      if (r.ok) { if (seenIds.size >= 5000) seenIds.clear(); seenIds.add(id); }
      return r;
    }),

    /** The sign-up code a visitor brought, from the aim_code cookie, or null. */
    codeFrom,
    /** The AI product the visitor came from, from the aim_from cookie, or null: pass it to seen() or signup() as `from`. */
    fromOf,

    /** A page request: call it for every page your site serves, with the request's headers and address. When the
     *  request came from an AI product (its Referer, or its address's utm_source), one row is written with the
     *  product's name and the day only: no address, no page, no IP, nothing about the person. A request for a file
     *  of the page (Sec-Fetch-Dest other than document) and an AI agent's own read write nothing. */
    visit: call(['headers', 'url'], no('skipped'), (a) => {
      if (!paths.includes('web')) return no('path_off');
      if (a.headers && !['', 'document'].includes(header(a.headers, 'sec-fetch-dest'))) return { ok: true, from: null, logged: false };
      if (agentOf(a.headers)) return { ok: true, from: null, logged: false };
      const from = aiFrom(a);
      if (!from) return { ok: true, from: null, logged: false };
      const t = now();
      while (visitTimes.length && t - visitTimes[0] > 60000) visitTimes.shift();
      if (visitTimes.length >= VISITS_PER_MINUTE) return { ...no('too_many'), from };
      visitTimes.push(t);
      return { ok: write('ai.visit', {}, { from }, undefined, t - (t % 86400000)), from }; // the UTC day, not the time
    }),

    /** A live API key was issued. `keyId` is the host's id of the key, never the key itself.
     *  `signupCodeId` is the code id signup() returned for this account, if the host kept one with the account. */
    liveKey: call(['accountId', 'keyId', 'path', 'origin', 'signupCodeId'], no('skipped'), (a) => {
      const lack = lacks('AIM_SALT', 'AIM_KEYS_SECRET');
      if (lack) return lack;
      const account_ref = acct(a.accountId), credential_ref = cred(a.keyId);
      if (!account_ref || !credential_ref || (a.path !== undefined && !PATHS.includes(a.path))) return no('bad_input');
      const kept = a.signupCodeId === undefined || a.signupCodeId === null ? null : a.signupCodeId;
      if (kept !== null && !/^c_[0-9a-f]{16}$/.test(String(kept))) return no('bad_input');
      // ai_tag states one fact: the host's account record carries a code id from its sign-up
      const data = { path: a.path || null, ai_tag: kept !== null, origin: ORIGINS.includes(a.origin) ? a.origin : 'unknown' };
      return { ok: write('key.issued', { account_ref, credential_ref, code_id: kept }, data) };
    }),

    /** Usage of one key on one UTC day, as running totals for that day (send it again as the day goes on). */
    usage: call(['accountId', 'keyId', 'day', 'calls', 'units'], no('skipped'), (a) => {
      const lack = lacks('AIM_SALT', 'AIM_KEYS_SECRET');
      if (lack) return lack;
      const account_ref = acct(a.accountId), credential_ref = cred(a.keyId);
      if (!account_ref || !credential_ref || !DAY.test(String(a.day)) || !count(a.calls)) return no('bad_input');
      if (a.units !== undefined && !count(a.units)) return no('bad_input');
      // units only when the app gave them: a missing count is not a recorded zero (measure 34 waits for a real one)
      const data = { day: a.day, calls: a.calls };
      if (a.units !== undefined) data.units = a.units;
      return { ok: write('usage.daily', { account_ref, credential_ref }, data) };
    }),

    /** One MCP tool's calls on one UTC day, as running totals for that day over every server (send it again as the day goes
     *  on, as with usage). `tool` is the name the MCP server lists it under; `failed` is how many of `calls` failed. No
     *  account, argument or answer is in the row, and no secret is needed. */
    toolUsage: call(['tool', 'day', 'calls', 'failed'], no('skipped'), (a) => {
      if (typeof a.tool !== 'string' || !TOOL.test(a.tool) || !DAY.test(String(a.day)) || !count(a.calls)) return no('bad_input');
      if (!count(a.failed) || a.failed > a.calls) return no('bad_input');
      return { ok: write('tool.daily', {}, { tool: a.tool, day: a.day, calls: a.calls, failed: a.failed }) };
    }),

    /** A payment was paid, as the payment provider reported it. `amount` is in whole cents. */
    paid: call(['accountId', 'paymentId', 'amount', 'currency', 'livemode', 'objectType', 'labelWritten', 'paidAt'], no('skipped'), (a) => {
      const lack = lacks('AIM_SALT');
      if (lack) return lack;
      const account_ref = acct(a.accountId);
      if (!ID_SHAPE.test(String(a.paymentId))) return badPaymentId();
      if (!account_ref || !count(a.amount)) return no('bad_input');
      if (!/^[a-z]{3}$/.test(String(a.currency)) || typeof a.livemode !== 'boolean') return no('bad_input');
      if (a.paidAt !== undefined && !count(a.paidAt)) return no('bad_input');
      if (a.objectType !== undefined && !WORD.test(String(a.objectType))) return no('bad_input');
      if (recent.has(`paid:${a.paymentId}`)) return { ok: true, repeat: true };
      // In test mode (the config's "mode": live for a new install since tool 0.1.32, test for older ones until go-live) every payment is written as
      // test money, so nothing from a test install is counted as real money. What the provider said is kept beside it.
      // The row's mode and its livemode come from one read of the mode, so they always agree.
      const mode = modeNow();
      const data = { object_id: a.paymentId, object_type: a.objectType || 'payment', amount: a.amount, currency: a.currency,
        livemode: mode === 'live' ? a.livemode : false, metadata_written: a.labelWritten === true, paid_at: a.paidAt ?? now() };
      if (mode !== 'live') data.provider_livemode = a.livemode;
      return kept(remember(`paid:${a.paymentId}`, write('payment.paid', { account_ref, mode }, data, `e_${short(`paid:${a.paymentId}`)}`)));
    }),

    /** A payment was refunded. `paymentId` is the id that was given to paid(). `refundId` is needed: the payment
     *  provider's own id of this refund (Stripe: refund.id). Without it a refund reported twice, once with it and
     *  once without, is two rows, and two refunds of the same amount are one row. A call without it is still
     *  written as before, and the host is told once (console.warn and `warning`). */
    refunded: call(['accountId', 'paymentId', 'refundId', 'amount'], no('skipped'), (a) => {
      const lack = lacks('AIM_SALT');
      if (lack) return lack;
      const account_ref = acct(a.accountId);
      if (!ID_SHAPE.test(String(a.paymentId)) || (a.refundId !== undefined && !ID_SHAPE.test(String(a.refundId)))) return badPaymentId();
      if (!account_ref || !count(a.amount)) return no('bad_input');
      const id = `refund:${a.paymentId}:${a.refundId || a.amount}`;
      const told = a.refundId ? null : NO_REFUND_ID;
      if (told && !warnedRefund) { warnedRefund = true; console.warn(told); }
      const said = (r) => (told ? { ...r, warning: told } : r);
      if (recent.has(id)) return said({ ok: true, repeat: true });
      const data = { object_id: a.paymentId, amount: a.amount };
      if (a.refundId) data.refund_id = a.refundId;
      return said(kept(remember(id, write('payment.refunded', { account_ref }, data, `e_${short(id)}`))));
    }),

    /** A paid subscription ended, as the payment provider reported it (Stripe: customer.subscription.deleted).
     *  `monthlyAmount` is what it brought in a month, in whole cents (a yearly price divided by 12). One row per
     *  subscription: the row's id is made from `subscriptionId`. Test mode and livemode are as in paid(). */
    subscriptionEnded: call(['accountId', 'subscriptionId', 'monthlyAmount', 'currency', 'livemode'], no('skipped'), (a) => {
      const lack = lacks('AIM_SALT');
      if (lack) return lack;
      const account_ref = acct(a.accountId);
      if (!account_ref || !ID_SHAPE.test(String(a.subscriptionId)) || !count(a.monthlyAmount)) return no('bad_input');
      if (!/^[a-z]{3}$/.test(String(a.currency)) || typeof a.livemode !== 'boolean') return no('bad_input');
      const id = `subscription:${a.subscriptionId}`;
      if (recent.has(id)) return { ok: true, repeat: true };
      const mode = modeNow();
      const data = { subscription_id: a.subscriptionId, monthly_amount: a.monthlyAmount, currency: a.currency,
        livemode: mode === 'live' ? a.livemode : false };
      if (mode !== 'live') data.provider_livemode = a.livemode;
      return kept(remember(id, write('subscription.ended', { account_ref, mode }, data, `e_${short(id)}`)));
    }),

    /** An account reached a step that matters in the host's product, such as its first project. `name` is the host's own
     *  word for it: lower-case letters, digits and _, at most 40, and the same word every time. One row per account and
     *  name, so it is safe to call on every time. A test-mode row never takes the place of the live one. */
    milestone: call(['accountId', 'name'], no('skipped'), (a) => {
      const lack = lacks('AIM_SALT');
      if (lack) return lack;
      const account_ref = acct(a.accountId);
      if (!account_ref || typeof a.name !== 'string' || !MILESTONE.test(a.name)) return no('bad_input');
      const mode = modeNow();
      const id = `milestone:${mode}:${account_ref}:${a.name}`;
      if (recent.has(id)) return { ok: true, repeat: true };
      return kept(remember(id, write('milestone.reached', { account_ref, mode }, { name: a.name }, `e_${short(id)}`)));
    }),

    /** Written once per log folder, at install. Serverless: once per running copy, and the kit already does it itself. */
    installed: call(['version'], no('skipped'), (a) => {
      if (!store.markOnce('installed')) return { ok: true, repeat: true };
      return { ok: installRow(typeof a.version === 'string' ? cut(a.version, 20) : KIT.version) };
    }),

    /** Waits until queued rows are on disk, or, on a serverless host, until the background send of this copy has ended.
     *  On a host with no waitUntil (AWS Lambda, a Worker not handed ctx), await it before the handler returns: the host
     *  freezes or stops the function then, and a send still running is lost. A send left from an earlier request that
     *  can no longer end is not waited for: its rows go again, in a send this call waits for. */
    flush: () => store.flush().catch(() => {}),
  };
  // A kit whose log folder is another company's (folderOwners): the calls that write a row answer folder_taken. A page
  // is still served with its code (its read is not written), and a test visit is still answered with this kit's key.
  if (folderTaken) {
    for (const name of ['signup', 'seen', 'visit', 'liveKey', 'usage', 'toolUsage', 'paid', 'refunded', 'subscriptionEnded', 'milestone', 'installed']) api[name] = () => no('folder_taken');
  }
  return api;
}

/** How long the send on SIGTERM or SIGINT may take before the process is let go to end as it would have. */
export const SHUTDOWN_BUDGET_MS = 5000;
const SHUTDOWN_SIGNALS = Object.freeze(['SIGTERM', 'SIGINT']);
/** The process to its two listeners: one pair per process, however many folders or kits start a sender. */
const hooked = new Map();
function unhookAll() {
  for (const [proc, mine] of [...hooked]) {
    for (const sig of SHUTDOWN_SIGNALS) { try { proc.removeListener(sig, mine[sig]); } catch { /* gone already */ } }
    hooked.delete(proc);
  }
}
/** When the process is told to stop (SIGTERM or SIGINT), starts one send of the waiting rows of every folder (the same
 *  send as the timer's, which takes the folder's lock), for at most `budgetMs`. A listener on these signals removes
 *  Node's default end, so the host app must end as it would have without the kit:
 *  - the kit's listener is the only one for that signal: when the sends end or the budget runs out, both of the kit's
 *    listeners are removed and the same signal is sent to the process again, which then ends by its default;
 *  - the host app has a listener of its own: the send only starts, in the background. Nothing waits and nothing is
 *    ended here; the app's own handler decides when the process ends.
 *  The kit's listener goes first in the list (prependOnceListener), so a host's own once-listener is still counted.
 *  Called only where startSender starts a timer (not serverless, not AIM_AUTO_SEND=0, not a test run). Never throws. */
function hookShutdown(proc, timers, budgetMs) {
  try {
    if (!proc || typeof proc.prependOnceListener !== 'function' || hooked.has(proc)) return;
    const mine = {};
    hooked.set(proc, mine);
    for (const sig of SHUTDOWN_SIGNALS) {
      mine[sig] = () => {
        let alone = false, ended = false, budget = null;
        const end = () => {                                       // only where the kit's listener was the only one
          if (ended || !alone) return;
          ended = true;
          try { if (budget) timers.clearTimeout(budget); } catch { /* gone already */ }
          try { proc.kill(proc.pid, sig); } catch { /* the process ends when the host ends it */ }
        };
        try {
          alone = proc.listenerCount(sig) === 0;                  // this one was a once-listener: it is already out of the list
          unhookAll();
          const sends = [...senders.values()].map((s) => s.shutdown().catch(() => {}));
          if (!alone) return;
          budget = timers.setTimeout(end, budgetMs);
          if (budget && typeof budget.unref === 'function') budget.unref();
          Promise.all(sends).then(end, end);
        } catch { end(); }
      };
      proc.prependOnceListener(sig, mine[sig]);
    }
  } catch { /* the host's own shutdown is its own */ }
}
