import { AsyncLocalStorage } from 'async_hooks';
import { noteChangeAccepted } from './acceptedChange';
import axios from 'axios';
import { parseBusinessUseCaseUsage } from './metaBusinessUsage';

export const META_TOOLKIT_BUC_THRESHOLD_PCT = 90;
/** Under 30 seconds, so a client that gives up at 30 still gets the answer instead of calling again (ENG-3680). */
export const META_TOOLKIT_MAX_BACKOFF_MS = 20_000;
/** Meta's subcode for a second edit of one campaign, ad set or ad within 30 seconds. */
const EDITS_TOO_CLOSE_SUBCODE = 4841018;
const context = new AsyncLocalStorage<{
  write: boolean; checkOnly?: boolean; editResent?: boolean; writeSent?: boolean; writeAccepted?: boolean; retried: boolean; waiting?: Promise<void>; limited?: ReturnType<typeof limitedResult>; limitError?: () => Error;
  sleep: (ms: number) => Promise<void>;
}>();
/** Meta's HTTP status for a limited call. A symbol, so it stays out of the JSON answer the agent gets (ENG-3638). */
export const META_LIMITED_STATUS = Symbol('metaLimitedStatus');
function limitedResult(minutes: number, status?: number): { success: false; rate_limited: true; retryable?: true; retry_after_seconds: number; estimated_time_to_regain_access: number; retryAfterSeconds: number; message: string; [META_LIMITED_STATUS]?: number } {
  return { ...(status && status >= 400 ? { [META_LIMITED_STATUS]: status } : {}), success: false, rate_limited: true, estimated_time_to_regain_access: minutes,
    retryAfterSeconds: Math.ceil(minutes * 60), retry_after_seconds: Math.ceil(minutes * 60),
    message: `Meta rate limited this call. Estimated time to regain access: ${minutes} minute(s). Retry later.` };
}
function refusedForLimit(data: { error?: { code?: unknown } } | undefined, status?: number) {
  const code = Number(data?.error?.code);
  return [4, 17, 32, 613].includes(code) || (code >= 80000 && code <= 80014) || status === 429;
}
/**
 * ENG-3747: the limit as a refusal by Meta. Without a `response`, Meta's SDK replaces the message with its own
 * "Something happened in setting up the request". Status 429, so no caller takes it for a change that may have been made.
 */
