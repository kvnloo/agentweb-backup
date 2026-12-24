## ENG-3676: A refused custom audience call no longer logs the Meta access token (2026-12-24)

Meta can repeat the access token in its error message. The custom audience log line and ten other Meta log lines that print only that message now cut the token out. They keep Meta's message, and the answer to the caller is the same. The error that `sendCapiLeadEvent` returns has the token cut out too, because the lead form, the CRM relay, the Calendly webhook and the signup log it.
