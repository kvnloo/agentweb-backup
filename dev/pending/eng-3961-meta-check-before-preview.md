## ENG-3961: Meta checks a new campaign, ad set or ad before Zoma shows the preview (2026-12-28)

`meta_ads_write` showed a preview for creates that Meta refuses, such as an ad set under Meta's minimum budget or an interest that no longer exists. The user approved them for nothing. Zoma now sends the same create to Meta with `execution_options: ["validate_only"]` before the preview, as `youtube_ads_write` does with Google. If Meta calls the request invalid (code 100), there is no preview and the answer gives Meta's reason. Without a clear answer (rate limit, timeout, server or login error) the preview goes on as before.

`metaService.checkOnly()` runs the normal create code. While it runs, only GETs and creates on `campaigns`, `adsets` and `ads` leave the server, and those creates always carry `validate_only`; any other write is stopped, because Meta may ignore the option there and carry it out. Edits, creatives and `ads_boost_ig_post` are not checked.
