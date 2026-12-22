## ENG-3519: zoma_status gives a reconnect link for one dead ad login (2026-12-22)

When one Meta, Google, X or LinkedIn login is gone and another on the same platform still works, `getZomaReadiness`
sets `needs_reconnect_account_ids` on that platform and creates its connect link. The platform stays ready. The status
line is the ads tools' own message (`connectionGoneMessage`) with the affected accounts and the link. A teammate's shared
account is left out, because only its owner can reconnect it (`ownAccountsToReconnect` in `zomaProviders.ts`).
If that link cannot be created, the line says to call `zoma_status` again for one.
