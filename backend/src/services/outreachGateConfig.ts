/**
 * ENG-3401: an enrollment made on or after this time is held, not emailed, while its lead's address has no email validation result, unless the
 * sequence says allowUnvalidated. Enrollments made before it are unchanged (a sequence already running keeps running). Overridable per server.
 */
/** An ISO time that names its zone (Z or an offset); anything else (a bare local time, a typo) is not trusted and the default stands. */
const zonedTime = (v: string | undefined): number => (v && /(Z|[+-]\d\d:?\d\d)$/i.test(v.trim()) ? Date.parse(v) : NaN);
export const OUTREACH_GATE_FROM_MS = Number.isFinite(zonedTime(process.env.OUTREACH_GATE_FROM)) ? zonedTime(process.env.OUTREACH_GATE_FROM) : Date.parse('2026-12-17T00:00:00.000Z');
/** Whether an enrollment made now is subject to the hold. */
export const outreachGateStarted = (): boolean => Date.now() >= OUTREACH_GATE_FROM_MS;
/** The gate date as a plain date for messages (`17 Dec 2026`, UTC). */
export const outreachGateDateText = (): string => new Date(OUTREACH_GATE_FROM_MS).toUTCString().slice(5, 16);
