## ENG-3234: Zoma emails and browser pages carry the zomamcp.com look (2026-12-03)

- New `backend/src/services/zomaBrandKit.ts`: the site's colours, mark and type, an email frame and a page frame.
- Emails: password reset (Zoma accounts only), waitlist invite, weekly report, measurement report and trial reminder. Links are unchanged; the trial reminder gains the subject as a heading and a clickable cancel link.
- Browser pages: connect steps, account pickers, checkout result, unsubscribe, X Ads result and the measurement report page. The pages' Content-Security-Policy is unchanged (no external requests), so they use system fonts.
- The email logo is `public/zoma-email-logo.png` on the customer portal (`CUSTOMER_FRONTEND_URL`). Ship the portal change first, or emails show the alt text "ZOMA" until it lands.
- AgentWeb and Emma emails are untouched; a test pins the AgentWeb reset email byte for byte.
- Measurement report email: laid out for a person (figure tiles, one block per finding) in `mcp/zomaMeasurementEmail.ts`. The agent-facing `summary` and report data are unchanged; tool names and agent instructions no longer reach the email or the full report page a person opens, and that page's tables fit narrower screens.
- Weekly report email: charts and up/down tones use the Zoma palette instead of Meta blue and Google green.
- Finish pages: politer wording, with "go back to your agent" set apart as the next step. X Ads no longer prints "zoma" in lower case in two of its messages.
- LinkedIn connect page: the Zoma account stands on its own, then the warning, then the account list; the "only reads your accounts" line sits under the button. Nothing about who can connect what has changed.
- The Zoma waitlist invite and the weekly report's docs link now go to https://zomamcp.com instead of the Zoma page inside the AgentWeb docs site.
- Phones: the four-across figure tiles and the email frame are drawn tighter so they fit a 360px screen, and the weekly report puts figures two across once an amount reaches 10,000.
- An expired AgentWeb Meta connect link routes as it did before; only Zoma links are routed after expiry. The measurement email's plain-text part puts Meta's objective codes in words.
