## ENG-3839: a failed blog post or marketing task names what was already made (2026-12-26)

- `emma_publish_blog_post` writes the article before it publishes. When the publish request failed, the agent got the error alone and would pay for a second article. The answer now has `preview_url`, `title`, `status: "unconfirmed"` and the reason, and the call still counts as failed.
- `emma_run_marketing_task` does the same with `task_id` when the turn fails.
- The outside publish gate still decides from the thrown error whether the same call may be made again. A tool attaches `made` to the error; the registry turns it into the answer.
