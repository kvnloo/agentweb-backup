## ENG-3638: Meta reads that Meta refuses are recorded (2026-12-24)

A Zoma report, catalog, Page, Instagram or account-health read that Meta refuses now leaves one `mcp_tool_failed` row with a short code and Meta's HTTP status. These reads throw, so ENG-3616 missed them. The Meta gateway records them in one place (`metaToolkitGateway.ts`), from the `failure` that each `MetaToolkitRefusal` carries. A call Zoma itself refuses still leaves no row. The checks a change makes before its preview (A/B tests, audiences, catalog filters, a creative swap, a custom conversion) are covered too.
