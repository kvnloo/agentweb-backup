## ENG-3216: load_browser_cookies defers instead of failing before a browser is open (2026-11-28)

- `load_browser_cookies` threw "Playwright browser tools are not available" when the model called it (as the prompt instructs) before the session had a browser: 4/12 calls, filed as a tool bug.
- It now returns `success: true, deferred: true` with the saved-cookie count. The agent loop already loads saved cookies automatically before the session's first browser action (`autoLoadCookiesOnce`), so nothing is lost.
- `save_browser_cookies` is unchanged: with no browser there is nothing to save.
- Deferral applies only when the session has a browser tool registered. With no browser tool at all, it returns `success: false, unavailable: true` (no throw) so the model does not claim the saved session is active (Opslane P1 on #4285).
