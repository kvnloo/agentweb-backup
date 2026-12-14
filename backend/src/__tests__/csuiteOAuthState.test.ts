import { encodeGoogleOAuthState, parseGoogleOAuthState, mintZomaSignupIntent } from '../services/zomaSignupIntent';

test('optional attribution survives Google without changing signed product authorization', () => {
  const code = 'aim1.w.0123456789abcdef.123.0123456789abcdef01234567';
  const intent = mintZomaSignupIntent();
  const state = encodeGoogleOAuthState('customer', intent, code);
  expect(parseGoogleOAuthState(state)).toEqual({ portal: 'customer', zomaSignup: true, aimCode: code });
  expect(parseGoogleOAuthState(`customer~forged~${code}`).zomaSignup).toBe(false);
  expect(encodeGoogleOAuthState('partner', intent, code)).toBe('partner');
  expect(parseGoogleOAuthState(`customer~${intent}~junk`).zomaSignup).toBe(false);
});
