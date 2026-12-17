/**
 * tools/list over the MCP route applies the per-user catalog gate (zomaCatalogAccess.ts): a customer's list
 * has no catalog tools, an AgentWeb admin's has them, and neither has ads_library_search.
 */
import request from 'supertest';
import express from 'express';

const mockAuthenticate = jest.fn();
const mockGetUser = jest.fn();

jest.mock('../mcp/metaToolkitGateway', () => {
  class MetaToolkitAuthError extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  }
  return {
    authenticateMetaToolkitCaller: (...a: any[]) => mockAuthenticate(...a),
    handleMetaToolkitCall: jest.fn(),
    MetaToolkitAuthError,
  };
});
jest.mock('../services/db', () => ({ userDb: { getUserByIdConsistent: (id: string) => mockGetUser(id) } }));

import { __resetMetaCatalogAccessCache } from '../mcp/zomaCatalogAccess';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const router = require('../routes/metaToolkit').default;
const app = express();
app.use(express.json());
app.use('/api/meta-toolkit', router);

const listFor = async () =>
  (await request(app).post('/api/meta-toolkit/mcp').set('Authorization', 'Bearer aw_x').send({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).expect(200))
    .body.result.tools.map((t: any) => t.name) as string[];

describe('tools/list applies the catalog gate per caller', () => {
  const saved = process.env.ZOMA_META_CATALOGS;
  beforeEach(() => {
    __resetMetaCatalogAccessCache();
    delete process.env.ZOMA_META_CATALOGS;
    mockGetUser.mockReset();
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.ZOMA_META_CATALOGS;
    else process.env.ZOMA_META_CATALOGS = saved;
  });

  it('customer: no catalog tools', async () => {
    mockAuthenticate.mockResolvedValue({ userId: 'c1' });
    mockGetUser.mockResolvedValue({ userId: 'c1', isAdmin: false });
    const names = await listFor();
    expect(names).toContain('meta_ads_read');
    expect(names).not.toContain('meta_list_catalogs');
    expect(names).not.toContain('meta_catalog_delete');
    expect(names).not.toContain('ads_library_search');
  });

  it('AgentWeb admin: catalog tools, still no Ad Library', async () => {
    mockAuthenticate.mockResolvedValue({ userId: 'a1' });
    mockGetUser.mockResolvedValue({ userId: 'a1', isAdmin: true });
    const names = await listFor();
    expect(names).toEqual(expect.arrayContaining(['meta_list_catalogs', 'meta_catalog_create', 'meta_catalog_delete']));
    expect(names).not.toContain('ads_library_search');
  });

  it('the admin read failing: no catalog tools (fails closed)', async () => {
    mockAuthenticate.mockResolvedValue({ userId: 'a2' });
    mockGetUser.mockRejectedValue(new Error('dynamo down'));
    const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const names = await listFor();
    spy.mockRestore();
    expect(names).not.toContain('meta_list_catalogs');
  });
});
