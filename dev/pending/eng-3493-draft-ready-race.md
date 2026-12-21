## ENG-3493: merge-evidence no longer lets a skipped draft run hide a green ready run (2026-12-21)

- A push to a draft and the ready flip can start two Build runs in the same second. If the draft one got the higher check-suite id, the gate returned NO_EVIDENCE for a green head (#4650).
- The draft check now prefers a run that was not skipped. Failed and cancelled ready runs still block, and a head with only draft runs is still NO_EVIDENCE.
