/**
 * ENG-2840: save-account has to tell "the provider does not show this account yet" apart from
 * "we could not ask". The real SDK is driven against a local HTTP server here, so the error
 * shape under test is the SDK's own: it throws away the HTTP status and keeps only the body.
 */
import http from 'http';
import type { AddressInfo } from 'net';
import express from 'express';
import request from 'supertest';

let mockDsn = '';

jest.mock('../services/db', () => require('./fixtures/unipileHarness').dbModule());
jest.mock('../services/settingsService', () => require('./fixtures/unipileHarness').settingsModule());
jest.mock('../services/linkedInConnectionHealth', () => require('./fixtures/unipileHarness').connectionHealthModule());
jest.mock('../utils/secretsManager', () => ({
  ...(jest.requireActual('../utils/secretsManager') as object),
  getUnipileCredentials: async () => ({ dsn: mockDsn, apiKey: 'test-placeholder-key' }),
}));
jest.mock('../middleware/auth', () =>
  require('./fixtures/unipileHarness').authModule(jest.requireActual('../middleware/auth')));

import linkedInOutreachAuthRouter from '../routes/linkedInOutreachAuth';
import { linkedInOutreachService } from '../services/linkedInOutreachService';
import { accountIdsOf, addUser, resetWorld, skipRetryDelays } from './fixtures/unipileHarness';

interface Answer {
  status: number;
  contentType: string;
  body: string;
}

const json = (status: number, body: Record<string, unknown>): Answer =>
  ({ status, contentType: 'application/json; charset=utf-8', body: JSON.stringify(body) });
const page = (status: number): Answer => ({ status, contentType: 'text/html', body: '<html>gateway</html>' });

const NOT_FOUND = json(404, { status: 404, type: 'errors/resource_not_found', title: 'Resource not found.' });
const SERVER_ERROR = json(500, { status: 500, type: 'errors/unexpected_error', title: 'Something went wrong.' });

let answer: Answer;
const received: string[] = [];
const server = http.createServer((req, res) => {
  received.push(`${req.method} ${req.url}`);
  res.writeHead(answer.status, { 'content-type': answer.contentType });
  res.end(answer.body);
});

const app = express();
app.use(express.json());
app.use('/api/oauth/linkedin-outreach', linkedInOutreachAuthRouter);

// The suite's own fetch, which only lets local addresses out.
const localFetch = global.fetch;
let delays: jest.SpyInstance;

beforeAll((done) => {
  server.listen(0, '127.0.0.1', () => {
    mockDsn = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    done();
  });
});

afterAll((done) => {
  (server as any).closeAllConnections?.();
  server.close(() => done());
});

beforeEach(() => {
  resetWorld();
  global.fetch = localFetch;
  delays = skipRetryDelays();
  received.length = 0;
  addUser('newbie', []);
});

afterEach(() => delays.mockRestore());

const failureOf = (call: Promise<unknown>): Promise<any> => call.then(() => null, (error: unknown) => error);

describe('what the SDK exposes when the provider answers with an error', () => {
  it('carries the response body and no HTTP status', async () => {
    answer = NOT_FOUND;
    const client = await linkedInOutreachService.getClient();

    const error = await failureOf(client.account.getOne('pending-acc'));

    expect(error.body).toEqual(JSON.parse(NOT_FOUND.body));
    expect(error.status).toBeUndefined();
    expect(error.response).toBeUndefined();
    expect(received).toEqual(['GET /api/v1/accounts/pending-acc']);
  });

  it.each([
    [404, 'NOT_FOUND', NOT_FOUND],
    [500, 'SERVER_ERROR', SERVER_ERROR],
  ])('getAccount reports a %d as structuredError.status, taken from the body', async (status, classification, response) => {
    answer = response;

    const error = await failureOf(linkedInOutreachService.getAccount('pending-acc'));

    expect(error.structuredError).toEqual(expect.objectContaining({ status, classification }));
    expect(error.status).toBeUndefined();
  });
});

describe('POST /save-account against those answers', () => {
  const save = () =>
    request(app).post('/api/oauth/linkedin-outreach/save-account').set('x-test-user', 'newbie')
      .send({ unipileAccountId: 'pending-acc' });

  it('saves the placeholder when every lookup is a 404', async () => {
    answer = NOT_FOUND;

    const res = await save();

    expect(res.status).toBe(200);
    expect(accountIdsOf('newbie')).toEqual(['pending-acc']);
    expect(received).toHaveLength(3);
  });

  // A 404 is recognised by the body alone, so one that does not say so is refused as well.
  it.each([
    ['a 500', SERVER_ERROR],
    ['a 500 error page', page(500)],
    ['a 404 error page', page(404)],
    ['a 404 whose body states no status', json(404, { title: 'Resource not found.' })],
  ])('saves nothing on %s', async (_label, response) => {
    answer = response;

    const res = await save();

    expect(res.status).toBe(503);
    expect(accountIdsOf('newbie')).toEqual([]);
  });
});
