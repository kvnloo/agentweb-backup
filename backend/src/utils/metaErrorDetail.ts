import { classifyMetaReadFailure, META_READ_REFUSAL, type MetaReadFailure } from './metaReadErrorClass';

/**
 * Meta's error detail, in one line, for any shape a failed Graph/SDK call arrives in.
 *
 * Meta's top-level `message` is often just "Invalid parameter"; the field that is wrong is only
 * named in error_user_title / error_user_msg / error_subcode. Results that carried only
 * `error.message` gave the caller nothing to act on, so every Meta failure that reaches a tool
 * result goes through here.
 *
 * Shapes handled: handleError's `structuredError`, the SDK's FacebookRequestError (`response` is
 * the Graph error body), an axios error (`response.data.error`), our re-thrown `metaError`, and a
 * bare Graph error body.
 */
export interface MetaErrorFields {
  message?: string;
  code?: number | string;
  error_subcode?: number | string;
  error_user_title?: string;
  error_user_msg?: string;
  fbtrace_id?: string;
}

const isObject = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object';

function pick(source: any): MetaErrorFields | null {
  if (!isObject(source)) return null;
  const fields: MetaErrorFields = {};
  for (const key of ['message', 'code', 'error_subcode', 'error_user_title', 'error_user_msg', 'fbtrace_id'] as const) {
    const value = source[key];
    if (value !== undefined && value !== null && value !== '') (fields as any)[key] = value;
  }
  return Object.keys(fields).length ? fields : null;
}

/** Meta's error fields from a thrown error or error body; null when none are present. */
export function metaErrorFields(error: unknown): MetaErrorFields | null {
  if (!isObject(error)) return null;
  const candidates = [
    error.structuredError,
    error.metaError,
    error.response?.data?.error,
    // FacebookRequestError: `response` is the Graph error body itself.
    isObject(error.response) && ('error_subcode' in error.response || 'fbtrace_id' in error.response || 'error_user_msg' in error.response || 'code' in error.response)
      ? error.response
      : undefined,
    error.error,
    'error_subcode' in error || 'fbtrace_id' in error || 'error_user_msg' in error ? error : undefined,
  ];
  let merged: MetaErrorFields | null = null;
  for (const candidate of candidates) {
    const fields = pick(candidate);
    if (fields) merged = { ...fields, ...(merged ?? {}) };
  }
  if (!merged) return null;
  // Keep a structured detail only when it carries more than a bare message.
  return Object.keys(merged).some((k) => k !== 'message') ? merged : null;
}

/**
 * "Invalid parameter — <title>: <user message> (code 100, subcode 1885183, fbtrace_id X)".
 * Falls back to the error's own message when no Meta fields are present.
 */
export function describeMetaError(error: unknown, fallback = 'Meta request failed.'): string {
  const fields = metaErrorFields(error);
  const own = isObject(error) && typeof error.message === 'string' ? error.message : typeof error === 'string' ? error : '';
  if (!fields) return own || fallback;
  const head = String(fields.message || own || fallback);
  const user = [fields.error_user_title, fields.error_user_msg].filter((s) => s && !head.includes(String(s))).join(': ');
  const ids = [
    fields.code !== undefined ? `code ${fields.code}` : '',
    fields.error_subcode !== undefined ? `subcode ${fields.error_subcode}` : '',
    fields.fbtrace_id ? `fbtrace_id ${fields.fbtrace_id}` : '',
  ].filter(Boolean).join(', ');
  return `${head}${user ? ` — ${user}` : ''}${ids ? ` (${ids})` : ''}`;
}

/** True when a failed Graph call has no definite answer (no response, 5xx, 408, or a 2xx that was cut off): a write may still have applied. */
export function isMetaOutcomeUnknown(error: any): boolean {
  // On an SDK error `response` is only Meta's error body; the HTTP status is on the error itself.
  const status = Number(error?.response?.status ?? error?.status);
  return !error?.response || status >= 500 || status === 408 || (status >= 200 && status < 300);
}

