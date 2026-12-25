## ENG-3762: an X ad post is measured the way X measures it (2026-12-25)

`x_ads_write` AD_POST CREATE counted code points, so a post with a long tracking link was refused, and one with many emoji or Chinese characters passed the preview and could only fail at X. `xPostLength` in `xAdsToolkitWrites.ts` follows twitter-text config v3: a link is 23, an emoji 2, most other scripts 2 a character. Compared once with the twitter-text 3 package, which is not a dependency. Known differences: a link without `http(s)://` or with a non-Latin host is still counted letter by letter.
