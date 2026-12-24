## ENG-3655: the ad visit is saved even when the new account isn't in the user index yet (2026-12-24)

- `onZomaAccountCreated` tries the `zomaAdVisit` write up to four times over about 21 seconds. `updateUser` finds the account through `UserIdIndex`, which can lag behind a new account. When the write was lost, the later `StartTrial` event was never sent.
