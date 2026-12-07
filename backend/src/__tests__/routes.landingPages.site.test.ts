import request from 'supertest';
import express, { Application } from 'express';

process.env.JWT_SECRET = 'test-jwt-secret-for-testing';

const mockAxiosGet = jest.fn();
const mockAxiosPut = jest.fn();
jest.mock('axios', () => ({
  __esModule: true,
  default: {
    get: (...a: any[]) => mockAxiosGet(...a),
    put: (...a: any[]) => mockAxiosPut(...a),
    isAxiosError: (e: any) => !!e?.response,
  },
  get: (...a: any[]) => mockAxiosGet(...a),
  put: (...a: any[]) => mockAxiosPut(...a),
  isAxiosError: (e: any) => !!e?.response,
}));

const mockResolveSiteForCaller = jest.fn();
const mockGetProjectEnvVars = jest.fn();
const mockUpsertEnvVar = jest.fn();
const mockDeleteEnvVar = jest.fn();
const mockTriggerDeploy = jest.fn();
const mockUpdateLandingPageGtm = jest.fn();
const mockListLandingPages = jest.fn();
const mockUpdateLandingPageTrackingInstalled = jest.fn();
jest.mock('../services/v0Service', () => {
  const actual = jest.requireActual('../services/v0Service');
  return {
    ...actual,
    resolveSiteForCaller: (...a: any[]) => mockResolveSiteForCaller(...a),
    getProjectEnvVars: (...a: any[]) => mockGetProjectEnvVars(...a),
    upsertEnvVar: (...a: any[]) => mockUpsertEnvVar(...a),
    deleteEnvVar: (...a: any[]) => mockDeleteEnvVar(...a),
    triggerVercelDeployment: (...a: any[]) => mockTriggerDeploy(...a),
    updateLandingPageGtm: (...a: any[]) => mockUpdateLandingPageGtm(...a),
    listLandingPages: (...a: any[]) => mockListLandingPages(...a),
    updateLandingPageTrackingInstalled: (...a: any[]) => mockUpdateLandingPageTrackingInstalled(...a),
  };
});

jest.mock('../utils/secretsManager', () => ({
  getGitHubOrgToken: jest.fn().mockResolvedValue({ token: 'gh-test-token' }),
}));

jest.mock('../services/db', () => ({
  userDb: { getUserById: jest.fn().mockResolvedValue({ userId: 'u1' }) },
  orgDb: { getOrgById: jest.fn() },
  crmDb: {},
}));

jest.mock('../middleware/auth', () => ({
  authenticateToken: (req: any, _r: any, n: any) => { req.user = { userId: 'u1' }; n(); },
}));

import router from '../routes/landingPageGeneration';
const app: Application = express();
app.use(express.json());
app.use('/api/landing-pages/v0', router);