const TIMEOUT_CODES = ['ECONNABORTED', 'ETIMEDOUT', 'ESOCKETTIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'];
const NETWORK_CODES = ['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH', 'ERR_NETWORK', 'UND_ERR_SOCKET'];

/** An AWS error can look like a missing answer, but it says nothing about the ad platform. SDK v3 sets `$metadata`; v2 only these codes. */
const isAwsError = (error: any): boolean => !!error?.$metadata || error?.code === 'TimeoutError' || error?.code === 'NetworkingError';

/** ENG-3641: how a thrown axios or fetch call ended without an answer; undefined when one came, or for any other error. */
export function noAnswerReason(error: any): 'timeout' | 'network_error' | undefined {
  if (error?.noAnswer) return error.noAnswer;
  if (!error || error.success === false || error.response || isAwsError(error)) return undefined;
  const codes = [error.code, error.cause?.code];
  if (error.name === 'TimeoutError' || codes.some((c) => TIMEOUT_CODES.includes(c))) return 'timeout';
  return codes.some((c) => NETWORK_CODES.includes(c)) ? 'network_error' : undefined;
}

/** ENG-3661: `classifyMetaReadFailure` for a thrown axios read, telling no answer and a cut-off answer (a 2xx that failed) from a refusal. */
export function classifyThrownMetaRead(error: any): Omit<MetaReadFailure, 'errorClass'> & { errorClass: MetaReadFailure['errorClass'] | 'network_error'; cutOff?: boolean } {
  const noAnswer = noAnswerReason(error);
  if (noAnswer) return { kind: 'transient', errorClass: noAnswer };
  const status = error?.response?.status;
  return status >= 200 && status < 300 ? { kind: 'transient', errorClass: 'invalid_output', cutOff: true } : classifyMetaReadFailure(error);
}

/** ENG-3663: the body of a Graph read. A 200 that is not JSON, such as an HTML page, is an answer that could not be read (`cutOff` above). */
export function graphReadData(response: any): any {
  if (response?.data && typeof response.data === 'object') return response.data;
  throw Object.assign(new Error("Meta's answer is not JSON"), { response: { status: 200 } });
}

/** A failed Graph call without its request, which holds the access token: Meta's fields, the HTTP status, or how it got no answer. */
export function rethrownMetaError(error: any): Error {
  const meta = error?.response?.data?.error;
  return Object.assign(new Error(String(meta?.error_user_msg || meta?.message || 'Meta request failed.')), {
    metaError: meta ? { code: meta.code, error_subcode: meta.error_subcode, message: meta.message } : null,
    status: error?.response?.status,
    noAnswer: noAnswerReason(error),
  });
}

/** ENG-3645: why a change got no definite answer. Emma's handler keeps a transport failure only in its text, so that is read last. */
export function unansweredChangeReason(failure: any): { errorCode?: string; code?: number } {
  const reason = metaFailureReason(failure);
  if (reason.code === 408) return { errorCode: 'timeout', code: 408 };
  if (reason.errorCode || isAwsError(failure)) return reason;
  const text = `${failure?.error ?? ''} ${failure?.message ?? ''}`;
  if (/time(d )?out|ETIMEDOUT|ECONNABORTED/i.test(text)) return { errorCode: 'timeout' };
  if (/network error|socket hang up|ECONNRESET|EPIPE|EAI_AGAIN/i.test(text)) return { errorCode: 'network_error' };
  // Meta's SDK gives this one text for a timeout and for a lost connection.
  return /no response was received/i.test(text) ? { errorCode: 'no_response' } : {};
}

/**
 * ENG-3653: a failed read result keeps only its error's text. These are Meta's SDK, axios and fetch texts; our database
 * client words its own failures differently, so one of those is never taken for Meta not answering.
 */
