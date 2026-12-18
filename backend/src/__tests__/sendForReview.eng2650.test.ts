/**
 * ENG-2650: send_for_review issues the reviewer link with the per-session
 * capability token, and every untrusted value it interpolates into the emails
 * (trigger args are public input; subject/content_url come from the model) is
 * escaped.
 */
jest.mock('../services/chatbotService', () => ({
  chatbotDb: {
    getChatSession: jest.fn(),
    getMessagesFromMessagesTable: jest.fn(),
    updateSessionResultEndpointMetadata: jest.fn(),
  },
}));

jest.mock('../services/emailService', () => ({
  emailService: { sendEmail: jest.fn().mockResolvedValue(true) },
}));

jest.mock('../services/resendService', () => ({
  resendService: { sendEmail: jest.fn().mockResolvedValue({ id: 'resend-1' }) },
}));

jest.mock('../config', () => ({
  RESEND_SYSTEM_EMAIL: 'no-reply@updates.agentweb.pro',
  RESEND_SYSTEM_NAME: 'AgentWeb',
}));

// ENG-3401: who replied to earlier outreach (outreachStop has its own tests): nobody unless a test says so.
const mockStoppedAmong = jest.fn();
jest.mock('../services/outreachStop', () => ({ stoppedAmong: (...a: any[]) => mockStoppedAmong(...a), stoppedRecipients: jest.fn() }));

import { chatbotDb } from '../services/chatbotService';
import { emailService } from '../services/emailService';
import { resendService } from '../services/resendService';
import { sendForReview } from '../emma/impl/workPlans';
import { verifyReviewToken } from '../services/resultEndpointReview';

const mockedDb = chatbotDb as jest.Mocked<typeof chatbotDb>;
const mockedEmail = emailService.sendEmail as jest.Mock;
const mockedResend = resendService.sendEmail as jest.Mock;

const XSS = '"><script>alert(1)</script>';

function useSession(overrides: Record<string, unknown> = {}) {
  mockedDb.getChatSession.mockResolvedValue({
    sessionId: 'sess-r1',
    resultEndpointMetadata: {
      resultName: 'gtm',
      resultTitle: `Plan ${XSS}`,
      leadEmail: `lead@example.com${XSS}`,
      reviewerEmail: 'reviewer@example.com',
      outputFormat: 'html',
      args: { [`Company ${XSS}`]: `Acme ${XSS}` },
      ...overrides,
    },
  } as any);
  (mockedDb as any).getMessagesFromMessagesTable.mockResolvedValue([]);
  mockedDb.updateSessionResultEndpointMetadata.mockResolvedValue({} as any);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockStoppedAmong.mockReset().mockResolvedValue(new Map());
  process.env.CUSTOMER_FRONTEND_URL = 'https://app.example.com';
});

