## ENG-3768: one email check, with the length first (2026-12-25)

- The usual email pattern (`[^\s@]+@[^\s@]+\.[^\s@]+`) takes seconds on a wrong address of 80,000 characters, and four times as long on twice the length. Node does nothing else in that time. `validateEmail` in `utils/validation.ts` now refuses more than 254 characters first. Use it for text from a request instead of a new copy of the pattern.
- The public `POST /api/waitlist` had this problem. The routes for CRM, sequences and admin and the evaluation store had their own copies and now use the shared function (ENG-3766).
- `/\/+$/` is slow in the same way on a long run of slashes that isn't at the end. `/(?<!\/)\/+$/` isn't.
- `PUT /api/crm/lists/:listId` accepts an alert address the list already has without checking it again, so a list saved before this limit can still be edited.
