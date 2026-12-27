## ENG-3866: search_leads refuses a filter operator it doesn't know (2026-12-27)

- With an operator such as `eq`, the answer was "Found 0 matching lead(s)", so the agent reported that no such leads exist. The call is now refused and names the operators that work. The same for `filters` that is not a list, which used to return the whole list.
- A `limit` that isn't a number counts as not given (20 leads). Before, every match came back.
- Over MCP, `search_leads` now lists the operators.
