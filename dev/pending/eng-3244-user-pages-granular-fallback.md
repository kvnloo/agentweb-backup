## ENG-3244: ads_get_user_pages falls back to Business Manager-granted Pages (2026-12-09)

- `me/accounts` returns `[]` for Pages granted through Business Manager (Facebook Login for Business),
  so the Zoma `ads_get_user_pages` tool reported no Pages for those users. When `me/accounts` is empty
  (and not paged), it now uses `metaService.getGrantedPages`: the same strict debug_token
  `granular_scopes` → `pages_show_list.target_ids` lookup as the connect check/sweep (PR #4320/#4321),
  with no 50-Page cap. It reads at most `limit` Pages.
- Fallback results carry `source: "granular_scopes"` and a note. `incomplete: true` means some granted
  Pages could not be read, or the lookup failed outright (never reported as a confirmed zero).
  `truncated: true` means more Pages were granted than `limit`. Page `tasks` are not readable on these Pages.
- Page access tokens are stripped twice: in `getGrantedPages` and again in the tool.
- `ads_get_ad_account_pages` (promote_pages) now adds a note when it returns no Pages, suggesting
  `ads_get_user_pages`, because promote_pages can omit Business-granted Pages. Gating is unchanged.
