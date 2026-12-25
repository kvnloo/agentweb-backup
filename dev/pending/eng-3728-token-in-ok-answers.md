## ENG-3728: Meta's error text inside a successful Zoma answer no longer shows an access token (2026-12-25)

The gateway cuts a token out of prose only in a failed answer. `ads_get_user_pages`, the pixel's health read, and an archive, delete or copy that threw but reads back as done put Meta's error text into a successful one. They now use `redactMetaToken` themselves.
