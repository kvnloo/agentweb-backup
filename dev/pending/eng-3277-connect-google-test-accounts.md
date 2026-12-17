## ENG-3277: Google test accounts could not be connected (2026-12-16)

Connecting a Google user whose accounts sit under a test manager failed with
`manager_without_connectable_accounts`. Google reports every test account as
`CLOSED` ([CustomerStatusEnum](https://developers.google.com/google-ads/api/reference/rpc/latest/CustomerStatusEnum.CustomerStatus)),
and `listManagerLeaves` asked only for `ENABLED` children.

The query now also returns `CLOSED` children and keeps one only when
`customer_client.test_account` is true. Closed billable accounts stay hidden.

The UI label "This account is closed and cannot be reactivated" on a test client is
this same status, not a broken account.
