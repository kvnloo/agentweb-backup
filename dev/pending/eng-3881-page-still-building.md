## ENG-3881: emma_create_landing_page says when a page is still being built (2026-12-27)

- The tool reads the deployment status once after the generation. A page that was still being built (`generating` or `deploying`) was reported as `failed`, and since ENG-3879 as a failed call. This can happen when an agent calls again while its first call is still building the page.
- The answer is now `status: "building"` with `page_id` and no URL, and says to check with `get_deployment_status` instead of creating the page again. A failed build and a deployed page answer as before.
