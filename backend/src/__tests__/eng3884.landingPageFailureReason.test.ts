/** ENG-3884: a failed emma_create_landing_page answered with an empty reason, or with a missing launch step instead of the failure. */
const mockMcpFetch = jest.fn();
jest.mock('../mcp/server/httpClient', () => ({ mcpFetch: (...args: any[]) => mockMcpFetch(...args) }));

import { mcpToolRegistry } from '../mcp/server/registry';
import '../mcp/server/apiTools';
import '../mcp/server/landingWorkflowTools';

const run = async (name: string, args: any, context: any = {}) => {
  const result: any = await mcpToolRegistry.getTool(name)!.execute(args, { userId: 'user-1', ...context });
  return { isError: result.isError, body: JSON.parse(result.content[0].text) };
};
const create = (generated: any, status: any) => {
  mockMcpFetch.mockResolvedValueOnce({ id: 'page-1', ...generated }).mockResolvedValueOnce(status);
  return run('emma_create_landing_page', { description: 'a launch page', name: 'Launch' });
};
const noTracking = { ready: false, reasons: ['No conversion tracking (GTM) installed'] };

beforeEach(() => mockMcpFetch.mockReset());

it.each([
  ['the reason of the generation', { status: 'failed', errorMessage: 'v0 returned no files' }, { status: 'failed', launchReadiness: noTracking }, 'v0 returned no files'],
  ['the generation before the build', { status: 'failed', errorMessage: 'v0 returned no files' }, { status: 'failed', buildError: 'old error' }, 'v0 returned no files'],
  ['the build error', {}, { status: 'failed', buildError: 'out of memory', launchReadiness: noTracking }, 'out of memory'],
  ['the build error after an empty reason', { status: 'failed', errorMessage: ' ' }, { status: 'failed', buildError: 'out of memory' }, 'out of memory'],
  ['the status, not a missing launch step', {}, { status: 'failed', launchReadiness: noTracking }, 'deployment status: failed'],
  ['the status when there are no reasons', {}, { status: 'failed', buildError: '', launchReadiness: { ready: false, reasons: [] } }, 'deployment status: failed'],
  // ENG-3886: a page that failed before and is being deployed again still has the message of the earlier attempt.
  ['the new build error, not an earlier one', { status: 'deploying', errorMessage: 'old error' }, { status: 'deploying', buildStatus: 'error', buildError: 'new error' }, 'new error'],
  ['the build error of a page that was live before', { status: 'deployed', errorMessage: 'old error' }, { status: 'failed', buildStatus: 'error', buildError: 'new error' }, 'new error'],
  ['the status, not an earlier error', { status: 'deploying', errorMessage: 'old error' }, { status: 'failed' }, 'deployment status: failed'],
  ['an unknown status', { status: 'failed', errorMessage: { code: 1 } }, null, 'deployment status: unknown'],
])('a failed page answers with %s', async (_label, generated, status, error) => {
  expect(await create(generated, status)).toEqual({ isError: true, body: { status: 'failed', url: null, page_id: 'page-1', error } });
});

it('a deployed page answers as before', async () => {
  const launchReadiness = noTracking;
  expect(await create({}, { status: 'deployed', deployedUrl: 'https://page-1.vercel.app', launchReadiness })).toEqual({
    isError: undefined,
    body: { status: 'deployed', url: 'https://page-1.vercel.app', page_id: 'page-1', launch_readiness: launchReadiness },
  });
});

describe('emma_edit_landing_page', () => {
  const withdrawn = { assertPublishStillAuthorized: async () => ({ success: false, error: 'The key was revoked.' }) };
  const preview = { previewUrl: 'https://draft.vercel.app', buildStatus: 'ready' };

  it('marks a publish that lost its right during the call as failed, and publishes nothing', async () => {
    mockMcpFetch.mockResolvedValueOnce(preview);
    expect(await run('emma_edit_landing_page', { page_id: 'page-1', publish: true }, withdrawn)).toEqual({
      isError: true, body: { published: false, page_id: 'page-1', preview_url: preview.previewUrl, error: 'The key was revoked.' },
    });
    expect(mockMcpFetch).toHaveBeenCalledTimes(1);
  });

  it('marks an undo that lost its right during the call as failed, and undoes nothing', async () => {
    expect(await run('emma_edit_landing_page', { page_id: 'page-1', revert_last_publish: true }, withdrawn)).toEqual({
      isError: true, body: { reverted: false, page_id: 'page-1', error: 'The key was revoked.' },
    });
    expect(mockMcpFetch).not.toHaveBeenCalled();
  });

  it('a preview is still a successful call', async () => {
    mockMcpFetch.mockResolvedValueOnce(preview);
    expect(await run('emma_edit_landing_page', { page_id: 'page-1' })).toMatchObject({ isError: undefined, body: { published: false, build_status: 'ready' } });
  });
});
