/**
 * ENG-3234: a Zoma account's password-reset email shows Zoma only; everyone else's is unchanged.
 */
jest.mock('../services/db', () => ({
  userDb: { getUserByEmail: jest.fn(), updateUser: jest.fn() },
}));
jest.mock('../services/emailService', () => ({ emailService: { sendEmail: jest.fn(), sendZomaEmail: jest.fn() } }));

import { forgotPassword } from '../controllers/auth';
import { userDb } from '../services/db';
import { emailService } from '../services/emailService';
import { buildPasswordResetEmail } from '../services/passwordResetEmail';

const mockUserDb = userDb as jest.Mocked<typeof userDb>;
const sendEmail = emailService.sendEmail as jest.Mock;
const sendZomaEmail = (emailService as any).sendZomaEmail as jest.Mock;

function res() {
  const r: any = {};
  r.status = jest.fn(() => r);
  r.json = jest.fn(() => r);
  return r;
}

async function requestReset(user: Record<string, unknown>) {
  mockUserDb.getUserByEmail.mockResolvedValue({ userId: 'u1', email: 'a@b.co', ...user } as any);
  (mockUserDb as any).updateUser.mockResolvedValue(undefined);
  sendEmail.mockResolvedValue(undefined);
  sendZomaEmail.mockResolvedValue(undefined);
  await forgotPassword({ body: { email: 'a@b.co' } } as any, res());
  const zomaSender = sendZomaEmail.mock.calls.length === 1;
  expect(sendEmail.mock.calls.length + sendZomaEmail.mock.calls.length).toBe(1);
  const [, subject, text, html] = (zomaSender ? sendZomaEmail : sendEmail).mock.calls[0];
  return { subject, text, html, zomaSender } as { subject: string; text: string; html: string; zomaSender: boolean };
}

beforeEach(() => jest.clearAllMocks());

describe('ENG-3234 password-reset email brand', () => {
  it('a Zoma account gets an email that never says AgentWeb or Emma', async () => {
    const mail = await requestReset({ signupProduct: 'zoma' });
    expect(mail.subject).toBe('Reset Your Zoma Password');
    expect(`${mail.subject}${mail.text}${mail.html}`).not.toMatch(/agentweb|emma/i);
    expect(mail.text).toContain('The Zoma Team');
    expect(mail.zomaSender).toBe(true); // arrives "From: Zoma", not "From: AgentWeb"
  });

  it("a Zoma account's reset link opens the Zoma-branded reset page", async () => {
    const mail = await requestReset({ signupProduct: 'zoma' });
    expect(mail.html).toMatch(/\/reset-password\?token=[0-9a-f]{64}&product=zoma"/);
    expect(mail.text).toMatch(/\/reset-password\?token=[0-9a-f]{64}&product=zoma\n/);
  });

  it('an Emma account still gets the AgentWeb email with a plain reset link', async () => {
    for (const signupProduct of [undefined, 'emma_web', 'emma_mcp']) {
      jest.clearAllMocks();
      const mail = await requestReset({ signupProduct });
      expect(mail.zomaSender).toBe(false);
      expect(mail.subject).toBe('Reset Your AgentWeb Password');
      expect(mail.html).not.toContain('product=zoma');
      expect(mail.html).not.toContain('Zoma');
    }
  });

  it('the AgentWeb email is byte-for-byte what it was before this change', () => {
    // The template exactly as it was in controllers/auth.ts before ENG-3234.
    const resetUrl = 'https://app.example/reset-password?token=tok';
    const emailHtml = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
        <div style="text-align: center; margin-bottom: 30px;">
          <h1 style="color: #1B2549; margin: 0;">AgentWeb</h1>
          <p style="color: #666; margin: 5px 0;">Customer Portal</p>
        </div>
        
        <div style="background: #f8f9fa; padding: 30px; border-radius: 8px; margin-bottom: 20px;">
          <h2 style="color: #1B2549; margin-top: 0;">Password Reset Request</h2>
          <p style="color: #333; line-height: 1.6;">
            You requested a password reset for your AgentWeb account. Click the button below to reset your password:
          </p>
          
          <div style="text-align: center; margin: 30px 0;">
            <a href="${resetUrl}" 
               style="background: linear-gradient(90deg, #643B7E 0%, #6F3DFD 100%); 
                      color: white; 
                      padding: 12px 30px; 
                      text-decoration: none; 
                      border-radius: 6px; 
                      display: inline-block;
                      font-weight: bold;">
              Reset Password
            </a>
          </div>
          
          <p style="color: #666; font-size: 14px; margin-top: 20px;">
            If the button doesn't work, copy and paste this link into your browser:<br>
            <a href="${resetUrl}" style="color: #643B7E; word-break: break-all;">${resetUrl}</a>
          </p>
        </div>
        
        <div style="text-align: center; color: #666; font-size: 12px;">
          <p>This link will expire in 1 hour for security reasons.</p>
          <p>If you didn't request this password reset, please ignore this email.</p>
        </div>
      </div>
    `;
    const built = buildPasswordResetEmail({ frontendUrl: 'https://app.example', resetToken: 'tok', brand: 'agentweb' });
    expect(built.resetUrl).toBe(resetUrl);
    expect(built.html).toBe(emailHtml);
    expect(built.text).toContain('AgentWeb Customer Portal - Password Reset Request');
    expect(built.text).toContain('Best regards,\nThe AgentWeb Team');
  });
});
