## ENG-3582: Altered-link tests always alter the link (2026-12-23)

Three Zoma tests replaced the last two characters of a random signed link with a fixed pair, which sometimes left the link valid, so the test failed at random. They now change a character that is always part of the signature. Test-only.
