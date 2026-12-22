## ENG-3554: Zoma no longer picks an ad account when Meta didn't say what another one spent (2026-12-22)

With several Meta ad accounts and no `account_id`, Zoma runs on the biggest spender. A timeout, rate limit, server
error or unreadable answer from Meta counted as $0, so Zoma could pick a smaller account and keep it for 10 minutes.
Now it asks for `account_id`, as it already does when no account stands out, and asks Meta again on the next call.
An account Meta refuses for a known lasting reason (no permission, bad token, no such account) still counts as $0;
any other refusal does not. An account with two connection rows is named once and no longer ties with itself.
