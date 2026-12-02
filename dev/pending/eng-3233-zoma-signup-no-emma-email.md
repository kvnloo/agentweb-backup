## ENG-3233: a Zoma signup no longer gets Emma's introduction email (2026-12-02)

A person who signed up through a Zoma connector ("Continue with Google" from claude.ai) received Emma's team introduction email. Both send sites in `backend/src/controllers/auth.ts` (password register and the customer-portal Google callback) now also require `!zomaSignup`. No replacement email is sent. Emma signups and the partner-portal path are unchanged. The sign-in screens are fixed in agentweb-customer-portal under the same ticket.

The introduction email is skipped altogether when `NODE_ENV=development`, so a test env cannot show this change; it is covered by tests and needs a fresh signup on prod to confirm.

Rollback: revert the merge commit.
