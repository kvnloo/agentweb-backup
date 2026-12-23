/**
 * ENG-3218 — zoma_custom_audiences is advertised as zoma_audiences_read / zoma_audiences_write /
 * zoma_audiences_delete so no Zoma tool mixes reads and writes (Claude connector directory).
 *
 *  AC1 read tool: readOnlyHint, LIST/GET/LIST_AD_SETS only, no write properties.
 *  AC2 write tool: create/update actions; delete tool: DELETE only, destructiveHint.
 *  AC3 preview/confirm guard unchanged: both run the existing audience executor with the args as sent.
 *  AC4 zoma_custom_audiences still dispatches but is not listed.
 * The audience executor is injected; nothing reaches Meta.
 */
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../utils/scheduledPublishConsentGuard', () => ({
  refuseUnauthorizedScheduledPublish: jest.fn().mockResolvedValue(null),
  attachPublishRevalidation: (_: unknown, context: unknown) => context,
}));
jest.mock('../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));

import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../mcp/metaToolkitGateway';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';
import { READ_ONLY_TOOLKIT_TOOLS } from '../mcp/toolkitToolAnnotations';
import { needsDatabricksApproval } from '../mcp/zomaDatabricksApproval';
import { ZOMA_SPLIT_ADS_TOOLS } from '../mcp/zomaSplitAdsTools';
import { AUDIENCE_READ_ACTIONS, AUDIENCE_WRITE_ACTIONS } from '../mcp/zomaToolDefinitions';
import { ZOMA_META_PARITY_MATRIX } from '../mcp/zomaMetaParityMatrix';
import { toolkitManifest } from '../routes/metaToolkit';

type Tool = { name: string; description: string; inputSchema: { properties: Record<string, any> }; annotations: Record<string, boolean> };
const manifest = () => toolkitManifest(true) as unknown as Tool[];
const find = (name: string) => manifest().find((t) => t.name === name)!;

describe('ENG-3218 manifest', () => {
  it('AC1: zoma_audiences_read is read-only with only read actions and no write properties', () => {
    const t = find('zoma_audiences_read');
    expect(t.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(t.inputSchema.properties.action.enum).toEqual(['LIST', 'GET', 'LIST_AD_SETS']);
    for (const p of ['confirm', 'preview_token', 'confirm_in_use', 'params', 'source']) expect(t.inputSchema.properties[p]).toBeUndefined();
  });

  it('AC2: write tool takes create/update actions with the preview token; delete tool is DELETE only and destructive', () => {
    const w = find('zoma_audiences_write');
    expect(w.annotations.readOnlyHint).toBe(false);
    expect(w.inputSchema.properties.action.enum).toEqual(['CREATE', 'UPDATE', 'ADD_USERS', 'REMOVE_USERS', 'EXCLUDE_CUSTOMERS']);
    expect(w.inputSchema.properties.preview_token).toBeDefined();
    expect(w.inputSchema.properties.confirm_in_use).toBeUndefined();
    const d = find('zoma_audiences_delete');
    expect(d.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(d.inputSchema.properties.action.enum).toEqual(['DELETE']);
    for (const p of ['confirm', 'preview_token', 'confirm_in_use', 'audience_id']) expect(d.inputSchema.properties[p]).toBeDefined();
  });

  it('the split tools cover exactly the legacy action set', () => {
    const union = ZOMA_SPLIT_ADS_TOOLS.filter((t) => t.legacy === 'zoma_custom_audiences').flatMap((t) => [...t.actions]).sort();
    expect(union).toEqual([...AUDIENCE_READ_ACTIONS, ...AUDIENCE_WRITE_ACTIONS].sort());
  });

  it('AC4: zoma_custom_audiences is not listed; descriptions lead with a use-when sentence', () => {
    expect(manifest().map((t) => t.name)).not.toContain('zoma_custom_audiences');
    for (const n of ['zoma_audiences_read', 'zoma_audiences_write', 'zoma_audiences_delete']) expect(find(n).description).toMatch(/^Use when the user /);
  });

  it('only the read tool is read-only; audience changes cannot raise spend, so Databricks needs no approval for them', () => {
    expect(READ_ONLY_TOOLKIT_TOOLS.has('zoma_audiences_read')).toBe(true);
    for (const n of ['zoma_audiences_write', 'zoma_audiences_delete', 'zoma_custom_audiences']) {
      expect(READ_ONLY_TOOLKIT_TOOLS.has(n)).toBe(false);
    }
    expect(needsDatabricksApproval('zoma_audiences_write', { action: 'CREATE' })).toBe(false);
    expect(needsDatabricksApproval('zoma_audiences_delete', { action: 'DELETE' })).toBe(false);
  });

  it('parity matrix audience rows point at advertised tools', () => {
    const names = new Set(manifest().map((t) => t.name));
    const rows = ZOMA_META_PARITY_MATRIX.filter((r: any) => r.category === 'Audiences' && r.status === 'covered');
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows as any[]) expect(names.has(r.zoma.tool)).toBe(true);
  });
});

const metaAccount = { platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', ad_account_id: '111', access_token: 'tok', granted_scopes: ['ads_management'] } };

function makeDeps(scopes?: string[]) {
  const raw = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1', ...(scopes ? { scopes } : {}) }),
    validateOAuthToken: jest.fn(),
    listAccounts: jest.fn().mockResolvedValue([metaAccount]),
    execute: jest.fn().mockResolvedValue({ success: true, rows: [] }),
    executeAudience: jest.fn().mockResolvedValue({ success: true, preview: true, preview_token: 'tok' }),
    recordUsage: jest.fn().mockResolvedValue(undefined),
    recordWrite: jest.fn().mockResolvedValue(undefined),
    recordFailure: jest.fn().mockResolvedValue(undefined),
    reportBillableCall: jest.fn().mockResolvedValue(undefined),
    assertPublishAllowed: jest.fn().mockResolvedValue(undefined),
    now: () => Date.parse('2026-11-28T00:00:00Z'),
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  };
  return { raw, deps: raw as unknown as MetaToolkitGatewayDeps };
}
const call = (deps: MetaToolkitGatewayDeps, toolName: string, args: any) =>
  handleMetaToolkitCall({ authorization: 'Bearer aw_fixture', toolName, args }, deps);

describe('ENG-3218 gateway', () => {
  afterEach(() => jest.clearAllMocks());

  it('AC3: read and write tools run the existing audience executor with the args unchanged', async () => {
    const { raw, deps } = makeDeps();
    await call(deps, 'zoma_audiences_read', { action: 'LIST' });
    expect(raw.executeAudience).toHaveBeenLastCalledWith('u1', expect.objectContaining({ action: 'LIST', account_id: '111' }));
    await call(deps, 'zoma_audiences_write', { action: 'CREATE', params: { name: 'x' }, source: { type: 'customer_list' } });
    expect(raw.executeAudience).toHaveBeenLastCalledWith('u1', expect.not.objectContaining({ confirm: true }));
    await call(deps, 'zoma_audiences_delete', { action: 'DELETE', audience_id: '7', confirm: true, preview_token: 'tok' });
    expect(raw.executeAudience).toHaveBeenLastCalledWith('u1', expect.objectContaining({ action: 'DELETE', confirm: true, preview_token: 'tok' }));
    expect(raw.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'zoma_audiences_read' }));
  });

  it('refuses an action outside the tool before any account lookup or executor call', async () => {
    const { raw, deps } = makeDeps();
    await expect(call(deps, 'zoma_audiences_read', { action: 'DELETE', audience_id: '7' })).rejects.toThrow(/zoma_audiences_delete/);
    await expect(call(deps, 'zoma_audiences_write', { action: 'DELETE', audience_id: '7' })).rejects.toBeInstanceOf(MetaToolkitRefusal);
    await expect(call(deps, 'zoma_audiences_delete', { action: 'CREATE' })).rejects.toBeInstanceOf(MetaToolkitRefusal);
    await expect(call(deps, 'zoma_audiences_read', { action: 'LIST', confirm: true })).rejects.toThrow(/read-only/);
    expect(raw.listAccounts).not.toHaveBeenCalled();
    expect(raw.executeAudience).not.toHaveBeenCalled();
    expect(raw.recordUsage).not.toHaveBeenCalled();
  });

  it('a tools:read-only key may read but not write through the split tools', async () => {
    const { raw, deps } = makeDeps(['tools:read']);
    await call(deps, 'zoma_audiences_read', { action: 'GET', audience_id: '7' });
    expect(raw.executeAudience).toHaveBeenCalledTimes(1);
    await expect(call(deps, 'zoma_audiences_write', { action: 'UPDATE', audience_id: '7', params: { name: 'n' } })).rejects.toThrow(/scope/);
    expect(raw.executeAudience).toHaveBeenCalledTimes(1);
  });

  it('AC4: the legacy zoma_custom_audiences name still dispatches', async () => {
    const { raw, deps } = makeDeps();
    await call(deps, 'zoma_custom_audiences', { action: 'DELETE', audience_id: '7' });
    expect(raw.executeAudience).toHaveBeenCalledWith('u1', expect.objectContaining({ action: 'DELETE' }));
  });
});

describe('ENG-3218 Opslane run 2593 follow-ups', () => {
  it('the public agent guide names the split audience tools, not the unlisted legacy name', () => {
    const fs = require('fs');
    const path = require('path');
    const doc: string = fs.readFileSync(path.join(__dirname, '../../docs/meta-toolkit-skill.md'), 'utf-8');
    expect(doc).not.toContain('zoma_custom_audiences');
    for (const n of ['zoma_audiences_read', 'zoma_audiences_write', 'zoma_audiences_delete']) expect(doc).toContain(n);
  });

  it('a read with confirm:false is accepted; confirm:true is still refused', async () => {
    const { resolveSplitAdsToolCall } = require('../mcp/zomaSplitAdsTools');
    expect(resolveSplitAdsToolCall('zoma_audiences_read', { action: 'LIST', confirm: false })).toBe('zoma_custom_audiences');
    expect(() => resolveSplitAdsToolCall('zoma_audiences_read', { action: 'LIST', confirm: true })).toThrow(MetaToolkitRefusal);
  });
});
