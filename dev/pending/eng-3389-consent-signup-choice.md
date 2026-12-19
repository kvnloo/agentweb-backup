## ENG-3389: the consent signup write carries the Zoma device setup's choice (2026-12-19)

- Symptom: `signupChoice` was never stored for Zoma device signups. The consent decision
  (`backend/src/mcp/oauth/oauthRoutes.ts`, `attributeConsentSignup`) wrote the write-once signup
  attribution without a choice, and the device callback (`zomaDeviceFlow.ts`) that carried the
  choice ran second and was rejected by the `attribute_not_exists(signupPath)` condition.
- Fix: for the Zoma device client the consent write reads the device named by the authorization's
  `state` and takes its validated `ref` and `chose`, but only when the request's PKCE challenge is
  the S256 of that device's server-held verifier (`backend/src/mcp/zomaDeviceSignupAttribution.ts`).
  A failed or unmatched read writes the signup as before, without a choice.
- Unchanged: the write-once condition in `journeyAttribution.ts`. An earlier signup is never
  overwritten in either order.
- Tests: `backend/src/__tests__/eng3389.signupChoiceOrder.test.ts` runs both write orders against
  a stand-in row that enforces the production condition expression.
