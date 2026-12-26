## ENG-3845: emma_find_leads searches one lead list and can succeed (2026-12-26)

- Every call failed: the search needs a lead list, and the tool had no input for one. It now takes `list_id` and `filters` (a list of `{ field, operator, value }`), as decided in ENG-1610.
- A plain-language `description` is refused instead of ignored. So are filters the search would not understand. A list the caller can't open is a failed call.
- The answer has `has_more` and `next_cursor`, and `cursor` gets the next leads. `search_leads` takes `cursor` too: its answer told the agent to pass one, but there was no input for it.