describe('send_for_review reviewer email', () => {
  it('links to the review page with a valid reviewer token in the fragment', async () => {
    useSession();
    const result = await sendForReview('Subject', 'sess-r1', 'anon_1', 'https://s3.example.com/r.html');
    expect(result.success).toBe(true);

    const html: string = mockedEmail.mock.calls[0][3];
    const match = html.match(/href="https:\/\/app\.example\.com\/review\/sess-r1#token=([A-Za-z0-9_-]+)"/);
    expect(match).not.toBeNull();
    expect(verifyReviewToken('sess-r1', match![1])).toBe(true);
  });

  it('escapes trigger args, lead email, title, subject and content URL', async () => {
    useSession();
    await sendForReview(`Subject ${XSS}`, 'sess-r1', 'anon_1', `https://s3.example.com/r.html${XSS}`);
    const html: string = mockedEmail.mock.calls[0][3];
    expect(html).not.toContain('<script>');
    expect(html).toContain('Company &quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('Acme &quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('lead@example.com&quot;&gt;&lt;script&gt;');
    expect(html).toContain('Review: Subject &quot;&gt;&lt;script&gt;');
    expect(html).toContain('href="https://s3.example.com/r.html&quot;&gt;&lt;script&gt;');
  });
});

describe('send_for_review skipReview auto-send', () => {
  it('escapes the result title and asset URL in the lead email', async () => {
    useSession({ skipReview: true, leadEmail: 'lead@example.com' });
    await sendForReview('Subject', 'sess-r1', 'anon_1', `https://s3.example.com/image${XSS}`);
    const html: string = mockedResend.mock.calls[0][0].html;
    expect(html).not.toContain('<script>');
    expect(html).toContain('Plan &quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('src="https://s3.example.com/image&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"');
  });
});

describe('send_for_review skipReview: somebody who replied to earlier outreach (ENG-3401)', () => {
  const TAIL = 'so automated outreach to them is stopped. Do not try to reach them another way, and do not retry. Tell the user that only a person can bring them back, on their contact page in the CRM; if they are not in the CRM yet, add them as a lead first, then bring them back on their contact page.';
  it('is not auto-sent the result; the agent is told why, in the email tools\' words; asked for the caller and the session owner', async () => {
    useSession({ skipReview: true, leadEmail: 'Lead@Example.com' });
    (mockedDb.getChatSession as jest.Mock).mockResolvedValue({ ...(await mockedDb.getChatSession('sess-r1')), userId: 'owner-1' });
    mockStoppedAmong.mockResolvedValue(new Map([['lead@example.com', { kind: 'replied' }]]));
    const r = await sendForReview('S', 'sess-r1', 'user-1');
    expect(r).toEqual({ success: false, message: `Not sent: Lead@Example.com replied to one of your outreach emails, ${TAIL}` });
    expect(mockedResend).not.toHaveBeenCalled();
    expect(mockedEmail).not.toHaveBeenCalled();
    expect(mockStoppedAmong).toHaveBeenCalledWith(['user-1', 'owner-1'], ['Lead@Example.com']);
    mockStoppedAmong.mockResolvedValue(new Map([['lead@example.com', { kind: 'not_interested' }]]));
    expect((await sendForReview('S', 'sess-r1', 'user-1')).message).toBe(`Not sent: Lead@Example.com said they are not interested, or asked you to stop, ${TAIL}`);
  });
  it('when that cannot be read nothing is sent', async () => {
    useSession({ skipReview: true, leadEmail: 'lead@example.com' });
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockStoppedAmong.mockRejectedValue(new Error('down'));
    expect(await sendForReview('S', 'sess-r1', 'user-1')).toEqual({ success: false, message: 'Not sent: could not check whether this person has replied to earlier outreach, so nothing was sent. Tell the user and let them decide; do not retry in a loop.' });
    expect(mockedResend).not.toHaveBeenCalled();
  });
  it('anybody else is sent the result as before', async () => {
    useSession({ skipReview: true, leadEmail: 'lead@example.com' });
    expect(await sendForReview('S', 'sess-r1', 'user-1')).toMatchObject({ success: true, to: 'lead@example.com' });
    expect(mockedResend).toHaveBeenCalledTimes(1);
  });
});

describe('send_for_review header and recipient hardening', () => {
  it('strips CR/LF from the reviewer and lead subjects', async () => {
    useSession({ leadEmail: 'lead@example.com' });
    await sendForReview('Hi\r\nBcc: x@evil.com', 'sess-r1', 'anon_1');
    expect(mockedEmail.mock.calls[0][1]).toBe('Review: Hi Bcc: x@evil.com');

    mockedEmail.mockClear();
    useSession({ skipReview: true, leadEmail: 'lead@example.com', contentSubject: 'Yo\r\nBcc: x@evil.com' });
    await sendForReview('S', 'sess-r1', 'anon_1');
    expect(mockedResend.mock.calls[0][0].subject).toBe('Yo Bcc: x@evil.com');
  });

  it('never auto-sends to a malformed lead address; falls back to the review email', async () => {
    useSession({ skipReview: true, leadEmail: 'a@b.co, victim@x.com' });
    await sendForReview('S', 'sess-r1', 'anon_1');
    expect(mockedResend).not.toHaveBeenCalled();
    expect(mockedEmail).toHaveBeenCalledTimes(1);
  });
});
