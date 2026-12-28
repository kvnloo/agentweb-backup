## ENG-3838: emma_create_landing_page names the page when the status check fails (2026-12-26)

- The tool makes and deploys a page, then reads the deployment status in a second request. When only that read was refused, the agent got the error alone and could make, and pay for, a second page.
- The answer now has `page_id`, `status: "unconfirmed"`, no URL, and the reason. The call still counts as failed. A refused generation answers as before.