function limitError(message: string, code: unknown) {
  return Object.assign(new Error(message), { response: { status: 429, headers: {}, data: { error: { message, code: Number(code) || 17 } } } });
}
function signal(headers: any, data: any, status?: number) {
  const usage = parseBusinessUseCaseUsage({ headers: { get: (name) => headers?.get?.(name) ?? headers?.[name] ?? null } });
  if (!(usage && Math.max(usage.callCountPct, usage.totalCpuTimePct, usage.totalTimePct) >= META_TOOLKIT_BUC_THRESHOLD_PCT)
      && !refusedForLimit(data, status)) return;
  const estimate = usage?.estimatedMinutesToRegainAccess;
  return limitedResult(typeof estimate === 'number' && Number.isFinite(estimate) && estimate >= 0 ? estimate : 1, status);
}
async function retryAllowed(headers: any, data: any, status?: number, mutating = false, edit = false): Promise<boolean> {
  const state = context.getStore();
  if (!state) return false;
  // ENG-3745: once a change was sent, high usage alone is no refusal. Meta's answer, with the new ID or the real error, is kept.
  if ((state.writeSent || mutating) && !refusedForLimit(data, status)) {
    if (mutating && status !== undefined && status < 400) { state.writeAccepted = true; if (!state.checkOnly) noteChangeAccepted(); }
    return false;
  }
  const limited = signal(headers, data, status);
  if (!limited) return false;
  // ENG-3964: Zoma's own check before the preview counts as an edit, so a quick confirm can meet this limit. Meta refused the
  // edit, so it is sent once more. A create never is, and no other limit on a change: a wrong guess there would make a second campaign.
  if (edit && !state.checkOnly && !state.editResent && Number(data?.error?.code) === 613 && Number(data?.error?.error_subcode) === EDITS_TOO_CLOSE_SUBCODE) {
    state.editResent = true;
    await state.sleep(META_TOOLKIT_MAX_BACKOFF_MS);
    return true;
  }
  const write = state.write || mutating;
  // Warn only when a mutating request actually reached Meta; a throttled preview read changed nothing (ENG-3449: retryable).
  // Meta documents that limited requests fail, but a wrong "nothing was changed" would end in a second campaign.
  state.limited = state.writeSent || mutating
    ? { ...limited, message: `${limited.message} This write ${state.editResent ? '' : 'was not retried and '}may have executed; verify its state before trying again.` }
    : { ...limited, retryable: true };
  state.limitError = () => limitError(limited.message, data?.error?.code);
  if (write || (state.retried && !state.waiting)) throw state.limitError();
  state.retried = true;
  // ENG-3683: reads that are limited at the same time share this one wait, then each is tried once more.
  state.waiting ??= state.sleep(Math.min(META_TOOLKIT_MAX_BACKOFF_MS, limited.retryAfterSeconds * 1000))
    .finally(() => { state.limited = undefined; state.waiting = undefined; });
  await state.waiting;
  return true;
}
function graph(url?: string) { try { return new URL(url ?? '').hostname === 'graph.facebook.com'; } catch { return false; } }
/** Meta starts an insights report with a POST that changes nothing in the account, so it counts as a read (ENG-3680). */
function startsReport(method = 'get', url = '') {
  return method.toUpperCase() === 'POST' && /^\/v[\d.]+\/(act_)?\d+\/insights\/?$/.test(new URL(url).pathname);
}
function mutates(method = 'get', url = '') { return method.toUpperCase() !== 'GET' && !startsReport(method, url); }
/** A POST to `/<version>/<id>` edits that object; a create goes to a list under an account or object, such as `act_1/campaigns`. */
function editsOneObject(method = 'get', url = '') { return method.toUpperCase() === 'POST' && /^\/v[\d.]+\/\d+\/?$/.test(new URL(url).pathname); }
/** Whether to send an axios request again. A report that Meta accepted is not started twice because usage is high. */
async function axiosRetry(config: { method?: string; url?: string }, response?: { headers?: unknown; data?: { error?: { code?: unknown } }; status?: number }) {
  if (!graph(config.url) || (startsReport(config.method, config.url) && !refusedForLimit(response?.data, response?.status))) return false;
  return retryAllowed(response?.headers, response?.data, response?.status, mutates(config.method, config.url), editsOneObject(config.method, config.url));
}
/** Attach toolkit backoff to an axios instance; requests outside toolkit context are untouched. */
export function attachMetaToolkitBackoff<T extends typeof axios | ReturnType<typeof axios.create>>(client: T): T {
  client.interceptors.request.use(async config => {
    const state = context.getStore();
    if (state?.waiting && graph(config.url)) await state.waiting;
    if (state?.limited && graph(config.url)) throw state.limitError!();
    if (state && graph(config.url) && mutates(config.method, config.url)) state.writeSent = true;
    return config;
  });
  client.interceptors.response.use(async response => {
    if (await axiosRetry(response.config, response)) return client.request(response.config);
    return response;
  }, async error => {
    if (error?.config && await axiosRetry(error.config, error.response)) return client.request(error.config);
    throw error;
  });
  return client;
}
// Installed once on the default client. Suites that mock axios with a factory expose no
// interceptor managers; there is nothing to install on, and throwing here fails every
// importer at load (ENG-3018). Explicit attachMetaToolkitBackoff(client) calls stay strict.
if (typeof axios?.interceptors?.request?.use === 'function' && typeof axios.interceptors.response?.use === 'function') {
  attachMetaToolkitBackoff(axios);
}

/**
 * Toolkit fetch path bypasses the legacy helper's independent retry budget.
 * `timeoutMs` applies to each try. `onlyRefusals` keeps a good answer that comes with high usage in its header.
 */
export async function toolkitMetaFetch(url: string, options: { timeoutMs?: number; onlyRefusals?: boolean } = {}): Promise<Response> {
  const state = context.getStore();
  if (state?.waiting && graph(url)) await state.waiting;
  if (state?.limited && graph(url)) throw state.limitError!();
  const response = await (options.timeoutMs ? fetch(url, { signal: AbortSignal.timeout(options.timeoutMs) }) : fetch(url));
  if (!context.getStore() || !graph(url)) return response;
  let data: any;
  try { data = await response.clone().json(); } catch { /* Header/status still usable. */ }
  if (options.onlyRefusals && !refusedForLimit(data, response.status)) return response;
  if (await retryAllowed(response.headers, data, response.status)) return toolkitMetaFetch(url, options);
  return response;
}
export function inMetaToolkitBackoffContext() { return !!context.getStore(); }
/** ENG-3673: the rate limit that will be this call's answer, whatever the handler made of the error. */
export function metaToolkitLimit() { return context.getStore()?.limited; }
/** ENG-3674: whether this call sent Meta a request that changes something. */
export function metaToolkitWriteSent() { return !!context.getStore()?.writeSent; }
/** `checkOnly` (ENG-3964): what `run` sends to Meta changes nothing, so it is never a change that was made, and never worth a wait. */
export async function withMetaToolkitBackoff<T>(write: boolean, sleep: ((ms: number) => Promise<void>) | undefined, run: () => Promise<T>, { checkOnly = false } = {}) {
  const state = { write, checkOnly, retried: false, writeAccepted: false, sleep: sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))), limited: undefined as ReturnType<typeof limitedResult> | undefined };
  return context.run(state, async () => {
    // ENG-3745: when Meta accepted a change and limited what came after it, the tool's own answer names the change and its ID.
    try { const result = await run(); return state.writeAccepted ? result : state.limited ?? result; }
    catch (error) { if (state.limited) return state.limited; throw error; }
  });
}
