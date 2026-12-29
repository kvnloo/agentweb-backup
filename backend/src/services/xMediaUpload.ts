/**
 * ENG-3231 — X media upload (OAuth 1.0a user context), the step before an X ad post can carry
 * an image or video.
 *
 * Chunked upload on the v2 media endpoints (the v1.1 upload.twitter.com endpoints are retired):
 *   INIT     POST /2/media/upload/initialize   {media_type, total_bytes, media_category, additional_owners?}
 *            additional_owners: the promotable user who will post it — X Ads can only use media its
 *            owner can see, and the OAuth token's user is not always that promotable user.
 *   APPEND   POST /2/media/upload/:id/append   multipart {segment_index, media}, <= 4 MB per segment.
 *            The source is streamed: at most one segment is held in memory, never the whole file.
 *   FINALIZE POST /2/media/upload/:id/finalize
 *   STATUS   GET  /2/media/upload?command=STATUS&media_id=:id — polled while processing_info says
 *            pending / in_progress, bounded by `maxWaitMs`.
 * JSON and multipart bodies are not part of the OAuth 1.0a signature; query params are.
 *
 * Transport, clock and sleep are injectable; nothing here reads secrets or storage.
 */
import { buildOAuth1Header, type OAuth1Credentials } from '../utils/oauth1';
import { redactCredentials } from '../utils/redactCredentials';
import { XAdsApiError } from './xAdsClient';

export const X_MEDIA_UPLOAD_BASE = 'https://api.x.com/2/media/upload';
/** X accepts segments up to 5 MB; 4 MB leaves headroom for multipart framing. */
export const X_MEDIA_SEGMENT_BYTES = 4 * 1024 * 1024;
/** Longest a single upload call waits for X to finish processing a video. */
export const X_MEDIA_MAX_WAIT_MS = 120_000;
/** One X request (headers and body) may take this long; a stalled one must not hold an upload slot indefinitely. */
export const X_MEDIA_REQUEST_TIMEOUT_MS = 60_000;

export type XMediaCategory = 'tweet_image' | 'tweet_gif' | 'amplify_video';
export type XMediaState = 'pending' | 'in_progress' | 'succeeded' | 'failed';

export type XMediaFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string | FormData; signal?: AbortSignal }) => Promise<{
  status: number;
  text: () => Promise<string>;
}>;

const defaultFetch: XMediaFetch = (url, init) => fetch(url, init as any) as any;

export interface XMediaUploadOptions {
  credentials: OAuth1Credentials;
  fetchImpl?: XMediaFetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  maxWaitMs?: number;
  segmentBytes?: number;
  /** Per-request deadline (default X_MEDIA_REQUEST_TIMEOUT_MS). */
  requestTimeoutMs?: number;
  /** X user ids added as owners at INIT (the promotable user the ad will post as). */
  additionalOwners?: string[];
}

/** A file to upload, read once from start to end. `totalBytes` must be exact (X needs it at INIT). */
export interface XMediaSource {
  totalBytes: number;
  chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
}

export type XMediaUploadStage = 'init' | 'append' | 'finalize' | 'status';

/**
 * An X failure after INIT returned the media key, so the caller can say which upload it was and
 * how to resume (re-check with the key) instead of starting over.
 */
export class XMediaUploadError extends XAdsApiError {
  constructor(message: string, status: number, readonly stage: XMediaUploadStage, readonly mediaId?: string, readonly mediaKey?: string) {
    super(message, status);
    this.name = 'XMediaUploadError';
  }
}

const atStage = async <T>(stage: XMediaUploadStage, mediaId: string | undefined, mediaKey: string | undefined, run: () => Promise<T>): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    if (error instanceof XMediaUploadError) throw error;
    const status = error instanceof XAdsApiError ? error.status : 0;
    throw new XMediaUploadError(error instanceof Error ? error.message : String(error), status, stage, mediaId, mediaKey);
  }
};

/** Re-cut a stream into segment-sized buffers; holds at most one segment plus one incoming chunk. */
async function* segments(source: XMediaSource, size: number): AsyncGenerator<Buffer<ArrayBuffer>> {
  let parts: Buffer[] = [];
  let held = 0;
  let seen = 0;
  for await (const chunk of source.chunks) {
    let buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    seen += buf.length;
    if (seen > source.totalBytes) throw new XAdsApiError(`X media upload: the file is larger than the ${source.totalBytes} bytes it declared.`, 400);
    while (held + buf.length >= size) {
      const take = size - held;
      parts.push(buf.subarray(0, take));
      yield Buffer.concat(parts);
      parts = [];
      held = 0;
      buf = buf.subarray(take);
    }
    if (buf.length) {
      parts.push(buf);
      held += buf.length;
    }
  }
  if (held) yield Buffer.concat(parts);
  if (seen !== source.totalBytes) throw new XAdsApiError(`X media upload: the file ended after ${seen} of ${source.totalBytes} bytes.`, 400);
}

export interface XMediaUploadResult {
  mediaId: string;
  mediaKey: string;
  /** succeeded, or pending/in_progress when `maxWaitMs` ran out first. */
  state: XMediaState;
  error?: string;
}

