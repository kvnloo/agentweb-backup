const mockScan = jest.fn();
const mockSweep = jest.fn();
jest.mock('../services/db', () => ({ userDb: { scanWithFilter: (...a: any[]) => mockScan(...a) } }));
jest.mock('../services/gmailService', () => ({ gmailService: { name: 'gmail' } }));
jest.mock('../services/gmailBounceSweep', () => ({ sweepGmailBounces: (...a: any[]) => mockSweep(...a) }));
jest.mock('../services/evaluationPolicy', () => ({ isEvaluationUser: (id: string) => id.startsWith('eval-') }));

import { runGmailBounceMonitor, GMAIL_BOUNCE_WINDOW_MS } from '../cron/gmailBounceMonitorCron';

const gmail = (id: string, scopes: string[] = ['gmail.send', 'gmail.readonly'], extra: Record<string, unknown> = {}) => ({ platform: 'gmail', account_id: id, config: { granted_scopes: scopes, ...extra } });

beforeEach(() => {
  jest.resetAllMocks();
  mockSweep.mockResolvedValue({ scanned: 1, ours: 1, flagged: 1, ignored: 0, failed: 0 });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('runGmailBounceMonitor', () => {
  it('sweeps only connected Gmail accounts that can read mail, skipping reconnect-needed accounts and evaluation users', async () => {
    mockScan.mockResolvedValue([
      { userId: 'u1', connected_accounts: [gmail('a@x.com'), gmail('send-only@x.com', ['gmail.send']), gmail('stale@x.com', ['gmail.readonly'], { needs_reconnect: true }), { platform: 'outlook', account_id: 'o@x.com', config: {} }] },
      { userId: 'eval-1', connected_accounts: [gmail('e@x.com')] },
      { userId: 'u2', connected_accounts: [gmail('b@x.com', ['https://www.googleapis.com/auth/gmail.modify'])] },
      { userId: 'u3' },
    ]);
    const now = new Date('2026-12-17T01:00:00Z');
    const summary = await runGmailBounceMonitor(now);
    expect(mockSweep).toHaveBeenCalledTimes(2);
    expect(mockSweep.mock.calls.map((c) => [c[0], c[1]])).toEqual([['u1', 'a@x.com'], ['u2', 'b@x.com']]);
    expect(mockSweep.mock.calls[0][3].after).toEqual(new Date(now.getTime() - GMAIL_BOUNCE_WINDOW_MS));
    expect(summary).toMatchObject({ accounts: 2, scanned: 2, ours: 2, flagged: 2, failed: 0 });
  });

  it('one failing account does not stop the others', async () => {
    mockScan.mockResolvedValue([{ userId: 'u1', connected_accounts: [gmail('a@x.com'), gmail('b@x.com')] }]);
    mockSweep.mockRejectedValueOnce(new Error('403')).mockResolvedValueOnce({ scanned: 1, ours: 0, flagged: 0, ignored: 1, failed: 0 });
    expect(await runGmailBounceMonitor()).toMatchObject({ accounts: 2, scanned: 1, failed: 1 });
  });

  it('a mailbox whose Gmail call never returns is given up after the limit, so the next mailbox is still read and the monitor is not stuck', async () => {
    jest.useFakeTimers();
    try {
      mockScan.mockResolvedValue([{ userId: 'u9', connected_accounts: [gmail('hung@x.com'), gmail('ok@x.com')] }]);
      mockSweep.mockImplementationOnce(() => new Promise(() => {})).mockResolvedValueOnce({ scanned: 1, ours: 0, flagged: 0, ignored: 1, failed: 0 });
      const run = runGmailBounceMonitor();
      await jest.advanceTimersByTimeAsync(3 * 60 * 1000 + 1000);
      expect(await run).toMatchObject({ accounts: 2, scanned: 1, failed: 1 });
      expect(await runGmailBounceMonitor()).toMatchObject({ accounts: 2, failed: 0 }); // the next run is not blocked by the hung one...
      expect(mockSweep.mock.calls.map((c) => c[1])).toEqual(['hung@x.com', 'ok@x.com', 'ok@x.com']); // ...and the hung mailbox is not swept again while its first sweep is still running
    } finally {
      jest.useRealTimers();
    }
  });

  it('a failed enumeration of users returns an empty summary instead of throwing', async () => {
    mockScan.mockRejectedValue(new Error('dynamo down'));
    expect(await runGmailBounceMonitor()).toEqual({ accounts: 0, scanned: 0, ours: 0, flagged: 0, failed: 0 });
  });

  it('a run that starts while the previous one is still going does nothing (a slow mailbox cannot make runs pile up)', async () => {
    mockScan.mockResolvedValue([{ userId: 'u1', connected_accounts: [gmail('a@x.com')] }]);
    let release: (v: unknown) => void = () => {};
    mockSweep.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const first = runGmailBounceMonitor();
    await new Promise((r) => setImmediate(r));
    expect(await runGmailBounceMonitor()).toEqual({ accounts: 0, scanned: 0, ours: 0, flagged: 0, failed: 0 });
    release({ scanned: 0, ours: 0, flagged: 0, ignored: 0, failed: 0 });
    await first;
    expect(mockSweep).toHaveBeenCalledTimes(1);
  });
});

