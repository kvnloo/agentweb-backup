## ENG-3900: a tool's own default must pass its own checks (2026-12-27)

`list_connected_account_posts` filled in `limit` 10 and then refused it when `include_metrics` was true, because metrics allow at most 5 posts. The default is now 5 with metrics. When one argument lowers the limit of another, test the call that leaves the second one out.
