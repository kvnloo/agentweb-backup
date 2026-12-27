## ENG-3918: The check for a pixel's own event reads Meta's stats again before it refuses (2026-12-27)

- Meta's pixel stats sometimes leave events out, with status 200 and no error, so Zoma refused an ad set for an event the pixel had reported. The check now reads the stats up to three times and refuses only when the event is in none of the answers. The texts are the same.
