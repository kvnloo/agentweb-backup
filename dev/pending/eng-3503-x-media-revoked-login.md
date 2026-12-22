## ENG-3503: X Ads media upload asks for a reconnect when the login is revoked (2026-12-21)

`uploadXMedia` answers X errors itself, so a 401 there never reached the ENG-3502 check in
`xAdsToolkitGateway.ts`, and a revoked login was told to "wait and re-check" forever. Every X step of
MEDIA UPLOAD now asks the gateway's `loginRevoked` on a 401 and, when the login is gone, passes the
401 up so the caller gets the reconnect message and the connection is marked. The gateway asks X
once per call.

On a healthy login, a 401 from the upload status check now returns NEEDS_RECHECK with the
`media_key` instead of "upload the file again". Other statuses are unchanged. The media tools stay
behind `ZOMA_X_ADS_MEDIA_ENABLED`.
