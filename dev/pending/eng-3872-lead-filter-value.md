## ENG-3872: a lead filter without a value no longer matches every lead (2026-12-27)

- `search_leads` answered "Found 3" of 3 leads for `company contains` with the value left out or misspelled, and `delete_leads_by_filter` selected the same leads for deletion. Both now refuse such a filter and say which one it is. `is_empty` and `is_not_empty` need no value, and `equals ""` still finds leads where the field is empty.
- `delete_leads_by_filter` also refuses an operator it doesn't know instead of saying that no leads matched.
- Both tools use the same matching code; the delete tool had its own copy.
- `less_than` and `greater_than` no longer match a lead whose field is empty: "ICP score below 30" found, and would have deleted, every lead without a score. A lead without an engagement count still counts as 0.
- Both also refuse a value of the wrong kind: an object or a list where one text or number is needed, and for `in` / `not_in` anything but a list with at least one text or number. `not_in []` matched every lead, and `in "Acme"` answered "Found 0".
- `equals` and `not_equals` tell 0, false and an empty field apart: "ICP score equals 0" found, and would have deleted, every lead without a score. A missing engagement count still equals 0 and a missing ICP match still equals false, because `search_leads` shows them that way.
