const mockScan = jest.fn();
const mockSweep = jest.fn();
const mockOptOutSweep = jest.fn();
const mockMode = jest.fn();
jest.mock('../services/db', () => ({ userDb: { scanWithFilter: (...a: any[]) => mockScan(...a) } }));
jest.mock('../services/gmailService', () => ({ gmailService: { name: 'gmail' } }));
jest.mock('../services/gmailBounceSweep', () => ({ sweepGmailBounces: (...a: any[]) => mockSweep(...a) }));
jest.mock('../services/gmailOptOutSweep', () => ({ sweepGmailOptOuts: (...a: any[]) => mockOptOutSweep(...a) }));
const mockStopMode = jest.fn();
const mockStopModeFor = jest.fn();
const mockListed = jest.fn();
jest.mock('../services/replyOptOutMode', () => ({ getReplyOptOutMode: () => mockMode(), getReplyStopMode: () => mockStopMode(), getReplyStopModeForUsers: (ids: string[]) => mockStopModeFor(ids), markScopesListed: () => mockListed(), ReplyStopScopesUnreadableError: class ReplyStopScopesUnreadableError extends Error {} }));
const mockCronEnabled = jest.fn();
jest.mock('../utils/instanceState', () => ({ isCronEnabled: () => mockCronEnabled() }));
jest.mock('../services/evaluationPolicy', () => ({ isEvaluationUser: (id: string) => id.startsWith('eval-') }));

import { runGmailBounceMonitor, GMAIL_BOUNCE_WINDOW_MS, REPLY_CATCH_UP_MS } from '../cron/gmailBounceMonitorCron';
import { ReplyStopScopesUnreadableError } from '../services/replyOptOutMode';

const gmail = (id: string, scopes: string[] = ['gmail.send', 'gmail.readonly'], extra: Record<string, unknown> = {}) => ({ platform: 'gmail', account_id: id, config: { granted_scopes: scopes, ...extra } });

