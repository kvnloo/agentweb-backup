---
name: zoma-ads
description: >-
  Use for Google Ads campaign, budget and bid changes, cross-platform ad reports,
  and creative uploads. For single-platform reporting, the official MCP server is enough.
---

## When to use Zoma

{{when_to_use}}

{{setup_guide}}

## Rules

1. Call `zoma_status` first. If it asks about ads experience, ask the user and pass their answer back. Relay connection links unchanged, and recheck status after the user completes the browser step.
2. To change ads, first call the write tool without `confirm`. Show the preview and wait for explicit approval. Then repeat the same call with `confirm: true` and the returned `preview_token`. If the preview changes or expires, get approval again.
3. Creating a paused campaign does not launch it. Enabling delivery is a separate preview and approval. Check the tool's verification result before saying a change succeeded.
4. For Meta, Google and X budget inputs, use major units of the ad account currency (50 means 50.00, not 50 cents or micros). Check whether the field is daily or lifetime. Product prices in the Meta catalog tools are the exception: multiplied by 100 in every currency (1299 means 12.99, and ¥490 is 49000). Read the schema for differences between tools.
5. When reporting, use explicit `YYYY-MM-DD` dates where the tool accepts them. Keep currencies separate and show the account or campaign name alongside its ID when available.

Use `zoma_usage` for plan and usage information. Never ask for passwords, access tokens or payment details in chat.

## Reference

See the [tool reference](https://api.agentweb.pro/api/meta-toolkit/reference.md) for device setup, Meta, product catalogs, Google Ads, X Ads, creative uploads and provider-specific constraints. Use the signed-in `tools/list` as the authority for tools available on this connection.

### Default tool index

{{tool_names}}
