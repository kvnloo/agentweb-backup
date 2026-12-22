## ENG-3556: Zoma's boost check no longer blames the customer's setup when Meta's answer can't be read (2026-12-22)

- An answer from Meta without a list was read as an empty list, so `ads_boost_ig_post` said the Instagram account, Page or post was not available. It now gives its existing "Could not read from Meta" error. Nothing was sent to Meta before, and nothing is sent now.