export function noAnswerInReadResult(result: any): 'timeout' | 'network_error' | 'no_response' | undefined {
  if (result?.success !== false || result.code !== undefined) return undefined;
  const text = String(result.error ?? '');
  if (/^The request was made but no response was received$/.test(text)) return 'no_response';
  if (/^Meta .+ did not respond within \d+ ?ms|^timeout of \d+ms exceeded$|^The operation was aborted due to timeout$/.test(text)) return 'timeout';
  return /^fetch failed$/.test(text) ? 'network_error' : undefined;
}

export const UNREADABLE_ANSWER_TEXT = "Meta's answer could not be read";

/**
 * ENG-3659: on an answer that was cut off or is not JSON, Meta's SDK throws while it builds its own error, and on a list answer
 * without a list (ENG-3700) while it reads the rows, so the caller got the parser's text. The stack tells it from an error in our code. The parser's text stays behind ours: the change guards
 * (zomaWriteGuard) look for it.
 */
export function markUnreadableMetaAnswer(error: any): void {
  if (!(error instanceof TypeError || error instanceof SyntaxError) || error.message.startsWith(UNREADABLE_ANSWER_TEXT)) return;
  if (/constructErrorResponse|_buildObjectsFromResponse/.test(String(error.stack))) error.message = `${UNREADABLE_ANSWER_TEXT}: ${error.message}`;
}

/** ENG-3659: a read that failed on such an answer, without the parser's text; any other result as it is. */
export function readableReadFailure(result: any): any {
  if (result?.success !== false || !String(result.error ?? '').startsWith(UNREADABLE_ANSWER_TEXT)) return result;
  const message = `${UNREADABLE_ANSWER_TEXT}. Try the read again shortly.`;
  const { details: _parserText, ...rest } = result;
  return { ...rest, message, error: message, errorClass: 'invalid_output', errorType: 'transient' };
}

/** ENG-3691: a new error with `message`, keeping why Meta's SDK failed for the failed-call row (metaReadRefusal). The text and the visible fields stay the caller's. */
export function errorWithReadReason(message: string, sdkError: any): Error {
  markUnreadableMetaAnswer(sdkError);
  const failure = { success: false, error: sdkError?.message };
  const status = sdkError?.status;
  const errorClass = readableReadFailure(failure).errorClass ?? noAnswerInReadResult(failure)
    ?? classifyMetaReadFailure({ status, structuredError: sdkError?.response, message: sdkError?.message }).errorClass;
  return Object.assign(new Error(message), { [META_READ_REFUSAL]: { errorClass, status } });
}

const httpStatusIn = (...values: unknown[]) => values.find((v): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 100 && v <= 599);

/**
 * ENG-3635: why Meta refused a change, as the short code and HTTP status a failed-call row holds; never Meta's text.
 * Takes the thrown error or the Emma handler's failed result. `code` is the HTTP status, as in those results.
 * A call without an answer gives `timeout` or `network_error` and no status. Empty for any other error.
 */
export function metaFailureReason(failure: any): { errorCode?: string; code?: number } {
  const status = httpStatusIn(failure?.status, failure?.response?.status, failure?.success === false ? failure.code : undefined);
  // Some results keep Meta's number only in the line describeMetaError wrote.
  const code = Number(metaErrorFields(failure)?.code ?? pick(failure?.details)?.code ?? pick(failure?.meta_error)?.code
    ?? /\(code (\d+)[,)]/.exec(String(failure?.error ?? ''))?.[1]) || undefined;
  if (code === undefined && status === undefined) {
    const noAnswer = noAnswerReason(failure);
    return noAnswer ? { errorCode: noAnswer } : {};
  }
  // ENG-3706: a 2xx without a Meta error is an answer we couldn't read, not a refusal. A result's own `code` can be Meta's 200 (no permission).
  const answered = httpStatusIn(failure?.status, failure?.response?.status);
  if (code === undefined && answered !== undefined && answered < 300) return { errorCode: 'invalid_output' };
  const { errorClass } = classifyMetaReadFailure({ status, structuredError: { code } });
  return { errorCode: errorClass === 'upstream_rejected' && code !== undefined && code < 1000 ? `meta_${code}` : errorClass, ...(status ? { code: status } : {}) };
}
