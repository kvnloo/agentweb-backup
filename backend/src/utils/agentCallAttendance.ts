import type { AuthenticatedRequest } from '../middleware/auth';
import { chatbotDb } from '../services/chatbotService';
import { SCHEDULED_SESSION_HEADER } from './scheduledPublishConsentGuard';

/** Session kinds a person opens and talks in (no type recorded is an ordinary chat). Every other kind runs on its own. */
const PERSON_SESSION_TYPES = new Set<unknown>([undefined, null, 'regular', 'predefined-work-plan']);

/**
 * ENG-3401: is this request an agent's call with no person to ask, so that a "the user said yes" flag in its body means nothing?
 *
 * Known for certain: whether an agent made the call (`isSelfCall`, from the signed self-call token an MCP tool's request carries) and which chat session it named
 * (a header mcpFetch sets). Not known: whether somebody is present in THIS turn, which the self-call does not carry. So the agent's yes is taken only when the call
 * names a chat session of this user of a kind a person talks in; no session, another user's, a scheduled run's (test runs included), one answering an email or an
 * API endpoint, or one that cannot be read is treated as nobody to ask. A request made with a login token is the person's own and is never unattended here.
 */
export async function agentCallHasNoUserToAsk(req: AuthenticatedRequest): Promise<boolean> {
  if (req.isSelfCall !== true) return false;
  const sessionId = req.header(SCHEDULED_SESSION_HEADER);
  if (!sessionId) return true;
  try {
    const session: any = await chatbotDb.getChatSession(sessionId);
    return !session || session.userId !== req.user?.userId || !PERSON_SESSION_TYPES.has(session.sessionType);
  } catch (e) {
    console.error('[agentCallAttendance] could not read the session, treating the call as unattended:', e instanceof Error ? e.message : e);
    return true;
  }
}
