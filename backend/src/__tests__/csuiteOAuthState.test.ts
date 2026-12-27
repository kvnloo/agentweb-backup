import { encodeGoogleOAuthState, parseGoogleOAuthState, mintZomaSignupIntent } from '../services/zomaSignupIntent';

test('optional attribution survives Google without changing signed product authorization', () => {
  const code = 'aim1.w.0123456789abcdef.123.0123456789abcdef01234567';
  const intent = mintZomaSignupIntent();
  const state = encodeGoogleOAuthState('customer', intent, code);
  expect(parseGoogleOAuthState(state)).toEqual({ portal: 'customer', zomaSignup: true, trackingCode: code });
  expect(parseGoogleOAuthState(`customer~forged~${code}`).zomaSignup).toBe(false);
  expect(encodeGoogleOAuthState('partner', intent, code)).toBe('partner');
  // A value that is not a safe token (an address, a space, a second separator, too long) is never carried; the state is then not one we produced.
  expect(parseGoogleOAuthState(`customer~${intent}~private@example.test`).zomaSignup).toBe(false);
  expect(parseGoogleOAuthState(`customer~${intent}~${'a'.repeat(201)}`).zomaSignup).toBe(false);
  expect(encodeGoogleOAuthState('customer', intent, 'private@example.test')).toBe(`customer~${intent}`);
});

test('the format of a code is not this module\'s business: a safe token travels on, and the sink that reports it decides whether it is genuine', () => {
  const intent = mintZomaSignupIntent();
  const state = encodeGoogleOAuthState('customer', intent, 'some.other-format_1');
  expect(parseGoogleOAuthState(state)).toEqual({ portal: 'customer', zomaSignup: true, trackingCode: 'some.other-format_1' });
  // the signed intent, not the code, is what makes it a Zoma sign-up
  expect(parseGoogleOAuthState('customer~forged~some.other-format_1').zomaSignup).toBe(false);
});
