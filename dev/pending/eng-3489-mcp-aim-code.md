## ENG-3489: Zoma carries ?aim_code= from the MCP URL into sign-up (2026-12-21)

- A safe `aim_code` on `/api/meta-toolkit/mcp?aim_code=...` now rides the 401 challenge and protected-resource metadata into `resource`, and /oauth/authorize forwards it to Zoma consent (an explicit authorize `aim_code` wins). The not-connected next step keeps it on the device-setup URL.
- Shape-checked by `safeTrackingCode`; unsafe values are dropped, never rejected.
