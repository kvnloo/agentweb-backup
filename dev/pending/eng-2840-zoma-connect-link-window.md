## ENG-2840: a leaked Zoma ad-account connect link could be renewed for ever (2026-12-03)

**Was.** The Meta, Google Ads and LinkedIn Ads connect links `zoma_status` hands an MCP user are bearer
links: the signed OAuth state (10 min Meta, 15 min Google and LinkedIn) names the user. The public
failure pages minted a new link with a fresh lifetime, and the state plus an `error` parameter (or a
junk code) was enough to reach them. Pages after an account picker, including Meta's Facebook Page
blocker, re-issued links too.

**Now.** The first link's signed `iat` rides every re-issued state and picker token as `chainIat`.
These browser pages offer a new link only within `ZOMA_REISSUE_WINDOW_SEC` (one hour) of it; after
that they keep their title and text and send the user back to their agent. A state that cannot be
dated gets no new link. Links the agent asks for start a new chain. Helpers: `mcp/zomaSetupLinks.ts`.
The log shows `outcome: rejected, reason: reissue_window_over` on `meta_link`, `google_link` or
`linkedin_link`.

**Upper bound.** The window limits when a new link may be offered, not how long that link lives. The
last one can be opened until just under 70 min (Meta) or 75 min (Google, LinkedIn) after the first,
and an account picker reached then lasts 10 more minutes. A new page here that offers a connect link
must pass `chainIat` on.

**Deploy.** No data change. States and pickers signed before the deploy have no `chainIat`, so their
own `iat` starts the chain. Older code ignores the claim.

**Checked, unchanged.** Device-flow retry links are `continue` tokens that open nothing once the
device record expires (`/done?canceled=1` still re-signs the token itself). The X Ads pages never
offer a new link; its 15-minute start link can start an X authorization that stays pending for
another 15 minutes.

**Not covered.** Within the window the link is still a bearer link, not bound to a browser, and can be
used more than once; Meta and Google connect a single account with no confirmation page (LinkedIn
names the Zoma account and waits for Connect).