describe('GET /api/landing-pages/v0/site', () => {
  beforeEach(() => { jest.clearAllMocks(); });

  it('returns 404 with deployStatus no_site when no root page', async () => {
    mockResolveSiteForCaller.mockResolvedValue(null);
    const res = await request(app).get('/api/landing-pages/v0/site');
    expect(res.status).toBe(404);
    expect(res.body.deployStatus).toBe('no_site');
  });

  it('returns ready when both vercelProjectId and githubRepoUrl present', async () => {
    mockResolveSiteForCaller.mockResolvedValue({
      id: 'p1', userId: 'u1', status: 'deployed',
      vercelProjectId: 'vp1', githubRepoUrl: 'https://github.com/o/r',
      gtmContainerId: 'GTM-TEST1',
    });
    const res = await request(app).get('/api/landing-pages/v0/site');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      rootPageId: 'p1', vercelProjectId: 'vp1',
      githubRepoUrl: 'https://github.com/o/r',
      gtmContainerId: 'GTM-TEST1',
      // ENG-1527: absent on the record, so absent from the response — except the boolean,
      // which is always answered rather than left for the consumer to interpret.
      googleAdsTrackingInstalled: false,
      deployStatus: 'ready',
    });
  });

  /**
   * ENG-1527. The record has carried the Google Ads conversion tag since the tag work
   * landed; this endpoint projected a fixed five fields and dropped it, so the only way to
   * see whether a site's conversion tag existed was to read DynamoDB directly.
   */
  it('returns the Google Ads conversion tag alongside the GTM container', async () => {
    mockResolveSiteForCaller.mockResolvedValue({
      id: 'p1', userId: 'u1', status: 'deployed',
      vercelProjectId: 'vp1', githubRepoUrl: 'https://github.com/o/r',
      gtmContainerId: 'GTM-TEST1',
      googleAdsConversionId: 'AW-11112222333',
      googleAdsConversionLabel: 'abcDEF_ghi',
      googleAdsCustomerId: '1234567890',
      googleAdsTrackingInstalled: true,
    });
    const res = await request(app).get('/api/landing-pages/v0/site');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      googleAdsConversionId: 'AW-11112222333',
      googleAdsConversionLabel: 'abcDEF_ghi',
      googleAdsCustomerId: '1234567890',
      googleAdsTrackingInstalled: true,
    });
  });

  it('reports googleAdsTrackingInstalled false when the record never recorded an outcome', async () => {
    // Undefined means "we never recorded an outcome", which a UI renders the same as
    // false anyway. Collapsing it here keeps every consumer from having to decide, and
    // stops "no answer" reading as "installed".
    mockResolveSiteForCaller.mockResolvedValue({
      id: 'p1', userId: 'u1', status: 'deployed',
      vercelProjectId: 'vp1', githubRepoUrl: 'https://github.com/o/r',
      googleAdsConversionId: 'AW-11112222333',
    });
    const res = await request(app).get('/api/landing-pages/v0/site');
    expect(res.body.googleAdsConversionId).toBe('AW-11112222333');
    expect(res.body.googleAdsTrackingInstalled).toBe(false);
  });

  it('does not invent a conversion tag for a site that has none', async () => {
    mockResolveSiteForCaller.mockResolvedValue({
      id: 'p1', userId: 'u1', status: 'deployed',
      vercelProjectId: 'vp1', githubRepoUrl: 'https://github.com/o/r',
    });
    const res = await request(app).get('/api/landing-pages/v0/site');
    expect(res.body.googleAdsConversionId).toBeUndefined();
    expect(res.body.googleAdsConversionLabel).toBeUndefined();
    expect(res.body.googleAdsTrackingInstalled).toBe(false);
  });

  it('returns deploying when site exists but vercelProjectId missing', async () => {
    mockResolveSiteForCaller.mockResolvedValue({
      id: 'p1', userId: 'u1', status: 'deploying',
      githubRepoUrl: 'https://github.com/o/r',
    });
    const res = await request(app).get('/api/landing-pages/v0/site');
    expect(res.status).toBe(200);
    expect(res.body.deployStatus).toBe('deploying');
  });

  it('returns failed when root page status === failed', async () => {
    mockResolveSiteForCaller.mockResolvedValue({
      id: 'p1', userId: 'u1', status: 'failed',
    });
    const res = await request(app).get('/api/landing-pages/v0/site');
    expect(res.status).toBe(200);
    expect(res.body.deployStatus).toBe('failed');
  });
});

describe('GET /api/landing-pages/v0/site/integrations', () => {
  beforeEach(() => { jest.clearAllMocks(); });

  it('returns 404 when no site', async () => {
    mockResolveSiteForCaller.mockResolvedValue(null);
    const res = await request(app).get('/api/landing-pages/v0/site/integrations');
    expect(res.status).toBe(404);
  });

  it('returns integrations payload for the resolved site', async () => {
    mockResolveSiteForCaller.mockResolvedValue({
      id: 'p1', userId: 'u1', vercelProjectId: 'vp1', status: 'deployed',
      githubRepoUrl: 'https://github.com/o/r',
    });
    mockGetProjectEnvVars.mockResolvedValue({
      NEXT_PUBLIC_RECAPTCHA_SITE_KEY: { ids: ['e1'], id: 'e1', value: 'sk1', type: 'plain' },
      RECAPTCHA_SECRET_KEY: { ids: ['e2'], id: 'e2', value: 'secret', type: 'encrypted' },
      MY_CUSTOM: { ids: ['e3'], id: 'e3', value: 'val', type: 'plain' },
    });
    const res = await request(app).get('/api/landing-pages/v0/site/integrations');
    expect(res.status).toBe(200);
    expect(res.body.recaptcha.siteKey).toBe('sk1');
    expect(res.body.recaptcha.secretKeyIsSet).toBe(true);
    expect(Array.isArray(res.body.custom)).toBe(true);
  });

  it('returns empty custom array when no custom env vars exist', async () => {
    mockResolveSiteForCaller.mockResolvedValue({
      id: 'p1', userId: 'u1', vercelProjectId: 'vp1', status: 'deployed',
      githubRepoUrl: 'https://github.com/o/r',
    });
    mockGetProjectEnvVars.mockResolvedValue({});
    const res = await request(app).get('/api/landing-pages/v0/site/integrations');
    expect(res.status).toBe(200);
    expect(res.body.recaptcha.siteKey).toBe('');
    expect(res.body.recaptcha.secretKeyIsSet).toBe(false);
    expect(res.body.custom).toEqual([]);
  });

  it('returns 500 on unexpected error', async () => {
    mockResolveSiteForCaller.mockRejectedValue(new Error('db failure'));
    const res = await request(app).get('/api/landing-pages/v0/site/integrations');
    expect(res.status).toBe(500);
  });
});

