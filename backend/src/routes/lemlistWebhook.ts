import express from "express";
import rateLimit from "express-rate-limit";
import { lemlistWebhookSecret, verifyLemlistWebhookToken } from "../services/lemlistWebhookToken";
import { LEMLIST_EVENT_TYPES, parseLemlistEvent } from "../services/lemlistEvents";
import { lemlistEnabled } from "../services/lemlistFlags";
import { getLemlistEventService } from "../services/lemlistRuntime";

/**
 * Lemlist events for a connected account: replies, bounces, unsubscribes, interested / not interested. The URL carries the connection, the
 * event type and an HMAC token; there is no user authentication (Lemlist cannot log in), the token IS the authentication. Lemlist also echoes
 * the token as the body's `secret`, and when present it must match.
 *
 * Mounted like the Smartlead receiver, in two parts: `lemlistWebhookPreParse` BEFORE the global body parsers (token first, so an anonymous
 * caller gets a bare 404 and never reaches the parser or the limiter; then a capped raw body; parser errors answered here with a bare 4xx),
 * and the router after. Not behind the push kill switch: stopping pushes must never stop an opt-out or the stop-on-reply. Off (404) when the
 * whole integration is off. Answers: 404 for a bad token, 200 for anything we choose not to act on, 5xx only when a retry can help (every
 * effect is idempotent).
 */
const TYPES = new Set<string>(LEMLIST_EVENT_TYPES);
const PATH = /^\/([^/]{1,200})\/([A-Za-z]{1,40})\/([^/]{1,200})\/?$/;

const gate: express.RequestHandler = (req, res, next) => {
  if (!lemlistEnabled()) return res.status(404).json({});
  const m = PATH.exec(req.path);
  let ok = false;
  try {
    ok = req.method === "POST" && !!m && TYPES.has(m[2]) && verifyLemlistWebhookToken(lemlistWebhookSecret(), decodeURIComponent(m[1]), m[2], m[3]);
  } catch {
    return res.status(500).json({}); // the secret could not be read: nothing can be verified
  }
  if (!ok) return res.status(404).json({});
  next();
};

const limiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 3000,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: req => {
    const m = PATH.exec(req.path);
    return m ? `${m[1]}:${m[2]}` : "none"; // only reached with a valid token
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
const shape = (body: unknown): string => (body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body as object).slice(0, 40).join(",") : typeof body);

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
  if (echoed !== undefined && echoed !== token) return res.status(404).json({});

  const parsed = parseLemlistEvent(body, { expectedType: eventType });
  if (!parsed.ok) {
    console.log(`[LemlistWebhook] type=${eventType} ignored=${parsed.reason} keys=${shape(body)}`);
    return res.status(200).json({ ok: true, ignored: parsed.reason });
  }
  try {
    const outcome = await getLemlistEventService().handle({ accountId }, parsed.event);
    console.log(`[LemlistWebhook] type=${eventType} kind=${parsed.event.kind} matched=${outcome.matched} changed=${outcome.changed} duplicates=${outcome.duplicates} stoppedElsewhere=${outcome.stoppedElsewhere ?? 0} stopFailures=${outcome.stopFailures ?? 0}`);
    return res.status(200).json({ ok: true, ...outcome });
  } catch (e) {
    console.error(`[LemlistWebhook] type=${eventType} kind=${parsed.event.kind} failed:`, e instanceof Error ? e.message : String(e));
    return res.status(500).json({ error: "Something went wrong." });
  }
});

export default router;
