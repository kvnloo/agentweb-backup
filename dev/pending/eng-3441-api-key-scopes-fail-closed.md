## ENG-3441: MCP API key scopes fail closed on a malformed stored value (2026-12-18)

- `effectiveApiKeyScopes` gives the default read+execute scopes only to a key record with no `scopes` attribute. A stored value that is present but not a list (null, string, object, set) now grants nothing; it used to get the defaults.
- `InMemoryMcpSessionStore.touch` no longer extends a session that is already past its ttl; it is evicted and the next read is not found.
- No live key changes access: a read-only scan of `AW-AgentApiKeys` on 2026-12-18 11:05Z found 118 keys, all storing `scopes` as a list.
