import express from "express";
import rateLimit from "express-rate-limit";
import { lemlistWebhookSecret, verifyLemlistWebhookToken } from "../services/lemlistWebhookToken";
import { LEMLIST_EVENT_TYPES, ignoredReplyEventKey, parseLemlistEvent } from "../services/lemlistEvents";
import { lemlistEnabled } from "../services/lemlistFlags";
import { lemlistSettingsReady } from "../services/lemlistSettings";
import { getLemlistEventService } from "../services/lemlistRuntime";
import { logIds, logSafe, redactEmails } from "../services/lemlistLogSafe";

/**
 * Lemlist events for a connected account: replies, bounces, unsubscribes, interested / not interested. The URL carries the connection, the
 * event type and an HMAC token; there is no user authentication (Lemlist cannot log in), the token IS the authentication. Lemlist also echoes
 * the token as the body's `secret`, and when present it must match.
 *
 * Mounted like the Smartlead receiver, in two parts: `lemlistWebhookPreParse` BEFORE the global body parsers (token first, so an anonymous
 * caller never reaches the parser or the limiter; then a capped raw body; parser errors answered here with a bare 4xx), and the router after.
 * Not behind the push kill switch: stopping pushes must never stop an opt-out or the stop-on-reply.
 *
 * WHAT WE ANSWER MATTERS: Lemlist switches a webhook OFF for good when its address answers 404 or 410 (or does not resolve), and a disabled
 * webhook silently loses every reply, bounce and opt-out. So this route never answers 404 or 410, whatever the state of the integration:
 *   - a bad token, or an echoed secret that is not ours: 401 (only someone who is not Lemlist, or an old token, gets here);
 *   - a good token while the integration flag is off, or for a connection that no longer exists: 200 and nothing is done (a flag flipped
 *     off for a moment must not cost a customer their webhooks);
 *   - 200 for anything else we choose not to act on, and 5xx only when a retry can help (every effect is idempotent): the CRM could not be
 *     written, or a reply could not be stopped in the customer's other campaigns.
 */
const TYPES = new Set<string>(LEMLIST_EVENT_TYPES);
const PATH = /^\/([^/]{1,200})\/([A-Za-z]{1,40})\/([^/]{1,200})\/?$/;

/** The connection id as the token was made for it (percent-decoded); null for malformed percent-encoding. */
const decodeId = (raw: string): string | null => {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
};

const gate: express.RequestHandler = async (req, res, next) => {
  const m = PATH.exec(req.path);
  let ok = false;
  try {
    if (req.method === "POST" && m && TYPES.has(m[2])) {
      const accountId = decodeId(m[1]); // malformed percent-encoding is a bad token, not a server error
      ok = accountId !== null && verifyLemlistWebhookToken(lemlistWebhookSecret(), accountId, m[2], m[3]);
    }
  } catch {
    return res.status(500).json({}); // the secret could not be read: nothing can be verified
  }
  if (!ok) return res.status(401).json({});
  // A delivery at boot waits for the first read of the settings secret: answering "disabled" would lose it (Lemlist does not resend a 200).
  await lemlistSettingsReady();
  if (!lemlistEnabled()) return res.status(200).json({ ok: true, ignored: "disabled" });
  next();
};

const limiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 600, // per connection and event type, per minute
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: req => {
    const m = PATH.exec(req.path);
    // The DECODED connection id: `lemlist%2Du1` and `%6Cemlist-u1` carry the same valid token as `lemlist-u1`, and must not each get a bucket of their own.
    return m ? `${decodeId(m[1]) ?? m[1]}:${m[2]}` : "none"; // only reached with a valid token
  },
  validate: { keyGeneratorIpFallback: false },
  message: { error: "Too many requests." },
});

const rawBody = express.raw({ type: "*/*", limit: "256kb" });

const parserErrors: express.ErrorRequestHandler = (err, _req, res, _next) => {
  const status = typeof err?.status === "number" && err.status >= 400 && err.status < 500 ? err.status : 400;
  return res.status(status).json({});
};

export const lemlistWebhookPreParse: Array<express.RequestHandler | express.ErrorRequestHandler> = [gate, limiter, rawBody, parserErrors];

const router = express.Router();

