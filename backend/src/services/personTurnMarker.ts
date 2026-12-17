/**
 * ENG-3401: which chat sessions' latest turn a person started in the app (the live /generate route with a person's own login), as opposed to an MCP tool calling
 * that same route on someone's behalf (a self-call). An agent may write to somebody who replied to our outreach only while a person is directing it
 * (outreachReadiness, stop policy `directed`), and neither the session nor `isUnattendedRun` (false for both) can tell these two apart: this can.
 *
 * Set where /generate claims the session, kept across that turn's own continuations, replaced by the next turn's claim. In-process, like the generation lock it
 * follows (a self-call lands on the same process). A session it does not know (another instance, a restart, evicted at the cap) is not a person's turn: the
 * strict answer.
 */

const MAX_SESSIONS = 20_000;
const personTurns = new Set<string>();

/** /generate claimed this session for a turn: by a person in the app (`byPerson`), or by an MCP self-call. */
export function notePersonTurn(sessionId: string, byPerson: boolean): void {
  if (!sessionId) return;
  personTurns.delete(sessionId); // re-inserted last, so the cap evicts the oldest
  if (!byPerson) return;
  if (personTurns.size >= MAX_SESSIONS) {
    const oldest = personTurns.values().next().value;
    if (oldest !== undefined) personTurns.delete(oldest);
  }
  personTurns.add(sessionId);
}

/** True when the latest turn of this session was started by a person in the app. */
export function isPersonTurn(sessionId: string | undefined | null): boolean {
  return typeof sessionId === 'string' && sessionId !== '' && personTurns.has(sessionId);
}

/** Tests only. */
export function resetPersonTurns(): void { personTurns.clear(); }
