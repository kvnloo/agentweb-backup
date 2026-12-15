/**
 * OpenAI plugin domain verification: the dashboard fetches the origin-root well-known URL
 * and compares the body with the token it issued, so the body must be exactly the token,
 * as plain text, with no JSON wrapping and no authentication.
 */
import express from 'express';
import request from 'supertest';
import {
  createOpenAiAppsChallengeRouter,
  OPENAI_APPS_CHALLENGE_PATH,
  OPENAI_APPS_CHALLENGE_TOKEN,
} from '../openaiAppsChallenge';

const app = express();
app.use(createOpenAiAppsChallengeRouter());

describe('GET /.well-known/openai-apps-challenge', () => {
  it('returns exactly the issued token as plain text without authentication', async () => {
    const res = await request(app).get(OPENAI_APPS_CHALLENGE_PATH);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/plain/);
    expect(res.text).toBe('lFk9dy4jfqa0jlVLxuawiH5EtSyxFKGIHuJ_DJdzoMw');
    expect(res.text).toBe(OPENAI_APPS_CHALLENGE_TOKEN);
  });

  it('serves the path at the origin root only', async () => {
    const res = await request(app).get(`/api${OPENAI_APPS_CHALLENGE_PATH}`);
    expect(res.status).toBe(404);
  });
});
