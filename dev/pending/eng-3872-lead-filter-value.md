## ENG-3872: a lead filter without a value no longer matches every lead (2026-12-27)

- `search_leads` answered "Found 3" of 3 leads for `company contains` with the value left out or misspelled, and `delete_leads_by_filter` selected the same leads for deletion. Both now refuse such a filter and say which one it is. `is_empty` and `is_not_empty` need no value, and `equals ""` still finds leads where the field is empty.
- `delete_leads_by_filter` also refuses an operator it doesn't know instead of saying that no leads matched.
- Both tools use the same matching code; the delete tool had its own copy.