beforeEach(() => {
  jest.resetAllMocks();
  mockCronEnabled.mockReturnValue(true);
  mockSweep.mockResolvedValue({ scanned: 1, ours: 1, flagged: 1, ignored: 0, failed: 0 });
  mockMode.mockResolvedValue('off');
  mockStopMode.mockResolvedValue('off');
  mockStopModeFor.mockImplementation(() => mockStopMode()); // CAN: nothing listed unless a test lists a scope
  mockListed.mockResolvedValue(false);
  mockOptOutSweep.mockResolvedValue({ scanned: 3, replies: 2, optOuts: 1, unclear: 1, flagged: 0, failed: 0 });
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


describe('the opt-out pass of the same run', () => {
  const two = [{ userId: 'u1', connected_accounts: [gmail('a@x.com'), gmail('b@x.com')] }];
  const BOUNCE_RESULT = { accounts: 2, scanned: 2, ours: 2, flagged: 2, failed: 0 };
  beforeEach(() => mockScan.mockResolvedValue(two));

  it('does not run when the mode is off', async () => {
    expect(await runGmailBounceMonitor()).toEqual(BOUNCE_RESULT);
    expect(mockOptOutSweep).not.toHaveBeenCalled();
  });

  it('reads every mailbox after all the bounce sweeps, with the mode, and logs counts without an address', async () => {
    mockMode.mockResolvedValue('detect');
    const order: string[] = [];
    mockSweep.mockImplementation(async (_u: string, a: string) => { order.push(`bounce ${a}`); return { scanned: 1, ours: 1, flagged: 1, ignored: 0, failed: 0 }; });
    mockOptOutSweep.mockImplementation(async (_u: string, a: string) => { order.push(`reply ${a}`); return { scanned: 3, replies: 2, optOuts: 1, unclear: 1, flagged: 0, failed: 0 }; });
    expect(await runGmailBounceMonitor()).toEqual(BOUNCE_RESULT);
    expect(order).toEqual(['bounce a@x.com', 'bounce b@x.com', 'reply a@x.com', 'reply b@x.com']);
    expect(mockOptOutSweep.mock.calls[0][3]).toMatchObject({ mode: 'detect' });
    const line = (console.log as jest.Mock).mock.calls.map((c) => String(c[0])).find((l) => l.includes('Opt-out'));
    expect(line).toContain('(detect) — scanned=6 replies=4 optOuts=2 unclear=2 flagged=0 failed=0');
    expect(line).not.toContain('@');
  });

  it('a failure in it (the mode, one mailbox) changes nothing for the bounces, and the next mailbox is still read', async () => {
    mockMode.mockRejectedValueOnce(new Error('x'));
    expect(await runGmailBounceMonitor()).toEqual(BOUNCE_RESULT);
    mockMode.mockResolvedValue('mark');
    mockOptOutSweep.mockRejectedValueOnce(new Error('403 a@x.com'));
    expect(await runGmailBounceMonitor()).toEqual(BOUNCE_RESULT);
    expect(mockOptOutSweep).toHaveBeenCalledTimes(2);
    expect((console.error as jest.Mock).mock.calls.flat().join(' ')).not.toContain('a@x.com');
  });

  it('a switch to off during a pass stops it before the next mailbox', async () => {
    mockMode.mockResolvedValueOnce('mark').mockResolvedValueOnce('mark').mockResolvedValue('off');
    await runGmailBounceMonitor();
    expect(mockOptOutSweep.mock.calls.map((c) => c[1])).toEqual(['a@x.com']);
  });

  it('begins no mailbox once the server is shutting down', async () => {
    mockMode.mockResolvedValue('mark');
    mockCronEnabled.mockReturnValueOnce(false);
    expect(await runGmailBounceMonitor()).toEqual(BOUNCE_RESULT);
    expect(mockOptOutSweep).not.toHaveBeenCalled();
  });

  it('a mailbox whose notices could not be read is left out of it', async () => {
    mockMode.mockResolvedValue('mark');
    mockSweep.mockRejectedValueOnce(new Error('403'));
    await runGmailBounceMonitor();
    expect(mockOptOutSweep.mock.calls.map((c) => c[1])).toEqual(['b@x.com']);
  });

  it('while a slow opt-out pass is still running, the next run sweeps the bounces and begins no second opt-out pass', async () => {
    mockMode.mockResolvedValue('mark');
    let release: (v: unknown) => void = () => {};
    mockOptOutSweep.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const first = runGmailBounceMonitor();
    await new Promise((r) => setImmediate(r));
    expect(mockOptOutSweep).toHaveBeenCalledTimes(1);
    expect(await runGmailBounceMonitor()).toEqual(BOUNCE_RESULT);
    expect(mockOptOutSweep).toHaveBeenCalledTimes(1);
    release({ scanned: 0, replies: 0, optOuts: 0, unclear: 0, flagged: 0, failed: 0 });
    await first;
  });
});

describe('replies to outreach in the same pass', () => {
  const HOUR = 60 * 60 * 1000;
  const at = (h: number) => new Date(Date.parse('2026-12-18T00:00:00Z') + h * HOUR);
  const box = (id: string) => mockScan.mockResolvedValue([{ userId: 'u7', connected_accounts: [gmail(id)] }]);
  const windowOf = (call: number) => (mockOptOutSweep.mock.calls[call][3].after as Date).getTime();
  const RESULT = { scanned: 1, replies: 1, optOuts: 0, unclear: 0, flagged: 0, failed: 0, outreachReplies: 1, stops: 0, notInterested: 1, stopped: 2, complete: true };

  it('runs when only that setting is on; an unreadable setting marks nobody', async () => {
    box('m1@x.com');
    mockOptOutSweep.mockResolvedValue(RESULT);
    mockStopMode.mockResolvedValue('unknown');
    await runGmailBounceMonitor(at(0));
    expect(mockOptOutSweep).not.toHaveBeenCalled();
    mockStopMode.mockResolvedValue('detect');
    await runGmailBounceMonitor(at(0));
    expect(mockOptOutSweep.mock.calls[0][3]).toMatchObject({ mode: 'off', stopMode: 'detect' });
    expect(windowOf(0)).toBe(at(0).getTime() - GMAIL_BOUNCE_WINDOW_MS); // detect reads no further back than before
    const line = (console.log as jest.Mock).mock.calls.map((c) => String(c[0])).find((l) => l.includes('Replies to outreach'));
    expect(line).toContain('(detect) — replies=1 stops=0 notInterested=1 stopped=2');
    expect(line).not.toContain('@');
  });

  it('mark: reads back three days at first, then the usual window, and back to the last complete reading after a gap (a disconnected mailbox, a reader that was down)', async () => {
    box('m2@x.com');
    mockStopMode.mockResolvedValue('mark');
    mockOptOutSweep.mockResolvedValueOnce({ ...RESULT, complete: false }).mockResolvedValue(RESULT);
    for (const h of [0, 1, 2, 30, 300]) await runGmailBounceMonitor(at(h));
    expect([0, 1, 2, 3, 4].map(windowOf)).toEqual([at(0).getTime() - REPLY_CATCH_UP_MS, at(1).getTime() - REPLY_CATCH_UP_MS, at(2).getTime() - GMAIL_BOUNCE_WINDOW_MS, at(2).getTime(), at(300).getTime() - REPLY_CATCH_UP_MS]);
  });
});


describe('ENG-3401 CAN: reply_stops_outreach_mark_scopes (temporary fitting)', () => {
  const RESULT = { scanned: 1, replies: 1, optOuts: 0, unclear: 0, flagged: 0, failed: 0, outreachReplies: 0, stops: 0, notInterested: 0, stopped: 0, complete: true };
  beforeEach(() => {
    mockScan.mockResolvedValue([{ userId: 'listed', connected_accounts: [gmail('a@x.com')] }, { userId: 'other', connected_accounts: [gmail('b@x.com')] }]);
    mockOptOutSweep.mockResolvedValue(RESULT);
  });

  it('both global settings off and a scope listed: only the listed owner\'s mailbox is read, as mark (with the catch-up window); the other is skipped, not the end of the pass', async () => {
    mockListed.mockResolvedValue(true);
    mockStopModeFor.mockImplementation(async (ids: string[]) => (ids[0] === 'listed' ? 'mark' : 'off'));
    const now = new Date('2026-12-17T01:00:00Z');
    await runGmailBounceMonitor(now);
    expect(mockOptOutSweep.mock.calls.map((c) => [c[0], c[3].stopMode])).toEqual([['listed', 'mark']]);
    expect((mockOptOutSweep.mock.calls[0][3].after as Date).getTime()).toBe(now.getTime() - REPLY_CATCH_UP_MS);
    expect(mockStopModeFor).toHaveBeenCalledWith(['listed']);
    expect(mockStopModeFor).toHaveBeenCalledWith(['other']);
  });

  it('global detect and a scope listed: each owner gets their own stop mode (listed mark, others detect)', async () => {
    mockListed.mockResolvedValue(true);
    mockMode.mockResolvedValue('detect');
    mockStopMode.mockResolvedValue('detect');
    mockStopModeFor.mockImplementation(async (ids: string[]) => (ids[0] === 'listed' ? 'mark' : 'detect'));
    await runGmailBounceMonitor(new Date('2026-12-17T01:00:00Z'));
    expect(mockOptOutSweep.mock.calls.map((c) => [c[0], c[3].stopMode])).toEqual([['listed', 'mark'], ['other', 'detect']]);
  });

  it('nothing listed, both settings off: no reply pass at all, as before', async () => {
    await runGmailBounceMonitor(new Date('2026-12-17T01:00:00Z'));
    expect(mockOptOutSweep).not.toHaveBeenCalled();
  });

  it('r1 B1: a scope is listed and one owner\'s scopes cannot be read: that mailbox is left for the next run (not read, nothing marked seen, counted as failed); the other mailboxes are still read', async () => {
    mockListed.mockResolvedValue(true);
    mockMode.mockResolvedValue('detect');
    mockStopMode.mockResolvedValue('detect');
    mockStopModeFor.mockImplementation(async (ids: string[]) => { if (ids[0] === 'listed') throw new ReplyStopScopesUnreadableError(); return 'detect'; });
    await runGmailBounceMonitor(new Date('2026-12-17T01:00:00Z'));
    expect(mockOptOutSweep.mock.calls.map((c) => [c[0], c[3].stopMode])).toEqual([['other', 'detect']]);
    expect((console.log as jest.Mock).mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/failed=1/);
    mockOptOutSweep.mockClear();
    mockStopModeFor.mockImplementation(async (ids: string[]) => (ids[0] === 'listed' ? 'mark' : 'detect')); // readable again: the next run reads it (catch-up window)
    await runGmailBounceMonitor(new Date('2026-12-17T01:05:00Z'));
    expect(mockOptOutSweep.mock.calls.map((c) => [c[0], c[3].stopMode])).toEqual([['listed', 'mark'], ['other', 'detect']]);
  });

  it('r1 B1: any other failure of the read still ends the pass, as before', async () => {
    mockListed.mockResolvedValue(true);
    mockMode.mockResolvedValue('detect');
    mockStopModeFor.mockRejectedValue(new Error('boom'));
    await runGmailBounceMonitor(new Date('2026-12-17T01:00:00Z'));
    expect(mockOptOutSweep).not.toHaveBeenCalled();
  });

  it('a listed owner whose scoped mode is unknown (list unreadable after listing them) is read as off, like the global unknown', async () => {
    mockListed.mockResolvedValue(true);
    mockMode.mockResolvedValue('detect');
    mockStopModeFor.mockImplementation(async (ids: string[]) => (ids[0] === 'listed' ? 'unknown' : 'detect'));
    await runGmailBounceMonitor(new Date('2026-12-17T01:00:00Z'));
    expect(mockOptOutSweep.mock.calls.map((c) => [c[0], c[3].stopMode])).toEqual([['listed', 'off'], ['other', 'detect']]);
  });
});
