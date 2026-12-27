import { Router, Request, Response } from 'express';

/**
 * OpenAI plugin directory domain verification for the Zoma MCP server
 * (https://api.agentweb.pro/api/meta-toolkit/mcp). The OpenAI Platform plugin dashboard
 * fetches this origin-root URL and expects the exact token, as plain text, before it
 * connects the server. The token is public by design (anyone can read it here) and is
 * issued per plugin in the dashboard (Plugins > Zoma > MCPs > Connect > Domain verification).
 */
export const OPENAI_APPS_CHALLENGE_PATH = '/.well-known/openai-apps-challenge';
export const OPENAI_APPS_CHALLENGE_TOKEN = 'lFk9dy4jfqa0jlVLxuawiH5EtSyxFKGIHuJ_DJdzoMw';

export function createOpenAiAppsChallengeRouter(): Router {
  const router = Router();
  router.get(OPENAI_APPS_CHALLENGE_PATH, (_req: Request, res: Response) => {
    res.type('text/plain').set('Cache-Control', 'no-store').send(OPENAI_APPS_CHALLENGE_TOKEN);
  });
  return router;
}
