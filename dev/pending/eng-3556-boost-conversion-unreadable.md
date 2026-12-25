## ENG-3556: Zoma's boost and conversion checks no longer blame the customer's setup when Meta's answer can't be read (2026-12-22)

- An answer from Meta without a list was read as an empty list, so `ads_boost_ig_post` said the Instagram account, Page or post was not available. It now gives its existing "Could not read from Meta" error. Nothing was sent to Meta before, and nothing is sent now.
- The conversion check before an ad set did the same for custom conversions and pixel events. It now gives its existing "Could not check the optimisation event with Meta right now" error. The text in brackets is Meta's own reason when there is one, and a temporary failure is no longer told to try again twice.
