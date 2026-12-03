## ENG-3234: Zoma emails and browser pages carry the zomamcp.com look (2026-12-03)

- New `backend/src/services/zomaBrandKit.ts`: the site's colours, mark and type, an email frame and a page frame.
- Emails: password reset (Zoma accounts only), waitlist invite, weekly report, measurement report and trial reminder. Wording and links are unchanged; the trial reminder gains the subject as a heading and a clickable cancel link.
- Browser pages: connect steps, account pickers, checkout result, unsubscribe, X Ads result and the measurement report page. The pages' Content-Security-Policy is unchanged (no external requests), so they use system fonts.
- The email logo is `public/zoma-email-logo.png` on the customer portal (`CUSTOMER_FRONTEND_URL`). Ship the portal change first, or emails show the alt text "ZOMA" until it lands.
- AgentWeb and Emma emails are untouched; a test pins the AgentWeb reset email byte for byte.
