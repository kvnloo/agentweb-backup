/**
 * zoma_status wait=true is the agent waiting on the user in the browser, repeated every ~45 seconds: a wait
 * that ends with no change is neither billed nor counted (a log line keeps the trace); the call that sees the
 * change is metered as usual.
 */
jest.mock('../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../mcp/oauth/oauthService', () => ({
  mcpOAuthService: { validateAccessToken: jest.fn(), getClient: jest.fn() },
}));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../services/mcpUsageEventsService', () => ({ recordMcpToolUse: jest.fn(), recordMcpWriteExecuted: jest.fn(), recordMcpToolFailed: jest.fn() }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../utils/scheduledPublishConsentGuard', () => ({
  refuseUnauthorizedScheduledPublish: jest.fn().mockResolvedValue(null),
  attachPublishRevalidation: (_: unknown, context: unknown) => context,
}));
jest.mock('../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));

import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../mcp/metaToolkitGateway';

function makeDeps(result: unknown) {
  const raw = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }),
    validateOAuthToken: jest.fn().mockResolvedValue({ userId: 'u1', clientId: 'c1' }),
    listAccounts: jest.fn().mockResolvedValue([]),
    execute: jest.fn(),
    recordUsage: jest.fn().mockResolvedValue(undefined),
    recordWrite: jest.fn().mockResolvedValue(undefined),
    recordFailure: jest.fn().mockResolvedValue(undefined),
    reportBillableCall: jest.fn().mockResolvedValue(undefined),
    now: () => Date.parse('2026-12-08T00:00:00Z'),
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
    runZomaTool: jest.fn().mockResolvedValue(result),
    getOAuthClientRedirectUris: jest.fn().mockResolvedValue(['https://claude.ai/api/mcp/auth_callback']),
  };
  return { deps: raw as unknown as MetaToolkitGatewayDeps, raw };
}

const call = (deps: MetaToolkitGatewayDeps) =>
  handleMetaToolkitCall({ authorization: 'Bearer oauth_fixture', toolName: 'zoma_status', args: { wait: true } }, deps);
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('zoma_status wait=true metering', () => {
  it('an idle wait (no change) is neither billed nor counted in the user\'s usage; a log line keeps the trace (Opslane P2)', async () => {
    const { deps, raw } = makeDeps({ summary: 'No change yet', waited: { changed: false, seconds: 45 } });
    const log = jest.spyOn(console, 'info').mockImplementation(() => undefined);
    await call(deps);
    await settle();
    expect(raw.reportBillableCall).not.toHaveBeenCalled();
    expect(raw.recordUsage).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith('[zoma] idle setup wait', expect.objectContaining({ userId: 'u1', seconds: 45 }));
    log.mockRestore();
  });

  it('the wait that sees the change is metered like any zoma_status call', async () => {
    const { deps, raw } = makeDeps({ summary: 'The user just finished a setup step.', waited: { changed: true, seconds: 9 } });
    const { deps: plainDeps, raw: plain } = makeDeps({ summary: 'status' });
    await call(deps);
    await handleMetaToolkitCall({ authorization: 'Bearer oauth_fixture', toolName: 'zoma_status', args: {} }, plainDeps);
    await settle();
    expect(plain.recordUsage.mock.calls.length).toBeGreaterThan(0); // a plain zoma_status is counted
    expect(raw.recordUsage.mock.calls.length).toBe(plain.recordUsage.mock.calls.length);
    expect(raw.reportBillableCall.mock.calls.length).toBe(plain.reportBillableCall.mock.calls.length);
  });
});
