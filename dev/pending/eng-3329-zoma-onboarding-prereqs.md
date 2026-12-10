## ENG-3329: Zoma fresh-account onboarding prerequisites (2026-12-10)

Pure `backend/src/mcp/zomaOnboardingPrerequisites.ts` aggregates the ENG-3326 connection preflight across Meta/Google/X and adds the Meta Facebook Page prerequisite, so a fresh account completes onboarding with an actionable prerequisite list instead of crashing or silently succeeding. Not yet wired into the onboarding flow. Mocked contract tests only.
