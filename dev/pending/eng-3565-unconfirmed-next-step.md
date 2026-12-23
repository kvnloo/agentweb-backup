## ENG-3565: After an unconfirmed ad change, Zoma's next step is to look before retrying (2026-12-22)

When an ad platform gave no clear answer to a confirmed change, Zoma's message said to check first, but `next_step` said
"retry once", which could create a duplicate. A failed result with `verification` UNCONFIRMED or MISMATCH now gets the
existing "re-read the object before retrying" text. The rule is in `backend/src/mcp/zomaNextStep.ts`.
