## ENG-3695: Meta monitoring keeps access tokens out of the log and the alert email (2026-12-24)

When Meta refuses a call and repeats the access token in its message, the tracking monitor, the conversion checks, the alert context and the launch check now cut the token out with `metaErrorForLog`. The "Meta connection expired" email and the text of a blocked launch do the same. The rest of Meta's message stays.
