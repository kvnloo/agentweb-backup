/**
 * ENG-3234: the password-reset email. Someone who signed up for Zoma must see Zoma, not AgentWeb
 * or Emma; everyone else gets the AgentWeb email, unchanged. The Zoma link also tells the reset
 * page to show the Zoma brand.
 */
import { ZOMA_EMAIL_STYLE as Z, zomaEmail, zomaEmailButton, zomaEmailLogoUrl } from './zomaBrandKit';

export type PasswordResetBrand = 'agentweb' | 'zoma';

const zomaResetHtml = (resetUrl: string, portalUrl: string) =>
  zomaEmail(
    `<h2 style="${Z.heading}">Password Reset Request</h2>` +
      `<p style="${Z.paragraph}">You requested a password reset for your Zoma account. Click the button below to reset your password:</p>` +
      zomaEmailButton(resetUrl, 'Reset Password') +
      `<p style="${Z.small}">If the button doesn't work, copy and paste this link into your browser:<br><a href="${resetUrl}" style="${Z.longLink}">${resetUrl}</a></p>` +
      `<p style="${Z.small}">This link will expire in 1 hour for security reasons.<br>If you didn't request this password reset, please ignore this email.</p>`,
    { logoUrl: zomaEmailLogoUrl(portalUrl) },
  );

const BRANDS = {
  agentweb: {
    name: 'AgentWeb',
    tagline: '<p style="color: #666; margin: 5px 0;">Customer Portal</p>',
    textTitle: 'AgentWeb Customer Portal - Password Reset Request',
    subject: 'Reset Your AgentWeb Password',
    pageQuery: '',
  },
  zoma: {
    name: 'Zoma',
    tagline: '',
    textTitle: 'Zoma - Password Reset Request',
    subject: 'Reset Your Zoma Password',
    pageQuery: '&product=zoma',
  },
} as const;

export function buildPasswordResetEmail(opts: {
  frontendUrl: string;
  resetToken: string;
  brand: PasswordResetBrand;
}): { subject: string; html: string; text: string; resetUrl: string } {
  const brand = BRANDS[opts.brand];
  const resetUrl = `${opts.frontendUrl}/reset-password?token=${opts.resetToken}${brand.pageQuery}`;

  const html = opts.brand === 'zoma' ? zomaResetHtml(resetUrl, opts.frontendUrl) : `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
        <div style="text-align: center; margin-bottom: 30px;">
          <h1 style="color: #1B2549; margin: 0;">${brand.name}</h1>
          ${brand.tagline}
        </div>
        
        <div style="background: #f8f9fa; padding: 30px; border-radius: 8px; margin-bottom: 20px;">
          <h2 style="color: #1B2549; margin-top: 0;">Password Reset Request</h2>
          <p style="color: #333; line-height: 1.6;">
            You requested a password reset for your ${brand.name} account. Click the button below to reset your password:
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

  const text = `
${brand.textTitle}

You requested a password reset for your ${brand.name} account.

To reset your password, visit: ${resetUrl}

This link will expire in 1 hour for security reasons.

If you didn't request this password reset, please ignore this email.

Best regards,
The ${brand.name} Team
    `;

  return { subject: brand.subject, html, text, resetUrl };
}