// Keys only, never values: which fields a payload carries is what we need to learn from live events.
const shape = (body: unknown): string => (body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body as object).slice(0, 40).map(k => logSafe(k, 40)).join(",") : typeof body);

/** What the stop read and did, by campaign id: placements read, paused, unchanged, failed, and any pause answered 404 for a placement just listed. */
const stopDetailLine = (d: { placements: number; paused: string[]; unchanged: string[]; failed: string[]; suspicious404: string[] } | undefined): string =>
  d ? ` placements=${d.placements} paused=${logIds(d.paused)} unchanged=${logIds(d.unchanged)} failed=${logIds(d.failed)} suspicious404=${logIds(d.suspicious404)}` : "";

router.post("/:accountId/:eventType/:token", async (req: express.Request, res: express.Response) => {
  const { accountId, eventType, token } = req.params;
  let body: unknown;
  try {
    const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : typeof req.body === "string" ? req.body : JSON.stringify(req.body ?? {});
    body = JSON.parse(raw);
  } catch {
    return res.status(200).json({ ok: true, ignored: "bad_json" });
  }
  // Lemlist echoes the webhook's secret (our token) in the body: a different one means this is not the delivery we registered.
  const echoed = body && typeof body === "object" ? (body as { secret?: unknown }).secret : undefined;
  if (echoed !== undefined && echoed !== token) return res.status(401).json({});

  const parsed = parseLemlistEvent(body, { expectedType: eventType });
  if (!parsed.ok) {
    // A reply dropped for what it says or who sent it is remembered: the hourly poll reads the same activity back with no subject and no text.
    const ignoredKey = ignoredReplyEventKey(body, parsed.reason);
    if (ignoredKey) getLemlistEventService().rememberIgnored(accountId, ignoredKey);
    // Which activity, which campaign and why: enough to find it in Lemlist (never the address, the subject or the text).
    const row = body && typeof body === "object" ? (body as { _id?: unknown; campaignId?: unknown }) : {};
    console.log(`[LemlistWebhook] type=${logSafe(eventType, 40)} ignored=${logSafe(parsed.reason, 40)} event=${logSafe(row._id) || "-"} campaign=${logSafe(row.campaignId) || "-"} keys=${shape(body)}`);
    return res.status(200).json({ ok: true, ignored: parsed.reason });
  }
  try {
    const outcome = await getLemlistEventService().handle({ accountId }, parsed.event);
    if (outcome.ignored) {
      console.log(`[LemlistWebhook] type=${eventType} kind=${parsed.event.kind} ignored=${outcome.ignored} event=${logSafe(parsed.event.eventKey)} campaign=${logSafe(parsed.event.campaignId) || "-"}`);
      return res.status(200).json({ ok: true, ignored: outcome.ignored });
    }
    console.log(`[LemlistWebhook] type=${eventType} kind=${parsed.event.kind} matched=${outcome.matched} changed=${outcome.changed} duplicates=${outcome.duplicates} stoppedElsewhere=${outcome.stoppedElsewhere ?? 0} stopFailures=${outcome.stopFailures ?? 0}${outcome.keyUnavailable ? " keyUnavailable=true" : ""} event=${logSafe(parsed.event.eventKey)} campaign=${logSafe(parsed.event.campaignId) || "-"}${stopDetailLine(outcome.stopDetail)}`);
    // A reply whose stop failed (or whose connection key cannot be used) is NOT acknowledged: the lead may still be emailed from another campaign, and
    // answering 5xx lets Lemlist deliver it again. The CRM side is already recorded (idempotent by the activity id), and the hourly poll retries too.
    if ((outcome.stopFailures ?? 0) > 0 || outcome.keyUnavailable) return res.status(500).json({ error: "Something went wrong." });
    // Nothing more than that: the caller is Lemlist, and what was matched, stopped or in which campaign is ours (it is in the log line above).
    return res.status(200).json({ ok: true });
  } catch (e) {
    console.error(`[LemlistWebhook] type=${eventType} kind=${parsed.event.kind} failed: ${logSafe(redactEmails(e instanceof Error ? e.message : String(e)), 300)}`);
    return res.status(500).json({ error: "Something went wrong." });
  }
});

export default router;
