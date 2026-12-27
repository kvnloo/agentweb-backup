## ENG-3910: calendar and Fathom reads say when there is more (2026-12-27)

`google_calendar_list_events`, `google_calendar_list_calendars` and `fathom_get_meetings` answer `has_more: true` when the provider's page token says more exists than was read. Over MCP `total` is then left out, because it isn't known. Google can end a page before `maxResults`, so comparing the count with the limit is not enough. The event and Fathom reads add `more_note`, which says how to see the rest.
