## ENG-3876: search_leads over MCP can read past the first page (2026-12-27)

- The answer told outside agents to "pass next_cursor to continue", but the tool had no `cursor` input and dropped one that was sent, so every page was the first page again. `cursor` and `search` now reach the search that Emma's own tool uses.
- A cursor that isn't from an earlier answer for the same list is refused with 400 instead of starting again from the first page.
