/** ENG-3401: an agent's LinkedIn send to a CRM lead is refused when the lead is do-not-contact or replied to our outreach (outreachStop.linkedInLeadRefusal). */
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
