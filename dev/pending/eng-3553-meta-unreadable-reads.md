## ENG-3553: Zoma's Page, Instagram and Ad Library reads no longer say "none" when Meta's answer can't be read (2026-12-22)

- An answer from Meta without a list was read as an empty list, so an agent could tell a user they have no Facebook Pages. These reads now give their existing "Could not read from Meta" error (`requireMetaRows`, from ENG-3543).
