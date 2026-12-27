/** ENG-3401: an agent's LinkedIn send to a CRM lead is refused when the lead is do-not-contact or replied to our outreach (outreachStop.linkedInLeadRefusal). */
// ENG-3401: the account-level outreach pause is off here (it is tested in services/__tests__/outreachPause*.test.ts).
jest.mock('../../../services/outreachPause', () => ({ ...jest.requireActual('../../../services/outreachPause'), assertOutreachNotPaused: jest.fn(async () => undefined), outreachPauseRefusal: jest.fn(async () => null), carryOrgPauseToMembers: jest.fn(async () => []) }));
jest.mock('../../../services/db', () => ({ crmDb: { getLeadListById: jest.fn(async () => ({ listId: 'l1', userId: 'u1' })) }, userDb: {}, orgDb: {} }));
const mockRefusal = jest.fn();
jest.mock('../../../services/outreachStop', () => ({ linkedInLeadRefusal: (...a: any[]) => mockRefusal(...a) }));
import { linkedinOutreach } from '../linkedin';

const REFUSED = { success: false, blocked: true, reason: 'replied', error: 'Not sent: this person replied to one of your outreach emails' };
beforeEach(() => { mockRefusal.mockReset(); jest.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

it.each(['send-invite', 'send_message', 'send-inmail'])('%s to a stopped lead is refused before any account is touched', async (action) => {
  mockRefusal.mockResolvedValue(REFUSED);
  expect(await linkedinOutreach(jest.fn() as any, 'u1', { action, list_id: 'l1', lead_id: 'a', account_id: 'acc', message: 'hi' })).toBe(REFUSED);
  expect(mockRefusal).toHaveBeenCalledWith('u1', 'l1', 'a', undefined);
});

it('without a lead, the profile URL is handed over so the lead can be found by it', async () => {
  mockRefusal.mockResolvedValue(REFUSED);
  expect(await linkedinOutreach(jest.fn() as any, 'u1', { action: 'send-invite', profile_url: 'https://www.linkedin.com/in/pat', account_id: 'acc' })).toBe(REFUSED);
  expect(mockRefusal).toHaveBeenCalledWith('u1', undefined, undefined, 'https://www.linkedin.com/in/pat');
});

it('a read action is not checked', async () => {
  await linkedinOutreach(jest.fn() as any, 'u1', { action: 'get-profile', list_id: 'l1', lead_id: 'a', account_id: 'acc', profile_url: 'x' }).catch(() => undefined);
  expect(mockRefusal).not.toHaveBeenCalled();
});

describe('the account-level outreach pause (ENG-3401: LinkedIn is outreach)', () => {
  const pause = jest.requireMock('../../../services/outreachPause');
  it.each(['send-invite', 'send_message', 'send-inmail'])('%s on a paused account is refused before any lead or account is touched', async (action) => {
    pause.outreachPauseRefusal.mockResolvedValueOnce({ status: 423, code: 'outreach_paused', message: 'Outreach is paused for this account.' });
    expect(await linkedinOutreach(jest.fn() as any, 'u1', { action, list_id: 'l1', lead_id: 'a', account_id: 'acc', message: 'hi' }))
      .toEqual({ success: false, blocked: true, code: 'outreach_paused', error: 'Outreach is paused for this account.' });
    expect(pause.outreachPauseRefusal).toHaveBeenLastCalledWith(['u1']);
    expect(mockRefusal).not.toHaveBeenCalled();
  });

  it('a pause that cannot be checked refuses too, and says so', async () => {
    pause.outreachPauseRefusal.mockResolvedValueOnce({ status: 503, code: 'outreach_pause_unverified', message: 'Could not check.' });
    expect(await linkedinOutreach(jest.fn() as any, 'u1', { action: 'send-invite', profile_url: 'https://www.linkedin.com/in/pat', account_id: 'acc' }))
      .toEqual(expect.objectContaining({ success: false, blocked: true, code: 'outreach_pause_unverified' }));
    expect(mockRefusal).not.toHaveBeenCalled();
  });

  it('a read, and withdrawing or accepting an invitation, are not outreach and are not checked', async () => {
    pause.outreachPauseRefusal.mockClear();
    for (const action of ['get-profile', 'cancel-invitation', 'accept-invitation']) {
      await linkedinOutreach(jest.fn() as any, 'u1', { action, list_id: 'l1', lead_id: 'a', account_id: 'acc', profile_url: 'x', invitation_id: 'i' }).catch(() => undefined);
    }
    expect(pause.outreachPauseRefusal).not.toHaveBeenCalled();
  });
});
