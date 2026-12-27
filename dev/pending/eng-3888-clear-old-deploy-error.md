## ENG-3888: a landing page that is deployed again loses the error message of its failed attempt (2026-12-27)

- `errorMessage` in `AW-LandingPages` was written on failure and removed only by the auto-heal in `getDeploymentStatus`. A retry that worked left a `deployed` record with a build error, and `get_landing_page` and `list_landing_pages` passed it on.
- `deployLandingPage` and `addPageToExistingRepo` now remove it when the page becomes `deploying` and again when it becomes `deployed`. The second one matters because the stuck-build janitor can mark a slow build failed while it is still running.
- The page list heals a stale status in its answer; it now drops the message there too.
- Records that already have an old message are unchanged. Keep the check from ENG-3886 (`landingWorkflowTools.ts`) for them.
