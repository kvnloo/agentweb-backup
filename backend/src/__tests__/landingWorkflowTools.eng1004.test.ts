/**
 * ENG-1004 — tranche 2 of the workflow layer (landing pages).
 *
 * Two tools that each complete a job an agent would otherwise assemble from
 * several granular calls. Assertions are about call collapsing and the shape
 * an agent sees, mirroring the ENG-982 suite's contract style: assert which
 * REST paths were hit AND what was sent / how the response was read.
 */

const mockMcpFetch = jest.fn();
jest.mock('../mcp/server/httpClient', () => ({
  mcpFetch: (...args: any[]) => mockMcpFetch(...args),
}));

import { mcpToolRegistry } from '../mcp/server/registry';
import '../mcp/server/apiTools';
import { LANDING_WORKFLOW_TOOL_NAMES } from '../mcp/server/landingWorkflowTools';

const CALLER = { userId: 'user-1', sessionId: 'sess-1' };

function tool(name: string) {
  const t = mcpToolRegistry.getTool(name);
  if (!t) throw new Error(`${name} is not registered`);
  return t;
}

function paths(): string[] {
  return mockMcpFetch.mock.calls.map(c => c[0]?.path);
}

describe('ENG-1004: landing workflow tools are registered and externally visible', () => {
  beforeEach(() => jest.clearAllMocks());

  it('registers both tools under the emma_ namespace', () => {
    for (const name of LANDING_WORKFLOW_TOOL_NAMES) {
      expect(mcpToolRegistry.getTool(name)).toBeDefined();
      expect(name.startsWith('emma_')).toBe(true);
    }
  });

  it('exposes them to external clients and requires a user account', () => {
    const listed = mcpToolRegistry.getToolDefinitions().map((d: any) => d.name);
    for (const name of LANDING_WORKFLOW_TOOL_NAMES) {
      expect(listed).toContain(name);
      expect((tool(name) as any).requiresUserAccount).toBe(true);
    }
  });

  it('takes no action enum and names tools for outcomes, not resource CRUD', () => {
    // Tranche-1 rule, restated for the two names Harsha approved on 2026-08-09:
    // `emma_create_landing_page` / `emma_edit_landing_page` are verb+object
    // outcome names (generate-and-deploy / revise-and-preview), not
    // resource-manager names — and neither hides verbs behind an action enum.
    for (const name of LANDING_WORKFLOW_TOOL_NAMES) {
      expect(name).not.toMatch(/^emma_(manage|list|get_all)_/);
      const props = (tool(name).definition as any).inputSchema?.properties ?? {};
      expect(Object.keys(props)).not.toContain('action');
    }
  });
});

