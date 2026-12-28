/** ENG-3763: a very long email address is refused by its length, before the pattern that takes seconds on it. */
jest.mock('../services/db', () => ({ taskDb: { createTaskExecution: jest.fn(), getTaskExecutionById: jest.fn() } }));
jest.mock('../services/waitlistDb', () => ({ waitlistDb: { add: jest.fn(), getByEmail: jest.fn() } }));

import express from 'express';
import request from 'supertest';
import leadMagnetRoutes from '../routes/leadMagnet';
import { normalizeEmail } from '../mcp/metaToolkitAudienceSources';

const VERY_LONG = `a@${'.'.repeat(80_000)}@`;
const ofLength = (n: number) => `${'a'.repeat(n - 12)}@example.com`;
const execute = (email: unknown) => {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/lead-magnet', leadMagnetRoutes);
  return request(app).post('/api/lead-magnet/execute').send({ email }); // no taskInput: nothing runs
};

describe('ENG-3763 very long email addresses', () => {
  it('a customer list value is refused at once', () => {
    const started = Date.now();
    expect(normalizeEmail(VERY_LONG)).toBeNull();
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('the public lead-magnet call refuses it at once', async () => {
    const started = Date.now();
    const res = await execute(VERY_LONG);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Invalid email format');
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it('keeps 254 characters and refuses 255', async () => {
    expect(normalizeEmail(` ${ofLength(254).toUpperCase()} `)).toBe(ofLength(254));
    expect(normalizeEmail(ofLength(255))).toBeNull();
    expect((await execute(ofLength(254))).body.message).toBe('taskInput is required');
    expect((await execute(ofLength(255))).body.message).toBe('Invalid email format');
  });

  it('refuses an address that is not text', async () => {
    expect((await execute(['a@example.com'])).body.message).toBe('Invalid email format');
  });
});
