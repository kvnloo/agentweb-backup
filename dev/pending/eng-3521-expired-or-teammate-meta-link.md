## ENG-3521: zoma_status gives the Meta connect link again for an expired login or a teammate's ad account (2026-12-22)

- Since ENG-3516, `zoma_status` told two people to ask an admin and gave no Meta connect link, although a Meta login was needed: someone whose unshared ad account also has an expired login, and someone with no Meta account of their own whose teammate shared an unusable one.
- `metaUnusableMessage` (`backend/src/mcp/zomaProviders.ts`) now returns nothing once the login has expired, so the ads tools ask for a reconnect too. `getZomaReadiness` looks only at the person's own Meta ad accounts for the "not shared" answer.