describe('PUT /api/landing-pages/v0/site/integrations', () => {
  beforeEach(() => { jest.clearAllMocks(); });

  it('returns 404 when no site', async () => {
    mockResolveSiteForCaller.mockResolvedValue(null);
    const res = await request(app).put('/api/landing-pages/v0/site/integrations').send({ recaptcha: {}, custom: [] });
    expect(res.status).toBe(404);
  });

  it('saves integrations: calls upsertEnvVar and returns updated payload', async () => {
    mockResolveSiteForCaller.mockResolvedValue({
      id: 'p1', userId: 'u1', vercelProjectId: 'vp1', status: 'deployed',
      githubRepoUrl: 'https://github.com/o/r',
    });
    mockGetProjectEnvVars.mockResolvedValue({});
    mockUpsertEnvVar.mockResolvedValue(undefined);
    mockDeleteEnvVar.mockResolvedValue(undefined);
    mockTriggerDeploy.mockResolvedValue(undefined);
    const res = await request(app).put('/api/landing-pages/v0/site/integrations')
      .send({ recaptcha: { siteKey: 'newsk' }, custom: [{ key: 'FOO', value: 'bar' }] });
    expect(res.status).toBe(200);
    expect(mockUpsertEnvVar).toHaveBeenCalled();
  });

  it('triggers redeployment after saving env vars', async () => {
    mockResolveSiteForCaller.mockResolvedValue({
      id: 'p1', userId: 'u1', vercelProjectId: 'vp1', status: 'deployed',
      githubRepoUrl: 'https://github.com/o/r',
    });
    mockGetProjectEnvVars.mockResolvedValue({});
    mockUpsertEnvVar.mockResolvedValue(undefined);
    mockTriggerDeploy.mockResolvedValue(undefined);
    await request(app).put('/api/landing-pages/v0/site/integrations')
      .send({ recaptcha: { siteKey: 'newsk' } });
    expect(mockTriggerDeploy).toHaveBeenCalledWith('vp1', 'o/r');
  });

  it('returns 500 on unexpected error', async () => {
    mockResolveSiteForCaller.mockRejectedValue(new Error('db failure'));
    const res = await request(app).put('/api/landing-pages/v0/site/integrations')
      .send({ recaptcha: {} });
    expect(res.status).toBe(500);
  });
});

