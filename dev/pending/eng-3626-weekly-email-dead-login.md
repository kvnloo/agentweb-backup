## ENG-3626: the weekly email marks a revoked login (2026-12-23)

When the Zoma weekly email can't read a Meta, Google or LinkedIn ad account because the saved login is gone, the connection is marked `needs_reconnect`, as after a failed tool call. The email sends the reader to `zoma_status`, which now has a reconnect link for them. The rules are the ones the tools use: Google's `invalid_grant` and LinkedIn's refused refresh token. For Meta, Meta itself must confirm that the login is gone (ENG-3623).
