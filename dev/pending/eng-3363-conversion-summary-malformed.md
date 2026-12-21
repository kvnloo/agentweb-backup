## ENG-3363: get_conversion_summary errors on a malformed response instead of reporting zeros (2026-12-21)

- When the lead lists or landing pages came back as anything but an array, the tool returned a normal summary full of zeros. It now throws "could not be read. Try again.". An empty array is still a real zero.
- A malformed leads page puts that list in `skipped_lists`, the same as a failed request. A list that breaks on a later page no longer leaves its earlier leads in the landing page counts.
- `accountLock.ts` queues callers of the same account in arrival order (ENG-2840). It does not refuse while the lock is held.
