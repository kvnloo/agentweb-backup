## ENG-3791: a new part in the signed Zoma sign-up link needs two deploys (2026-12-26)

`readSignupIntent` refuses any link with a segment it does not know, so a server without the change tells people "This sign-up link has expired". Old and new servers run side by side during a deploy, and links live for an hour, so a rollback has the same effect.

Teach the server to read the new segment first, and add it to links in a later deploy. ENG-3791 does the first half for "who picked Zoma" (`c` plus one letter, accepted and ignored); #4958 does the second.
