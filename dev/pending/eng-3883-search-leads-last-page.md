## ENG-3883: search_leads no longer says "more remain" after the last matching lead (2026-12-27)

- When the limit is reached, `searchLeads` checks the rest of the page it already read. If nothing there matches and there is no further page or list, the answer is "Found N matching lead(s)" without a cursor. No extra read.
- With a further page or list it still says "more remain" without looking there, so the last page can still be empty for lists of more than 200 leads.
