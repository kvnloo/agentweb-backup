/**
 * ENG-3231 — X media upload (OAuth 1.0a user context), the step before an X ad post can carry
 * an image or video.
 *
 * Chunked upload on the v2 media endpoints (the v1.1 upload.twitter.com endpoints are retired):
 *   INIT     POST /2/media/upload/initialize   {media_type, total_bytes, media_category}
 *   APPEND   POST /2/media/upload/:id/append   multipart {segment_index, media}, <= 4 MB per segment
 *   FINALIZE POST /2/media/upload/:id/finalize
 *   STATUS   GET  /2/media/upload?command=STATUS&media_id=:id — polled while processing_info says
 *            pending / in_progress, bounded by `maxWaitMs`.
 * JSON and multipart bodies are not part of the OAuth 1.0a signature; query params are.
 *
 * Transport, clock and sleep are injectable; nothing here reads secrets or storage.
 */
import { buildOAuth1Header, type OAuth1Credentials } from '../utils/oauth1';
import { XAdsApiError } from './xAdsClient';

export const X_MEDIA_UPLOAD_BASE = 'https://api.x.com/2/media/upload';
/** X accepts segments up to 5 MB; 4 MB leaves headroom for multipart framing. */
export const X_MEDIA_SEGMENT_BYTES = 4 * 1024 * 1024;
/** Longest a single upload call waits for X to finish processing a video. */
export const X_MEDIA_MAX_WAIT_MS = 120_000;

export type XMediaCategory = 'tweet_image' | 'tweet_gif' | 'amplify_video';
export type XMediaState = 'pending' | 'in_progress' | 'succeeded' | 'failed';

export type XMediaFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string | FormData }) => Promise<{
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
}

export interface XMediaUploadResult {
  mediaId: string;
  mediaKey: string;
  /** succeeded, or pending/in_progress when `maxWaitMs` ran out first. */
  state: XMediaState;
  error?: string;
}

async function call(opts: XMediaUploadOptions, method: 'GET' | 'POST', url: string, body?: { json?: unknown; form?: FormData }): Promise<any> {
  const headers: Record<string, string> = { Authorization: buildOAuth1Header({ method, url, credentials: opts.credentials }) };
  let payload: string | FormData | undefined;
  if (body?.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body.json);
  } else if (body?.form) {
    payload = body.form; // fetch sets the multipart boundary itself
  }
  let res;
  try {
    res = await (opts.fetchImpl ?? defaultFetch)(url, { method, headers, ...(payload !== undefined ? { body: payload } : {}) });
  } catch (error) {
    throw new XAdsApiError(`X media upload: no response was received (${error instanceof Error ? error.message : String(error)})`, 0);
  }
  const text = await res.text();
  if (res.status < 200 || res.status >= 300) {
    let detail = text.slice(0, 200);
    try {
      const parsed = JSON.parse(text);
      const first = parsed?.errors?.[0];
      detail = String(first?.message ?? first?.detail ?? parsed?.detail ?? parsed?.title ?? detail);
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
    const body = await call(opts, 'GET', `${X_MEDIA_UPLOAD_BASE}?command=STATUS&media_id=${encodeURIComponent(mediaId)}`);
    const state = stateOf(body);
    if (!state || state === 'succeeded') return { state: 'succeeded' };
    if (state === 'failed') {
      const err = body?.data?.processing_info?.error;
      return { state: 'failed', error: String(err?.message ?? err?.name ?? 'X could not process this media.') };
    }
    wait = body?.data?.processing_info?.check_after_secs;
  }
}

/** INIT → APPEND (segments) → FINALIZE → STATUS (when X is still processing). */
export async function xUploadMedia(bytes: Buffer, mimeType: string, category: XMediaCategory, opts: XMediaUploadOptions): Promise<XMediaUploadResult> {
  if (!bytes.length) throw new XAdsApiError('X media upload: the file is empty.', 400);
  const init = await call(opts, 'POST', `${X_MEDIA_UPLOAD_BASE}/initialize`, {
    json: { media_type: mimeType, total_bytes: bytes.length, media_category: category },
  });
  const mediaId = String(init?.data?.id ?? '');
  if (!/^\d{1,25}$/.test(mediaId)) throw new XAdsApiError('X media upload: INIT returned no media id.', 502);

  const segment = opts.segmentBytes ?? X_MEDIA_SEGMENT_BYTES;
  for (let index = 0, offset = 0; offset < bytes.length; index += 1, offset += segment) {
    const form = new FormData();
    form.append('segment_index', String(index));
    form.append('media', new Blob([bytes.subarray(offset, offset + segment)], { type: 'application/octet-stream' }));
    await call(opts, 'POST', `${X_MEDIA_UPLOAD_BASE}/${mediaId}/append`, { form });
  }

  const fin = await call(opts, 'POST', `${X_MEDIA_UPLOAD_BASE}/${mediaId}/finalize`);
  const mediaKey = String(fin?.data?.media_key ?? init?.data?.media_key ?? '');
  if (!/^\d+_\d{1,25}$/.test(mediaKey)) throw new XAdsApiError('X media upload: FINALIZE returned no media_key.', 502);
  const state = stateOf(fin);
  if (!state || state === 'succeeded') return { mediaId, mediaKey, state: 'succeeded' };
  if (state === 'failed') return { mediaId, mediaKey, state: 'failed', error: String(fin?.data?.processing_info?.error?.message ?? 'X could not process this media.') };
  return { mediaId, mediaKey, ...(await pollXMediaStatus(mediaId, opts, fin?.data?.processing_info?.check_after_secs)) };
}
