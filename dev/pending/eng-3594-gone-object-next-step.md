## ENG-3594: a refusal for a deleted, archived or removed ad object no longer says to retry (2026-12-23)

- When Zoma refuses a change because the Meta, Google, YouTube or LinkedIn object is gone or has ended, the next step now says not to retry. It used to say "Fix what the error above names, then retry once", so agents repeated the same refused change.
- X is unchanged: X Ads reads a deleted object as "was not found", which can also be a wrong id, so the general step still fits.
- The patterns match the exact refusal texts. A new refusal of this kind, or a changed text, must be added to `OBJECT_GONE` in `backend/src/mcp/zomaNextStep.ts`.
