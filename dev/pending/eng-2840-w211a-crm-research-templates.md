## ENG-2840: CRM questions and analysis, bounded deep research and new HTML templates over MCP (2026-12-01)

- Four more of Emma's tools are on the MCP server for outside agents, on the caller's own account and under Emma's names. Each follows the
  wave-2 pattern:
  - arguments are checked by name and value;
  - a new metered `/api/emma/*` route checks them again and runs as `req.user.userId` only;
  - a 4xx passes through and a 5xx gets a fixed text;
  - answers are built from fixed fields;
  - a `CallGuard` per tool;
  - every wait ends before the load balancer's 10-minute cut.
- The tools:
  - `ask_crm` (`POST /api/emma/ask-crm`): ranks up to 500 leads of the caller's lists against a question. No model is used, and it is
    read-only. It returns contact details in bulk, so it needs `tools:execute` like `search_leads` (a `tools:read`-only key is refused).
  - `analyze_crm_data` (`POST /api/emma/crm-analysis`): exports a list's leads and the caller's email events to CSV, then runs Gemini code
    execution on them.
    - A list the caller cannot read answers like a missing one.
    - At most 5,000 leads (more is refused) and the newest 50,000 events.
    - `time_range_days` is an integer from 1 to 365.
    - One analysis per user at a time, in a server process.
    - One 8-minute deadline for the whole call: the event scan stops at it, and the model request gets only the time left. The MCP wait
      is 9 minutes.
    - These limits apply to the MCP route only.
  - `perform_deep_research` (`POST /api/emma/research-report`; the old `/deep-research` route is unchanged):
    - the research runs under a 450 s deadline that includes the upload, and the MCP wait is 510 s;
    - out of time gives a fixed answer;
    - the report comes back cut at 50,000 characters.
  - `create_html_template` (`POST /api/emma/new-html-template`): create only.
    - Inline HTML of at most 90 KB; no URL is fetched.
    - A name already in use (ignoring case) is refused.
    - At most 25 templates and 300 KB of stored value, checked before the model call and again at write time with a conditional write.
      This keeps the shared AW-Settings item under its 400 KB limit.
- `emma_publish_blog_post` with `deep_research: true` and `publish: true` is refused over MCP, with a pointer to `perform_deep_research`.
  Its 5-minute wait was shorter than the research, so a caller got an error while the server finished and spent. A preview is unaffected.
- Changes to Emma's own code:
  - The portal route `POST /api/crm/lists/:listId/analyze` (used by Emma's `analyze_crm_data`) had no admission check and gave a 500 for
    a non-numeric `time_range_days`. Changes:
    - It now runs the same usage admission as the `/api/emma` metered routes.
    - A `time_range_days` that is not a positive number is a 400.
    - A range longer than 100 years means every event.
    - Everything else is as before, so Emma's own tool behaves the same: every lead, every event, no single flight, no instruction cap.
      Numeric strings and fractions still work.
    - Malformed values that used to give 200 with an odd range (a negative number, the string "0", `true`, `[30]`) now get 400. Emma's
      schema asks for a number.
  - The CSV cache now includes the time range in its key, so a different range no longer silently reuses another range's events file.
    The key also says whether limits applied, so a capped MCP export never answers Emma, and Emma's uncapped export never lets an MCP
    call skip the lead cap.
  - `performDataAnalysis`, the deep research service and Emma's template save take optional bounds that only the new routes set. Emma's
    own calls are unchanged.
- The MCP inventory goes from 156 to 160 tools.
- Known, not changed:
  - The email-events read still queries the whole domain, because `EmailDomainIndex` has no sort key. Memory is bounded, read volume is
    not, and a sorted index would be a data-plane change.
  - The OpenRouter gateway retries a transient failure once with a full timeout, so Emma's own deep research can run about 18 minutes.
    The new route stops waiting at its deadline but cannot cancel a request still in flight.
- Review fixes before the PR:
  - The MCP limits were first shared with the portal route. That would have changed Emma's own tool (for example, an 8,000-lead list
    refused, or "last 2 years" refused), so they now apply only to the MCP route.
  - `ask_crm` needs `tools:execute`.
  - The analysis has one deadline, with 30 s kept back for the analysis's own file reads and chart uploads.
  - Delta review MUST-FIX: the file cache was shared by both paths. It is now keyed by whether limits applied.
  - Descriptions now say what the code does: the in-process cache, at most 200 leads per list for `ask_crm`, and that a report file may
    be saved after the deadline.
- Proof:
  - New tests: routes, MCP tools, the CRM analysis module, the deep research budget, template limits and the blog-post refusal.
  - A sweep of every affected suite after the review fixes: 290 suites, 6,416 tests, all passing.
  - An earlier near-full run (1,033 suites) also passed, except `emmaToolArgContracts.test.ts`, whose `call_hubspot_api` case fails the
    same way on main.
  - `npm run typecheck`: exit 0.
