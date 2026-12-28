import { redactMetaToken } from './metaReadErrorClass';

/** Named credentials in "name=value", "name: value" or JSON text. A short value is a word of the message, not a credential. */
const NAMED = /\b((?:access|refresh|oauth|id)_token(?:_secret)?|oauth_(?:consumer_key|signature)|client_secret|appsecret_proof|developer[-_]token)(\\?["']?\s*(?:=|%3D|:)\s*\\?["']?)[^\s"'\\&,;)}]{8,}/gi;

/**
 * ENG-3449: text an ad platform sent back, without the credentials it may repeat. `held` are the exact values the
 * caller used for the request, for credentials that have no recognisable shape (X).
 */
export function redactCredentials(text: string, held: readonly (string | undefined)[] = []): string {
  let out = text;
  for (const value of held) if (value && value.length >= 8) out = out.split(value).join('[redacted]').split(encodeURIComponent(value)).join('[redacted]');
  return redactMetaToken(out)
    .replace(/\b(Bearer)\s+[\w.~+/=-]{16,}/gi, '$1 [redacted]')
    .replace(/\bya29\.[\w-]+/g, '[redacted]')
    .replace(/\b1\/\/[\w-]{20,}/g, '[redacted]')
    .replace(NAMED, '$1$2[redacted]');
}
