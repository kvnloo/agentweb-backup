## ENG-3660: X Ads LIST_ACCOUNTS shows connected accounts only, and a cut-off list says so (2026-12-24)

`x_ads_read` LIST_ACCOUNTS returned every ad account the X login can manage. With an account a teammate shared, that included the teammate's other accounts. It now returns only the ad accounts the caller has connected, as LinkedIn's does. X lists stop after 5 pages of 200 rows; a list that X had more of now carries `truncated: true` and a note.
