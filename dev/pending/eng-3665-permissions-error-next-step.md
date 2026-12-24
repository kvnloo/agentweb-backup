## ENG-3665: A Meta read refused with "Permissions error" says who can fix it (2026-12-24)

When Meta refused a read with "Permissions error" (its text for code 200), the next step sent the agent to `zoma_status`, which checks only the ads permission and can answer that everything is set. The next step now says to tell the user what has to be granted in Meta. A refusal that names `ads_management` or `ads_read`, and an expired login, still point to `zoma_status`, because a reconnect fixes those.
