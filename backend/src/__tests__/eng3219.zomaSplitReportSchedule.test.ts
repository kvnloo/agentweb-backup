/**
 * ENG-3219 — zoma_report_schedule is advertised as zoma_report_schedule_read (GET) and
 * zoma_report_schedule_write (UPDATE / PAUSE / RESUME / STOP / SET_INDUSTRY), so no Zoma tool mixes
 * reads and writes (Claude connector directory). The legacy name stays callable and unlisted:
 * report emails tell customers to "use zoma_report_schedule", and that copy is unchanged.
 * The schedule runner is injected; no store is touched.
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
import { getMetaToolkitManifest } from '../mcp/metaToolkitManifest';
import { getToolkitToolAnnotations } from '../mcp/toolkitToolAnnotations';
import { ZOMA_REPORT_SCHEDULE_DEFINITION } from '../mcp/zomaReportSchedule';

const manifest = () => getMetaToolkitManifest(undefined, { measurementReports: true }) as any[];
const find = (name: string) => manifest().find((t) => t.name === name);

describe('ENG-3219 manifest', () => {
  it('read tool: GET only, read-only annotation, no write properties', () => {
    const t = find('zoma_report_schedule_read');
    expect(t.inputSchema.properties.action.enum).toEqual(['GET']);
    for (const p of ['cadence', 'industry']) expect(t.inputSchema.properties[p]).toBeUndefined();
    expect(getToolkitToolAnnotations('zoma_report_schedule_read')).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });

  it('write tool: every legacy write action, action required, not read-only', () => {
    const t = find('zoma_report_schedule_write');
    expect(t.inputSchema.properties.action.enum).toEqual(['UPDATE', 'PAUSE', 'RESUME', 'STOP', 'SET_INDUSTRY']);
    expect(t.inputSchema.required).toEqual(['action']);
    expect(t.inputSchema.properties.cadence).toEqual(ZOMA_REPORT_SCHEDULE_DEFINITION.inputSchema.properties.cadence);
    expect(getToolkitToolAnnotations('zoma_report_schedule_write').readOnlyHint).toBe(false);
  });

  it('together they cover exactly the legacy action set; the legacy name is not listed', () => {
    const union = [...find('zoma_report_schedule_read').inputSchema.properties.action.enum, ...find('zoma_report_schedule_write').inputSchema.properties.action.enum].sort();
    expect(union).toEqual([...ZOMA_REPORT_SCHEDULE_DEFINITION.inputSchema.properties.action.enum].sort());
    expect(manifest().map((t) => t.name)).not.toContain('zoma_report_schedule');
  });
});

function makeDeps(scopes?: string[]) {
  const raw = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1', ...(scopes ? { scopes } : {}) }),
    validateOAuthToken: jest.fn(),
    listAccounts: jest.fn().mockResolvedValue([]),
    execute: jest.fn().mockResolvedValue({ success: true }),
    runReportScheduleTool: jest.fn().mockResolvedValue({ schedules: [] }),
    measurementReportsEnabledFor: jest.fn().mockResolvedValue(true),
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

describe('ENG-3219 gateway', () => {
  it('read and write tools run the existing schedule runner with the args unchanged', async () => {
    const { raw, deps } = makeDeps();
    await call(deps, 'zoma_report_schedule_read', {});
    expect(raw.runReportScheduleTool).toHaveBeenLastCalledWith('u1', {});
    await call(deps, 'zoma_report_schedule_write', { action: 'PAUSE', account_id: '111' });
    expect(raw.runReportScheduleTool).toHaveBeenLastCalledWith('u1', { action: 'PAUSE', account_id: '111' });
  });

  it('refuses an action outside the tool before the runner', async () => {
    const { raw, deps } = makeDeps();
    await expect(call(deps, 'zoma_report_schedule_read', { action: 'STOP' })).rejects.toThrow(/zoma_report_schedule_write/);
    await expect(call(deps, 'zoma_report_schedule_write', { action: 'GET' })).rejects.toBeInstanceOf(MetaToolkitRefusal);
    await expect(call(deps, 'zoma_report_schedule_write', {})).rejects.toThrow(/zoma_report_schedule_read/);
    expect(raw.runReportScheduleTool).not.toHaveBeenCalled();
  });

  it('a tools:read-only key may read but not write', async () => {
    const { raw, deps } = makeDeps(['tools:read']);
    await call(deps, 'zoma_report_schedule_read', { action: 'GET' });
    await expect(call(deps, 'zoma_report_schedule_write', { action: 'UPDATE', cadence: 'monthly' })).rejects.toThrow(/scope/);
    expect(raw.runReportScheduleTool).toHaveBeenCalledTimes(1);
  });

  it('the legacy zoma_report_schedule name still dispatches every action (email copy names it)', async () => {
    const { raw, deps } = makeDeps();
    await call(deps, 'zoma_report_schedule', { action: 'STOP' });
    await call(deps, 'zoma_report_schedule', {});
    expect(raw.runReportScheduleTool).toHaveBeenCalledTimes(2);
  });
});
