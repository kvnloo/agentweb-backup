/**
 * ENG-2840: one chat turn sent to Emma through POST /api/agent-mode/generate, for the MCP tools that talk to her.
 *
 * The route answers when the turn ends. That can take longer than our 5-minute wait, and giving up closes only our side: the turn keeps
 * running (and keeps acting: research, lead changes, outreach). Answering that with an error made a caller think nothing happened and send
 * the request again. So the wait ending is answered like the route's own "still building" reply, with how to follow the turn.
 */
import { mcpFetch } from './httpClient';
import { SelfCallTimeoutError } from './selfCallTimeoutError';

export const EMMA_STILL_WORKING_MESSAGE =
  'The wait for Emma’s reply ended after 5 minutes. The request was sent and she may still be working on it. ' +
  'Do not send it again: that could repeat actions already taken. ' +
  'Follow it with emma_get_session for this session id: isGenerating true means she is still working, and her reply appears there as a new message. ' +
  'isGenerating false or missing with no new reply does not mean the work finished: check again later, and check what was done before sending anything else.';

/** ENG-3902: refuses a goal or message without text before anything is made. The route only refuses '', so spaces started a real turn. */
export function requireTurnText(tool: string, field: string, value: unknown): void {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${tool}: ${field} must not be empty. Nothing was changed.`);
}

type FetchContext = Parameters<typeof mcpFetch>[0]['context'];

export async function sendEmmaTurn(context: FetchContext, body: Record<string, unknown>): Promise<any> {
  try {
    return await mcpFetch({ method: 'POST', path: '/api/agent-mode/generate', context, body });
  } catch (error) {
    if (!(error instanceof SelfCallTimeoutError)) throw error;
    return { content: EMMA_STILL_WORKING_MESSAGE, stillBuilding: true, waitTimedOut: true, sessionId: body.sessionId };
  }
}