async function call(opts: XMediaUploadOptions, method: 'GET' | 'POST', url: string, body?: { json?: unknown; form?: FormData }, timeoutMs: number = opts.requestTimeoutMs ?? X_MEDIA_REQUEST_TIMEOUT_MS): Promise<any> {
  const headers: Record<string, string> = { Authorization: buildOAuth1Header({ method, url, credentials: opts.credentials }) };
  let payload: string | FormData | undefined;
  if (body?.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body.json);
  } else if (body?.form) {
    payload = body.form; // fetch sets the multipart boundary itself
  }
  // One signal covers the request and reading the body, so a stalled response cannot hang the caller.
  const signal = AbortSignal.timeout(Math.max(1, timeoutMs));
  let res;
  try {
    res = await (opts.fetchImpl ?? defaultFetch)(url, { method, headers, signal, ...(payload !== undefined ? { body: payload } : {}) });
  } catch (error) {
    throw new XAdsApiError(`X media upload: no response was received (${error instanceof Error ? error.message : String(error)})`, 0);
  }
  let text: string;
  try {
    text = await res.text();
  } catch (error) {
    throw new XAdsApiError(`X media upload: the response was cut off (${error instanceof Error ? error.message : String(error)})`, 0);
  }
  if (res.status < 200 || res.status >= 300) {
    const clean = (s: string) => redactCredentials(s, Object.values(opts.credentials)); // ENG-3449: before it is shortened
    let detail = clean(text).slice(0, 200);
    try {
      const parsed = JSON.parse(text);
      const first = parsed?.errors?.[0];
      detail = clean(String(first?.message ?? first?.detail ?? parsed?.detail ?? parsed?.title ?? detail));
    } catch {
      /* not JSON */
    }
    throw new XAdsApiError(`X media upload ${res.status}: ${detail}`.replace(/\s+/g, ' ').trim(), res.status);
  }
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new XAdsApiError('X media upload returned a response that is not JSON.', res.status);
  }
}

const stateOf = (body: any): XMediaState | undefined => body?.data?.processing_info?.state;

/** Poll STATUS until succeeded/failed or the wait budget is spent. */
export async function pollXMediaStatus(mediaId: string, opts: XMediaUploadOptions, firstCheckAfterSecs?: number): Promise<{ state: XMediaState; error?: string }> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const deadline = now() + (opts.maxWaitMs ?? X_MEDIA_MAX_WAIT_MS);
  let wait = firstCheckAfterSecs;
  for (;;) {
    // X's check_after_secs, clamped so one slow hint cannot stall the call or spin it.
    const ms = Math.min(Math.max(Number(wait) || 1, 1), 10) * 1000;
    if (now() + ms > deadline) return { state: 'in_progress' };
    await sleep(ms);
    // A STATUS request may not outlive the polling budget either.
    const body = await call(opts, 'GET', `${X_MEDIA_UPLOAD_BASE}?command=STATUS&media_id=${encodeURIComponent(mediaId)}`, undefined,
      Math.min(opts.requestTimeoutMs ?? X_MEDIA_REQUEST_TIMEOUT_MS, Math.max(1, deadline - now())));
    const state = stateOf(body);
    if (!state || state === 'succeeded') return { state: 'succeeded' };
    if (state === 'failed') {
      const err = body?.data?.processing_info?.error;
      return { state: 'failed', error: String(err?.message ?? err?.name ?? 'X could not process this media.') };
    }
    wait = body?.data?.processing_info?.check_after_secs;
  }
}

/** INIT → APPEND (streamed segments) → FINALIZE → STATUS (when X is still processing). */
export async function xUploadMedia(input: Buffer | XMediaSource, mimeType: string, category: XMediaCategory, opts: XMediaUploadOptions): Promise<XMediaUploadResult> {
  const source: XMediaSource = Buffer.isBuffer(input) ? { totalBytes: input.length, chunks: [input] } : input;
  if (!source.totalBytes) throw new XAdsApiError('X media upload: the file is empty.', 400);
  const owners = (opts.additionalOwners ?? []).filter((id) => /^\d{1,25}$/.test(id));
  const init = await atStage('init', undefined, undefined, () => call(opts, 'POST', `${X_MEDIA_UPLOAD_BASE}/initialize`, {
    json: { media_type: mimeType, total_bytes: source.totalBytes, media_category: category, ...(owners.length ? { additional_owners: owners } : {}) },
  }));
  const mediaId = String(init?.data?.id ?? '');
  if (!/^\d{1,25}$/.test(mediaId)) throw new XMediaUploadError('X media upload: INIT returned no media id.', 502, 'init');
  const initKey = /^\d+_\d{1,25}$/.test(String(init?.data?.media_key ?? '')) ? String(init.data.media_key) : undefined;

  await atStage('append', mediaId, initKey, async () => {
    let index = 0;
    for await (const segment of segments(source, opts.segmentBytes ?? X_MEDIA_SEGMENT_BYTES)) {
      const form = new FormData();
      form.append('segment_index', String(index));
      form.append('media', new Blob([segment], { type: 'application/octet-stream' }));
      await call(opts, 'POST', `${X_MEDIA_UPLOAD_BASE}/${mediaId}/append`, { form });
      index += 1;
    }
  });

  const fin = await atStage('finalize', mediaId, initKey, () => call(opts, 'POST', `${X_MEDIA_UPLOAD_BASE}/${mediaId}/finalize`));
  const mediaKey = String(fin?.data?.media_key ?? initKey ?? '');
  if (!/^\d+_\d{1,25}$/.test(mediaKey)) throw new XMediaUploadError('X media upload: FINALIZE returned no media_key.', 502, 'finalize', mediaId);
  const state = stateOf(fin);
  if (!state || state === 'succeeded') return { mediaId, mediaKey, state: 'succeeded' };
  if (state === 'failed') return { mediaId, mediaKey, state: 'failed', error: String(fin?.data?.processing_info?.error?.message ?? 'X could not process this media.') };
  return { mediaId, mediaKey, ...(await atStage('status', mediaId, mediaKey, () => pollXMediaStatus(mediaId, opts, fin?.data?.processing_info?.check_after_secs))) };
}