describe('ENG-1004: emma_create_landing_page generates, waits, and returns a live URL', () => {
  beforeEach(() => jest.clearAllMocks());

  it('generate -> deployment-status happen inside the single tool call', async () => {
    mockMcpFetch
      .mockResolvedValueOnce({ id: 'page-1', status: 'deploying' })
      .mockResolvedValueOnce({ status: 'deployed', deployedUrl: 'https://page-1.vercel.app', launchReadiness: { ready: true, reasons: [] } });

    const res: any = await tool('emma_create_landing_page').execute(
      { description: 'a launch page', name: 'Launch' },
      CALLER,
    );

    expect(paths()).toEqual([
      '/api/landing-pages/v0/generate',
      '/api/landing-pages/v0/generated/page-1/deployment-status',
    ]);
    const body = JSON.parse(res.content[0].text);
    expect(body.url).toBe('https://page-1.vercel.app');
    expect(body.status).toBe('deployed');
  });

  it('a failed deploy is reported as failed, loudly — never a URL that 404s', async () => {
    mockMcpFetch
      .mockResolvedValueOnce({ id: 'page-2', status: 'deploying' })
      .mockResolvedValueOnce({ status: 'failed', buildStatus: 'error', buildError: 'out of memory', launchReadiness: { ready: false, reasons: ['build failed'] } });

    const res: any = await tool('emma_create_landing_page').execute(
      { description: 'a launch page', name: 'Launch' },
      CALLER,
    );

    const body = JSON.parse(res.content[0].text);
    expect(body.status).toBe('failed');
    expect(body.url ?? null).toBeNull();
    expect(JSON.stringify(body)).toMatch(/out of memory|build failed/i);
  });

  it('sends prompt + name, the fields /generate requires', async () => {
    mockMcpFetch
      .mockResolvedValueOnce({ id: 'page-3', status: 'deploying' })
      .mockResolvedValueOnce({ status: 'deployed', deployedUrl: 'https://page-3.vercel.app', launchReadiness: { ready: true, reasons: [] } });

    await tool('emma_create_landing_page').execute(
      { description: 'a launch page', name: 'Launch' },
      CALLER,
    );

    const generate = mockMcpFetch.mock.calls.find(c => c[0]?.path === '/api/landing-pages/v0/generate');
    expect(generate[0]?.method).toBe('POST');
    expect(generate[0]?.body?.prompt).toMatch(/a launch page/);
    expect(generate[0]?.body?.name).toBe('Launch');
  });

  it.each([
    ['generating', { status: 'generating' }],
    ['generating, while an older build of the same site had failed', { status: 'generating', buildStatus: 'error', buildError: 'old error' }],
    ['deploying', { status: 'deploying', buildStatus: 'building', deployedUrl: 'https://not-live-yet.vercel.app' }],
    ['deploying, its address not live yet', { status: 'deploying', buildStatus: 'route_not_live', deployedUrl: 'https://not-live-yet.vercel.app' }],
  ])('a page that is still being built is not reported as failed (ENG-3881): %s', async (_label, answer) => {
    mockMcpFetch
      .mockResolvedValueOnce({ id: 'page-5', status: 'deploying' })
      .mockResolvedValueOnce({ ...answer, launchReadiness: { ready: false, reasons: ['not deployed yet'] } });

    const res: any = await tool('emma_create_landing_page').execute({ description: 'a launch page', name: 'Launch' }, CALLER);

    expect(res.isError).toBeUndefined();
    const body = JSON.parse(res.content[0].text);
    expect(body).toEqual({ status: 'building', url: null, page_id: 'page-5', message: expect.stringContaining('get_deployment_status') });
    expect(body.message).not.toMatch(/fail/i);
    // The tool it names must be one an outside agent can call.
    expect(tool('get_deployment_status').internalOnly).toBeFalsy();
  });

  it.each([
    ['the build of a page being deployed failed', { status: 'deploying', buildStatus: 'error', buildError: 'type error in page.tsx' }, /type error in page\.tsx/],
    ['the page itself is marked failed', { status: 'failed', buildStatus: 'success', launchReadiness: { ready: false, reasons: ['smoke test failed'] } }, /^deployment status: failed$/],
  ])('a build that failed is still a failed call with its reason (ENG-3881): %s', async (_label, answer, reason) => {
    mockMcpFetch.mockResolvedValueOnce({ id: 'page-6', status: 'deploying' }).mockResolvedValueOnce(answer);

    const res: any = await tool('emma_create_landing_page').execute({ description: 'a launch page', name: 'Launch' }, CALLER);

    expect(res.isError).toBe(true);
    const body = JSON.parse(res.content[0].text);
    expect(body).toMatchObject({ status: 'failed', url: null, page_id: 'page-6' });
    expect(body.error).toMatch(reason);
  });
});

