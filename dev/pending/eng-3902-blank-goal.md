## ENG-3902: an empty goal or message is refused before Emma starts (2026-12-27)

- `emma_run_marketing_task` made the chat first and only then sent the goal. The chat route refuses `''`, so the answer was "unconfirmed" with an empty chat's id.
- The route's check is `!userMessage`: text of only spaces passes and starts a real turn, which uses the customer's allowance.
- Both tools now check their text first (`requireTurnText` in `emmaTurnCall.ts`). Only spaces together with `media_urls` still goes through, because the route needs some text to accept an image.
