/** ENG-3768: a very long email or redirect address must not hold up the server. The slow versions take over 20 s on these inputs. */
jest.mock('../services/waitlistDb', () => ({ waitlistDb: { add: jest.fn(), getByEmail: jest.fn() } }));
jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn() } }));

import express from 'express';
import request from 'supertest';
import { directoryClientOfRedirectUri } from '../mcp/zomaDirectoryClients';
import waitlistRoutes from '../routes/waitlist';
import { waitlistDb } from '../services/waitlistDb';
import { validateEmail } from '../utils/validation';

const LONG = 240_000;
const slowEmail = `a@${'.'.repeat(LONG)}@`;
const within = <T>(ms: number, run: () => T): T => {
  const start = Date.now();
  const result = run();
  expect(Date.now() - start).toBeLessThan(ms);
  return result;
};

describe('ENG-3768 validateEmail', () => {
  it('refuses a very long address at once', () => {
    expect(within(1000, () => validateEmail(slowEmail))).toBe(false);
  });

  it('gives the same result as the usual pattern on every text of up to 7 of these characters', () => {
    const usual = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const different: string[] = [];
    const compare = (text: string) => {
      if (validateEmail(text) !== usual.test(text)) different.push(text);
      if (text.length < 7) ['a', '.', '@', ' '].forEach((next) => compare(text + next));
    };
    compare('');
    expect(different).toEqual([]);
  });

  it('still accepts a long address that is well formed, so a stored one can be saved again', () => {
    expect(validateEmail(`${'a'.repeat(600)}@example.com`)).toBe(true);
  });

  it.each([[undefined], [null], [42], [['a@example.com']], [{ toString: () => 'a@example.com' }]])('refuses what is not text: %p', (value) => {
    expect(validateEmail(value)).toBe(false);
  });
});

describe('ENG-3768 POST /api/waitlist', () => {
  const app = express().use(express.json({ limit: '50mb' })).use('/api/waitlist', waitlistRoutes);

  it.each([['a very long address', slowEmail], ['a list instead of an address', ['a@example.com']]])('answers 400 without reading the waitlist: %s', async (_what, email) => {
    const start = Date.now();
    const res = await request(app).post('/api/waitlist').send({ email });
    expect(Date.now() - start).toBeLessThan(3000);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ message: 'Invalid email' });
    expect(waitlistDb.getByEmail).not.toHaveBeenCalled();
  });
});

describe('ENG-3768 directoryClientOfRedirectUri', () => {
  it('reads an address with a very long run of slashes at once', () => {
    expect(within(1000, () => directoryClientOfRedirectUri(`https://claude.ai/${'/'.repeat(LONG)}x`))).toBeUndefined();
  });

  it.each([
    ['https://claude.ai/api/mcp/auth_callback', 'claude'],
    ['https://claude.com/api/mcp/auth_callback//', 'claude'],
    ['https://chatgpt.com/connector_platform_oauth_redirect/', 'chatgpt'],
    ['https://chatgpt.com/connector/oauth/abc/', 'chatgpt'],
    ['https://chatgpt.com/connector/oauth//', undefined],
    ['https://example.com/api/mcp/auth_callback', undefined],
  ])('%s is %s', (uri, client) => {
    expect(directoryClientOfRedirectUri(uri)).toBe(client);
  });
});