describe('ENG-1004: emma_edit_landing_page previews, publishes only when asked, never writes an edit', () => {
  beforeEach(() => jest.clearAllMocks());

  const PREVIEW = '/api/landing-pages/v0/generated/page-9/preview-url?branch=draft%2Fagentweb-preview';
  const PUBLISH = '/api/landing-pages/v0/generated/page-9/publish';

  it('previews the staged draft; nothing goes live by default', async () => {
    mockMcpFetch.mockResolvedValueOnce({ previewUrl: 'https://preview-abc.vercel.app', buildStatus: 'ready' });

    const res: any = await tool('emma_edit_landing_page').execute({ page_id: 'page-9' }, CALLER);

    expect(paths()).toEqual([PREVIEW]);
    const body = JSON.parse(res.content[0].text);
    expect(body).toMatchObject({ published: false, preview_url: 'https://preview-abc.vercel.app', build_status: 'ready' });
  });

  it('asks for the preview of the commit it is given', async () => {
    mockMcpFetch.mockResolvedValueOnce({ buildStatus: 'building' });

    await tool('emma_edit_landing_page').execute({ page_id: 'page-9', commit_sha: 'a'.repeat(40) }, CALLER);

    expect(paths()).toEqual([`${PREVIEW}&commitSha=${'a'.repeat(40)}`]);
  });

  it('says why when there is no preview to look at', async () => {
    mockMcpFetch.mockResolvedValueOnce({ buildStatus: 'error', buildError: 'type error in page.tsx' });

    const res: any = await tool('emma_edit_landing_page').execute({ page_id: 'page-9' }, CALLER);

    expect(JSON.parse(res.content[0].text)).toMatchObject({ preview_url: null, build_status: 'error', build_error: 'type error in page.tsx' });
  });

  it('publishes only when publish:true is explicit', async () => {
    mockMcpFetch
      .mockResolvedValueOnce({ previewUrl: 'https://preview-abc.vercel.app' })
      .mockResolvedValueOnce({ success: true, deployed_url: 'https://live.vercel.app' });

    const res: any = await tool('emma_edit_landing_page').execute({ page_id: 'page-9', publish: true }, CALLER);

    expect(paths()).toEqual([PREVIEW, PUBLISH]);
    expect(JSON.parse(res.content[0].text)).toMatchObject({ published: true, url: 'https://live.vercel.app' });
  });

  // It used to send the text to the generator's revise route under a name the route does not read. Sending it
  // correctly would still not reach the draft, so publishing after it would ship the draft without the change.
  it.each([
    ['preview only', {}],
    ['with publish', { publish: true }],
    ['with a revert', { revert_last_publish: true }],
  ])('given instructions, calls nothing and says how to edit (%s)', async (_label, extra) => {
    const res: any = await tool('emma_edit_landing_page').execute(
      { page_id: 'page-9', instructions: 'make the CTA bigger', ...extra },
      CALLER,
    );

    expect(mockMcpFetch).not.toHaveBeenCalled();
    const body = JSON.parse(res.content[0].text);
    expect(body).toMatchObject({ status: 'failed', published: false });
    expect(body.error).toMatch(/update_landing_page_files/);
  });

  it('rollback is reachable through the tool', async () => {
    mockMcpFetch.mockResolvedValueOnce({ ok: true, message: 'Reverted the last publish.' });

    const res: any = await tool('emma_edit_landing_page').execute(
      { page_id: 'page-9', revert_last_publish: true },
      CALLER,
    );

    expect(paths()).toEqual(['/api/landing-pages/v0/generated/page-9/revert-publish']);
    expect(JSON.parse(res.content[0].text).reverted).toBe(true);
  });

  it('all calls go through mcpFetch (IDOR boundary + quota gate still apply)', async () => {
    mockMcpFetch.mockResolvedValueOnce({ previewUrl: 'https://preview-abc.vercel.app' });

    await tool('emma_edit_landing_page').execute({ page_id: 'page-9' }, CALLER);

    // Every REST call carries the caller context — that is what enforces the
    // IDOR boundary and the ENG-973 quota gate inside mcpFetch.
    expect(mockMcpFetch).toHaveBeenCalled();
    for (const call of mockMcpFetch.mock.calls) {
      expect(call[0]?.context).toBeDefined();
    }
  });

  it('page_id is encoded in every generated path', async () => {
    mockMcpFetch.mockResolvedValueOnce({ previewUrl: 'https://preview-abc.vercel.app' });

    await tool('emma_edit_landing_page').execute({ page_id: 'page 9/x' }, CALLER);

    expect(paths().length).toBeGreaterThan(0);
    for (const p of paths()) {
      expect(p).toContain('/generated/page%209%2Fx/');
    }
  });
});

describe('ENG-3879: a landing page answer with status failed is a failed call', () => {
  beforeEach(() => mockMcpFetch.mockReset());
  it.each([
    ['no page came back', 'emma_create_landing_page', { name: 'N', description: 'D' }, [{}]],
    ['the page did not deploy', 'emma_create_landing_page', { name: 'N', description: 'D' }, [{ id: 'page-1' }, { status: 'failed', buildError: 'out of memory' }]],
    ['instructions the tool cannot write', 'emma_edit_landing_page', { page_id: 'page-1', instructions: 'Make it blue' }, []],
  ])('%s', async (_label, name, args, answers) => {
    for (const answer of answers) mockMcpFetch.mockResolvedValueOnce(answer);
    const result: any = await tool(name).execute(args, CALLER);
    expect(JSON.parse(result.content[0].text)).toMatchObject({ status: 'failed', error: expect.any(String) });
    expect(result.isError).toBe(true);
  });

  it('a deployed page is not', async () => {
    mockMcpFetch.mockResolvedValueOnce({ id: 'page-1' }).mockResolvedValueOnce({ status: 'deployed', deployedUrl: 'https://x.example.com' });
    expect(await tool('emma_create_landing_page').execute({ name: 'N', description: 'D' }, CALLER)).not.toHaveProperty('isError');
  });
});
