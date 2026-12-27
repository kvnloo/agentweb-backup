## ENG-3912: A website audience can use any pixel event name (2026-12-27)

- `zoma_audiences_write` CREATE with a `website` source takes event names with spaces, hyphens or non-English letters, such as "Schedule Demo". It used to refuse them, although Meta allows them. The preview shows such a name in quotes.
- An empty name, one over 100 characters, one with a line break and a value that isn't text are still refused.
