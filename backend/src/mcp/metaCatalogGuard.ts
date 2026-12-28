/**
 * Preview → confirm for every catalog change (products, product sets, catalogs, feeds, feed rules).
 *
 * The first call returns a PREVIEW and a single-use preview_token bound to the user, the tool, the exact change and
 * what the preview showed; nothing is sent. The same call with confirm=true and that token makes the change once.
 * A token that no longer matches (expired, other arguments, or Meta changed meanwhile) gets a fresh preview.
 */
import { MetaToolkitRefusal } from './metaToolkitErrors';
import {
  consumeToken, type ConsumedTokens, previewFingerprint, previewResponse, previewTokenMatches, rememberTokenOutcome, replayTokenOutcome,
} from './zomaWriteGuard';

export interface CatalogGuardDeps {
  secret: () => string;
  now: () => number;
  consumedTokens: ConsumedTokens;
  tokenOutcomes: Map<string, { exp: number; outcome: any }>;
}

export const PREVIEW_HEADER = 'PREVIEW — nothing has changed yet.';

/** The confirm arguments every catalog change takes. */
export const CONFIRM_PROPS = {
  confirm: { type: 'boolean', description: 'Omit to get a PREVIEW (nothing changes). Set true only after the user explicitly approved that preview, together with its preview_token.' },
  preview_token: { type: 'string', description: 'The preview_token of the preview the user approved. Single use, 15 minutes; repeat the previewed arguments exactly.' },
};

/** Ends the description of a tool that creates or edits. */
export const TWO_CALLS = 'Two calls: PREVIEW + preview_token, then confirm=true with the token. Verified by read-back.';

export async function guardedCatalogChange(
  params: {
    deps: CatalogGuardDeps; userId: string; accountId: string; tool: string; confirm: unknown; previewToken: unknown;
    /** What the token is bound to: the change itself and the state the preview showed. */
    fingerprint: Record<string, unknown>;
    preview: string;
    /** Telemetry on a preview; an error in it never breaks the preview. */
    onPreview?: () => void;
  },
  run: () => Promise<any>,
): Promise<any> {
  const { deps, userId, accountId, tool, confirm, previewToken, preview } = params;
  const fingerprint = previewFingerprint({ userId, tool, accountId, ...params.fingerprint });
  const now = deps.now();
  const secret = deps.secret();
  const freshPreview = () => previewResponse({ secret, userId, now, fingerprint, preview });
  if (confirm !== true) {
    try {
      params.onPreview?.();
    } catch {
      /* telemetry must never break a preview */
    }
    return freshPreview();
  }
  if (!previewTokenMatches(previewToken, secret, userId, fingerprint, now)) {
    return {
      ...freshPreview(),
      status: 'PREVIEW_MISMATCH',
      note: 'The confirmation did not match a current preview (missing, expired, or the arguments or Meta state changed). Nothing was sent. Show this new preview and get approval again.',
    };
  }
  const token = previewToken as string;
  if (!(await consumeToken(deps.consumedTokens, token, now))) {
    const replay = replayTokenOutcome(deps.tokenOutcomes, token, now);
    if (replay) return replay;
    throw new MetaToolkitRefusal('This preview_token was already used. Run a new preview for another change.');
  }
  return rememberTokenOutcome(deps.tokenOutcomes, token, await run());
}

const MAX_SHOWN = 500;

/** A value as the preview shows it; a very long text is cut, and says so. */
export function shown(value: unknown): string {
  if (value === undefined || value === null || value === '') return '(empty)';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}… (${text.length} characters)` : text;
}

/**
 * A product price as the user reads it ($12.99). Meta takes product prices multiplied by 100 in every currency, the yen
 * included (ENG-3965), unlike ad budgets, so formatMetaMinor would show ¥4.90 as ¥490.
 */
export function shownPrice(times100: unknown, currency: unknown): string {
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return `${times100} (the price multiplied by 100)`;
  return new Intl.NumberFormat('en-US', { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(times100) / 100);
}

/** The answer to an edit whose values are all in place already: nothing is sent, so there is nothing to approve. */
export function noCatalogChange(what: string, fields: Record<string, unknown>) {
  return { success: true, status: 'NO_CHANGE', ...fields, message: `The ${what} already has these values. Nothing was changed.` };
}
