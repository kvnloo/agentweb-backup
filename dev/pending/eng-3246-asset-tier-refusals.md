## ENG-3246: Asset-tier Meta refusals no longer say "reconnect" (2026-12-10)

`buildMetaAdsScopeError` takes the recorded `ads_scope_tier`; asset tier gets the account-access message and `needsReconnect: false` (agentModeService pre-flight + adsApis read failure). Zoma `resolveProviderAccount` uses the same message for asset-tier Meta connections.
