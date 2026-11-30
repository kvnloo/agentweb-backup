/**
 * Per-video AI disclosure reaches YouTube.
 *
 * content-factory persists the disclosure on each approved job at
 * `job.json` → `ai_disclosure.contains_synthetic_media` and maps it to YouTube's
 * `status.containsSyntheticMedia` (posting/targets.toml). The factory hands the
 * job's `ai_disclosure` block to AgentWeb unchanged; these tests pin what then
 * leaves AgentWeb for YouTube.
 *
 * The seam is the outbound request itself: the real AgentModeService hand-off, the
 * real adapter registry and the real YouTubeAdapter run, and only the HTTP client and
 * the account store are stubbed. Nothing talks to a real account.
 */

jest.mock('unipile-node-sdk', () => ({
  UnipileClient: jest.fn().mockImplementation(() => ({})),
}), { virtual: true });

jest.mock('../services/connectedAccountsDb', () => ({
  getAccountsByUserId: jest.fn(),
  getAccountsByUserIdIncludingOrgShared: jest.fn(),
  getAccountsWithOwnerIncludingOrgShared: jest.fn(),
  getAccountById: jest.fn(),
  getAccountByIdConsistent: jest.fn(),
  isTokenValid: jest.fn(),
  updateAccountTokens: jest.fn(),
  SOCIAL_POSTING_PLATFORMS: ['twitter', 'linkedin', 'instagram', 'youtube'],
}));
jest.mock('../config/integrations', () => ({
  ...jest.requireActual('../config/integrations'),
  getYouTubeConfig: jest.fn().mockResolvedValue({}),
}));
jest.mock('axios');

import axios from 'axios';
import { AgentModeService } from '../services/agentModeService';
import { getAccountsWithOwnerIncludingOrgShared } from '../services/connectedAccountsDb';

const mockedAxios = axios as jest.Mocked<typeof axios>;
const mockAccounts = getAccountsWithOwnerIncludingOrgShared as jest.MockedFunction<
  typeof getAccountsWithOwnerIncludingOrgShared
>;

const YT_VIDEOS = 'https://www.googleapis.com/youtube/v3/videos';
const YT_UPLOAD = 'https://www.googleapis.com/upload/youtube/v3/videos';

const channel = {
  account_id: 'UC-factory',
  account_name: 'Factory channel',
  platform: 'youtube',
  userId: 'owner-1',
  config: { account_type: 'channel', channel_id: 'UC-factory', access_token: 'tok' },
};

/** A job.json as `cf approve` leaves it (only the fields the hand-off reads). */
const approvedJob = (containsSyntheticMedia: unknown) => JSON.parse(JSON.stringify({
  id: 'loopchoir-2026-11-30-a',
  state: 'approved',
  artifact_sha256: 'ab'.repeat(32),
  ai_disclosure: { contains_synthetic_media: containsSyntheticMedia },
}));

describe('YouTube upload carries the per-video synthetic media disclosure', () => {
  let service: AgentModeService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new AgentModeService();
    mockAccounts.mockResolvedValue([channel] as never);
    mockedAxios.get.mockResolvedValue({ data: new ArrayBuffer(8) });
    mockedAxios.post.mockResolvedValue({ data: { id: 'vid-1' } });
    mockedAxios.put.mockResolvedValue({ data: { id: 'vid-1' } });
  });

  type Recheck = () => Promise<{ success: false; error: string } | null>;
  const publish = (aiDisclosure: unknown, assertStillAuthorized?: Recheck) =>
    service.postOnConnectedAccount(
      'owner-1', 'UC-factory', 'Loop Choir #1', ['https://media.example/loop.mp4'], undefined,
      assertStillAuthorized ? { assertPublishStillAuthorized: assertStillAuthorized } : undefined,
      aiDisclosure,
    );

  /** The single videos.update request that sets the finished video's status. */
  const videosUpdate = () => {
    expect(mockedAxios.put).toHaveBeenCalledTimes(1);
    const [url, body, config] = mockedAxios.put.mock.calls[0] as [string, { id: string; status: Record<string, unknown> }, { params: unknown }];
    expect(url).toBe(YT_VIDEOS);
    expect(config.params).toEqual({ part: 'snippet,status' });
    return body;
  };

  it.each([true, false])('sends containsSyntheticMedia=%s from the approved job', async (value) => {
    const result = await publish(approvedJob(value).ai_disclosure);

    expect(result.success).toBe(true);
    expect(mockedAxios.post.mock.calls[0][0]).toBe(YT_UPLOAD);
    expect(videosUpdate()).toMatchObject({
      id: 'vid-1',
      status: { privacyStatus: 'public', containsSyntheticMedia: value },
    });
    expect(videosUpdate().status).toStrictEqual({ privacyStatus: 'public', containsSyntheticMedia: value });
  });

  it('leaves the status untouched when no disclosure is handed over', async () => {
    const result = await publish(undefined);

    expect(result.success).toBe(true);
    expect(videosUpdate().status).toStrictEqual({ privacyStatus: 'public' });
  });

  it.each([
    ['a string', 'true'],
    ['null', null],
    ['a missing field', '__missing__'],
  ])('refuses to upload when the disclosure is %s', async (_label, value) => {
    const disclosure = value === '__missing__' ? {} : approvedJob(value).ai_disclosure;
    const result = await publish(disclosure);

    expect(result.success).toBe(false);
    expect(result.message).toMatch(/contains_synthetic_media/);
    expect(mockedAxios.get).not.toHaveBeenCalled();
    expect(mockedAxios.post).not.toHaveBeenCalled();
    expect(mockedAxios.put).not.toHaveBeenCalled();
  });

  it('keeps the disclosure when consent is withdrawn mid-upload and the video is pinned private', async () => {
    let uploaded = false;
    mockedAxios.post.mockImplementation(async () => { uploaded = true; return { data: { id: 'vid-1' } }; });
    const assertStillAuthorized: Recheck = jest.fn(async () => (uploaded ? { success: false as const, error: 'consent withdrawn' } : null));

    const result = await publish(approvedJob(true).ai_disclosure, assertStillAuthorized);

    expect(result.success).toBe(false);
    expect(videosUpdate().status).toStrictEqual({ privacyStatus: 'private', containsSyntheticMedia: true });
  });

  it('still uploads nothing when consent is withdrawn before the upload', async () => {
    const result = await publish(approvedJob(false).ai_disclosure, async () => ({ success: false as const, error: 'consent withdrawn' }));

    expect(result.success).toBe(false);
    expect(mockedAxios.post).not.toHaveBeenCalled();
    expect(mockedAxios.put).not.toHaveBeenCalled();
  });
});
