## ENG-3662: A creative read or ad preview that Meta refuses answers with a next step (2026-12-24)

`meta_ads_read` GET and PREVIEW on `AD_CREATIVE` answered 500 without a next step when Meta refused them. They now answer 400 with Meta's message and a next step; an expired login asks the user to reconnect Meta, and a temporary Meta failure says to try again. A Meta read that needs the user to fix the connection, such as a campaign read without the `ads_read` permission, also said "internal error, report it rather than retrying". It now gives the fix, and leaves a failed-call row with `auth`.
