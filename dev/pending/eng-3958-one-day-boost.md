## ENG-3958: a one-day boost of an Instagram post reaches Meta with 24 hours left (2026-12-28)

Meta takes a daily budget only when the ad set runs for at least 24 hours, counted when its request arrives (100/1487793).
`ads_boost_ig_post` counted the end from the start of the confirm call, so a one-day boost was a few seconds short after the
campaign had been created, and an empty campaign stayed behind. The end now counts from just before the ad set, plus 5 minutes.