describe('POST /api/landing-pages/v0/site/gtm', () => {
  beforeEach(() => { jest.clearAllMocks(); });

  it('returns 404 when no site', async () => {
    mockResolveSiteForCaller.mockResolvedValue(null);
    const res = await request(app).post('/api/landing-pages/v0/site/gtm').send({ gtmContainerId: 'GTM-ABCD1' });
    expect(res.status).toBe(404);
  });

  it('returns 400 on invalid GTM container ID', async () => {
    mockResolveSiteForCaller.mockResolvedValue({
      id: 'p1', userId: 'u1', vercelProjectId: 'vp1',
      githubRepoUrl: 'https://github.com/o/r', status: 'deployed',
    });
    const res = await request(app).post('/api/landing-pages/v0/site/gtm').send({ gtmContainerId: 'not-valid' });
    expect(res.status).toBe(400);
  });

  it('removes GTM when gtmContainerId is empty string', async () => {
    mockResolveSiteForCaller.mockResolvedValue({
      id: 'p1', userId: 'u1', vercelProjectId: 'vp1',
      githubRepoUrl: 'https://github.com/o/r', status: 'deployed',
    });
    const layoutWithGtm = [
      'export default function Layout() {',
      '  return (',
      '    <html>',
      '      <head>',
      '        {/* Google Tag Manager */}',
      '        <script dangerouslySetInnerHTML={{ __html: `old-gtm` }} />',
      '        {/* End Google Tag Manager */}',
      '      </head>',
      '      <body>',
      '        {/* Google Tag Manager (noscript) */}',
      '        <noscript dangerouslySetInnerHTML={{ __html: `old-noscript` }} />',
      '        {/* End Google Tag Manager (noscript) */}',
      '      </body>',
      '    </html>',
      '  );',
      '}',
    ].join('\n');
    mockAxiosGet.mockResolvedValue({
      data: { sha: 'sha1', content: Buffer.from(layoutWithGtm).toString('base64') },
    });
    mockAxiosPut.mockResolvedValue({ data: {} });
    mockUpdateLandingPageGtm.mockResolvedValue(undefined);
    mockTriggerDeploy.mockResolvedValue(undefined);
    const res = await request(app).post('/api/landing-pages/v0/site/gtm').send({ gtmContainerId: '' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true });
    // Verify DynamoDB was called with empty string (signals removal)
    expect(mockUpdateLandingPageGtm).toHaveBeenCalledWith('p1', 'u1', '');
    // Verify the committed content has no GTM blocks
    const committedContent = Buffer.from(mockAxiosPut.mock.calls[0][1].content, 'base64').toString('utf-8');
    expect(committedContent).not.toContain('Google Tag Manager');
  });

  it('returns 400 when GitHub 404s on layout.tsx', async () => {
    mockResolveSiteForCaller.mockResolvedValue({
      id: 'p1', userId: 'u1', vercelProjectId: 'vp1',
      githubRepoUrl: 'https://github.com/o/r', status: 'deployed',
    });
    mockAxiosGet.mockRejectedValue({ response: { status: 404 } });
    const res = await request(app).post('/api/landing-pages/v0/site/gtm').send({ gtmContainerId: 'GTM-ABCD1' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/app\/layout\.tsx not found/);
  });

  it('happy path → 200', async () => {
    mockResolveSiteForCaller.mockResolvedValue({
      id: 'p1', userId: 'u1', vercelProjectId: 'vp1',
      githubRepoUrl: 'https://github.com/o/r', status: 'deployed',
    });
    // A realistic layout with a real <head>/<body> to insert into. (A bare function body with
    // neither has no anchor for the injection — see the dedicated 422 test below, which pins
    // exactly that case as a real, correct failure rather than a false "success".)
    const realisticLayout = [
      'export default function Layout({ children }: { children: React.ReactNode }) {',
      '  return (',
      '    <html>',
      '      <head></head>',
      '      <body>{children}</body>',
      '    </html>',
      '  );',
      '}',
    ].join('\n');
    mockAxiosGet.mockResolvedValue({
      data: { sha: 'sha1', content: Buffer.from(realisticLayout).toString('base64') },
    });
    mockAxiosPut.mockResolvedValue({ data: {} });
    mockUpdateLandingPageGtm.mockResolvedValue(undefined);
    mockTriggerDeploy.mockResolvedValue(undefined);
    mockListLandingPages.mockResolvedValue([{ id: 'p1', userId: 'u1', siteId: 'p1' }]);
    mockUpdateLandingPageTrackingInstalled.mockResolvedValue(undefined);
    const res = await request(app).post('/api/landing-pages/v0/site/gtm').send({ gtmContainerId: 'GTM-ABCD1' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, gtmContainerId: 'GTM-ABCD1' });
    expect(mockUpdateLandingPageGtm).toHaveBeenCalled();
    expect(mockUpdateLandingPageTrackingInstalled).toHaveBeenCalledWith('p1', true);
  });

  // ENG-334 follow-up (found by Greptile review on PR #964): setting GTM at the site level
  // fixes the live root layout every sibling page inherits — so every sibling just became
  // tracked too, not only the root page's own record. Sync trackingInstalled across all of
  // them so the customer-portal warning badge doesn't stay stuck after the fix already landed.
  it('syncs trackingInstalled to every page sharing the same siteId, not just the root', async () => {
    mockResolveSiteForCaller.mockResolvedValue({
      id: 'p1', userId: 'u1', vercelProjectId: 'vp1',
      githubRepoUrl: 'https://github.com/o/r', status: 'deployed', siteId: 'p1',
    });
    const realisticLayout = [
      'export default function Layout({ children }: { children: React.ReactNode }) {',
      '  return ( <html><head></head><body>{children}</body></html> );',
      '}',
    ].join('\n');
    mockAxiosGet.mockResolvedValue({
      data: { sha: 'sha1', content: Buffer.from(realisticLayout).toString('base64') },
    });
    mockAxiosPut.mockResolvedValue({ data: {} });
    mockUpdateLandingPageGtm.mockResolvedValue(undefined);
    mockTriggerDeploy.mockResolvedValue(undefined);
    mockListLandingPages.mockResolvedValue([
      { id: 'p1', userId: 'u1', siteId: 'p1' },
      { id: 'sub-1', userId: 'u1', siteId: 'p1' },
      { id: 'sub-2', userId: 'u1', siteId: 'p1' },
      { id: 'unrelated', userId: 'u1', siteId: 'unrelated' },
    ]);
    mockUpdateLandingPageTrackingInstalled.mockResolvedValue(undefined);

    const res = await request(app).post('/api/landing-pages/v0/site/gtm').send({ gtmContainerId: 'GTM-ABCD1' });

    expect(res.status).toBe(200);
    expect(mockUpdateLandingPageTrackingInstalled).toHaveBeenCalledWith('p1', true);
    expect(mockUpdateLandingPageTrackingInstalled).toHaveBeenCalledWith('sub-1', true);
    expect(mockUpdateLandingPageTrackingInstalled).toHaveBeenCalledWith('sub-2', true);
    expect(mockUpdateLandingPageTrackingInstalled).not.toHaveBeenCalledWith('unrelated', expect.anything());
    expect(mockUpdateLandingPageTrackingInstalled).toHaveBeenCalledTimes(3);
  });

  // ENG-334 hardening: a layout with neither <head> nor <body> has no anchor for the
  // injection to insert into. This used to silently report success (the exact bug the
  // verification guard exists to catch); it must now fail loud with a clear, non-technical
  // customer-facing message instead of a bare function body with no leg to plant that.
  it('422s with a plain-language message when the layout has no <head> or <body> to insert into', async () => {
    mockResolveSiteForCaller.mockResolvedValue({
      id: 'p1', userId: 'u1', vercelProjectId: 'vp1',
      githubRepoUrl: 'https://github.com/o/r', status: 'deployed',
    });
    mockAxiosGet.mockResolvedValue({
      data: { sha: 'sha1', content: Buffer.from('export default function(){return null}').toString('base64') },
    });
    const res = await request(app).post('/api/landing-pages/v0/site/gtm').send({ gtmContainerId: 'GTM-ABCD1' });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe(
      "We couldn't add tracking to this page automatically. Try regenerating the page, or contact support if this keeps happening.",
    );
    expect(mockAxiosPut).not.toHaveBeenCalled();
    expect(mockUpdateLandingPageGtm).not.toHaveBeenCalled();
  });
});

// ENG-2840: a save writes only what differs, refuses what cannot be a reCAPTCHA key, and keeps credentials out of the log.
describe('PUT /api/landing-pages/v0/site/integrations — what a save writes', () => {
  const site = { id: 'p1', userId: 'u1', vercelProjectId: 'vp1', status: 'deployed', githubRepoUrl: 'https://github.com/o/r' };
  const entry = (value: string, type = 'plain', ids = ['env_1']) => ({ ids, id: ids[0], value, type });
  const stored = {
    NEXT_PUBLIC_RECAPTCHA_SITE_KEY: entry('stored-site-key', 'plain', ['env_site']),
    PLAIN: entry('as-listed'),
    SECRET: entry('listed-for-a-secret', 'encrypted', ['env_2']),
    SENSITIVE: entry('', 'sensitive', ['env_3']),
  };
  const listed = [
    { key: 'PLAIN', value: 'as-listed', secret: false, id: 'env_1' },
    { key: 'SECRET', value: 'listed-for-a-secret', secret: true, id: 'env_2' },
    { key: 'SENSITIVE', value: '', secret: false, id: 'env_3' },
  ];
  const save = (body: any) => request(app).put('/api/landing-pages/v0/site/integrations').send(body);
  const expectNothingWritten = () => {
    expect(mockUpsertEnvVar).not.toHaveBeenCalled();
    expect(mockDeleteEnvVar).not.toHaveBeenCalled();
    expect(mockTriggerDeploy).not.toHaveBeenCalled();
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockResolveSiteForCaller.mockResolvedValue(site);
    mockGetProjectEnvVars.mockResolvedValue(stored);
    mockUpsertEnvVar.mockResolvedValue('env_new');
    mockDeleteEnvVar.mockResolvedValue(undefined);
    mockTriggerDeploy.mockResolvedValue(undefined);
  });

  it('writes nothing when every value comes back as listed, and still redeploys so a failed one can be retried', async () => {
    const res = await save({ recaptcha: { siteKey: 'stored-site-key' }, custom: listed });

    expect(res.status).toBe(200);
    expect(mockUpsertEnvVar).not.toHaveBeenCalled();
    expect(mockDeleteEnvVar).not.toHaveBeenCalled();
    expect(mockTriggerDeploy).toHaveBeenCalledTimes(1);
  });

  it('does not redeploy for a save that names nothing', async () => {
    await save({ custom: [] });

    expectNothingWritten();
  });

  it('writes only the variable that changed', async () => {
    const res = await save({ custom: [{ ...listed[0], value: 'changed' }, listed[1], listed[2], { key: 'NEW', value: 'n' }] });

    expect(res.status).toBe(200);
    expect(mockUpsertEnvVar.mock.calls.map((c) => [c[1], c[2], c[5]])).toEqual([['PLAIN', 'changed', 'plain'], ['NEW', 'n', 'plain']]);
    expect(mockTriggerDeploy).toHaveBeenCalledTimes(1);
  });

  it('rewrites a variable whose value is the same but is no longer secret', async () => {
    await save({ custom: [{ ...listed[1], secret: false }] });

    expect(mockUpsertEnvVar).toHaveBeenCalledWith('vp1', 'SECRET', 'listed-for-a-secret', expect.any(Array), ['env_2'], 'plain');
  });

  it('removes one it is asked to remove', async () => {
    await save({ custom: [{ ...listed[0], _delete: true }] });

    expect(mockDeleteEnvVar).toHaveBeenCalledWith('vp1', 'env_1');
    expect(mockTriggerDeploy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an email address as the site key', { siteKey: 'someone@example.com' }],
    ['a value with spaces as the secret key', { secretKey: 'correct horse battery' }],
    ['blank space', { siteKey: '   ' }],
    ['a value that is not text', { secretKey: 12345 }],
    ['a good site key beside a bad secret', { siteKey: 'a-new-key', secretKey: 'p@ss' }],
  ])('refuses %s and writes nothing', async (_label, recaptcha) => {
    const res = await save({ recaptcha, custom: [{ key: 'NEW', value: 'n' }] });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('reCAPTCHA keys use only letters');
    expectNothingWritten();
  });

  it('does not block a save over a stored value that is already wrong and comes back unchanged', async () => {
    mockGetProjectEnvVars.mockResolvedValue({ NEXT_PUBLIC_RECAPTCHA_SITE_KEY: entry('someone@example.com', 'plain', ['env_site']) });

    const res = await save({ recaptcha: { siteKey: 'someone@example.com' }, custom: [{ key: 'NEW', value: 'n' }] });

    expect(res.status).toBe(200);
    expect(mockUpsertEnvVar.mock.calls.map((c) => c[1])).toEqual(['NEW']);
    expect(mockDeleteEnvVar).not.toHaveBeenCalled();
  });

  it('stores a typed key without the spaces around it, and "" still removes', async () => {
    await save({ recaptcha: { siteKey: '', secretKey: '  6LeSecret_key-1  ' } });

    expect(mockDeleteEnvVar).toHaveBeenCalledWith('vp1', 'env_site');
    expect(mockUpsertEnvVar).toHaveBeenCalledWith('vp1', 'RECAPTCHA_SECRET_KEY', '6LeSecret_key-1', expect.any(Array), undefined, 'encrypted');
  });

  it('logs neither the token nor the value when Vercel refuses a write', async () => {
    const failure = Object.assign(new Error('Request failed with status code 400'), {
      config: { headers: { Authorization: 'Bearer team-token-marker' }, data: '{"value":"value-marker"}' },
      response: { status: 400, data: { error: { code: 'ENV_CONFLICT', message: 'that name is already taken' } } },
    });
    mockUpsertEnvVar.mockRejectedValue(failure);
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});

    const res = await save({ custom: [{ key: 'NEW', value: 'value-marker' }] });

    expect(res.status).toBe(500);
    const written = log.mock.calls.map((c) => require('util').format(...c)).join('\n');
    log.mockRestore();
    expect(written).toContain('status code 400');
    expect(written).toContain('(ENV_CONFLICT)');
    expect(written).toContain('that name is already taken');
    expect(written).not.toContain('team-token-marker');
    expect(written).not.toContain('value-marker');
  });
});
