/**
 * ENG-3571: a Meta video that is not ready carries the instruction from its own message as next_step, not the shared
 * "re-read the object" step for UNCONFIRMED / MISMATCH results (ENG-3565).
 */
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../mcp/zomaOnboarding', () => ({
  ZomaNotReadyError: class ZomaNotReadyError extends Error {},
  assertZomaWriteReady: jest.fn(),
  adsManagementScopeState: () => 'granted',
  metaConnectionIsUsable: () => true,
  runZomaTool: jest.fn(),
}));

import { executeMetaToolkitCreative, type MetaToolkitCreativeDeps } from '../mcp/metaToolkitCreatives';
import { zomaNextStep } from '../mcp/zomaNextStep';

const ACCOUNT = '123456';
const RECHECK = 'Do not create the creative yet. Re-check with AD_CREATIVE UPLOAD_VIDEO and params.video_id = "998877" (no video_url) in a minute.';
const REUPLOAD = 'Check the file (MP4/MOV, H.264) and upload it again.';

function upload(params: Record<string, unknown>, status: { status: string; error?: string; thumbnail_url?: string }) {
  const deps = {
    assertReady: jest.fn().mockResolvedValue(undefined),
    listAccounts: jest.fn().mockResolvedValue([
      { platform: 'meta', account_id: ACCOUNT, config: { account_type: 'ad_account', access_token: 't', ad_account_id: ACCOUNT, scope: 'granted' } },
    ]),
    bucket: () => 'bucket',
    presignPut: jest.fn(),
    presignGet: jest.fn(),
    headObject: jest.fn(),
    resolveHost: jest.fn().mockResolvedValue(['104.18.1.1']),
    probeUrl: jest.fn(async (url: string) => ({ finalUrl: url, status: 200, contentType: '' })),
    uploadVideo: jest.fn().mockResolvedValue({ success: true, video: { id: '998877' } }),
    videoStatus: jest.fn().mockResolvedValue(status),
    sleep: jest.fn().mockResolvedValue(undefined),
    now: () => 1_700_000_000_000,
    videoWaitMs: 0,
  } as unknown as MetaToolkitCreativeDeps;
  return executeMetaToolkitCreative('user-1', { entity_type: 'AD_CREATIVE', action: 'UPLOAD_VIDEO', account_id: ACCOUNT, params }, deps) as Promise<any>;
}

describe.each([
  ['a new upload', { video_url: 'https://cdn.higgsfield.ai/v.mp4' }],
  ['a re-check', { video_id: '998877' }],
])('ENG-3571 %s', (_label, params) => {
  it('still processing: re-check with the video id', async () => {
    const result = await upload(params, { status: 'processing' });
    expect(result).toMatchObject({
      success: false,
      verification: 'UNCONFIRMED',
      message: `Video 998877 is uploaded but Meta is still processing it. ${RECHECK}`,
      next_step: RECHECK,
    });
    expect(zomaNextStep('call_meta_marketing_api', {}, result)).toBeNull(); // the result's own step is the only one
  });

  it('could not be processed: check the file and upload it again', async () => {
    const result = await upload(params, { status: 'error', error: 'bad codec' });
    expect(result).toMatchObject({
      success: false,
      verification: 'MISMATCH',
      message: `Meta could not process video 998877: bad codec. ${REUPLOAD}`,
      next_step: REUPLOAD,
    });
    expect(zomaNextStep('call_meta_marketing_api', {}, result)).toBeNull();
  });

  it('ready: no next_step of its own', async () => {
    const result = await upload(params, { status: 'ready', thumbnail_url: 'https://scontent/t.jpg' });
    expect(result).toMatchObject({ success: true, verification: 'CONFIRMED' });
    expect(result).not.toHaveProperty('next_step');
  });
});
