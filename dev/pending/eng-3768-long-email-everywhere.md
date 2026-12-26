## ENG-3768: one email check that is fast at any length (2026-12-25)

- The usual email pattern (`[^\s@]+@[^\s@]+\.[^\s@]+`) takes seconds on a wrong address of 80,000 characters, and four times as long on twice the length. Node does nothing else in that time. `validateEmail` in `utils/validation.ts` now uses `[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+`, which accepts the same addresses and is fast at any length. Use it for text from a request instead of a new copy of the pattern.
- The public `POST /api/waitlist` had this problem. The routes for CRM, sequences and admin and the evaluation store had their own copies and now use the shared function (ENG-3766).
- `/\/+$/` is slow in the same way on a long run of slashes that isn't at the end. `/(?<!\/)\/+$/` isn't.
