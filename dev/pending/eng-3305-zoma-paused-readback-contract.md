## ENG-3305: Zoma ad-launch PAUSED-default and read-back contract tests (2026-12-10)

- Contract tests: Meta CAMPAIGN/AD_SET/AD creates are sent PAUSED, ACTIVE-on-create is refused, activation is a separate guarded UPDATE.
- Read-back is classified CONFIRMED / MISMATCH / UNCONFIRMED; a read-back without a status field is now UNCONFIRMED (was MISMATCH).
