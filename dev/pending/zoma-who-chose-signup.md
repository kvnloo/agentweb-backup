## Zoma: who picked the product now reaches C-suite (2026-12-25)

- A device setup already stored `chose`, but the sign-up record never had it, so C-suite showed "no answer" for every sign-up.
- The answer now goes setup or MCP URL -> authorize -> signed sign-up intent -> `choice` in `AW-SignupAttributionOutbox` -> the kit's `chosenBy`.
- The longest signed intent is 103 characters, so the reader's limit went from 100 to 120. A server without this change rejects an intent that carries a choice, so during a rollout or after a rollback such a sign-up can lose its Zoma marking.
