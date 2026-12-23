## ENG-3572: the pre-push typecheck waits when its memory group is short (2026-12-23)

On Atem all background jobs share `batch.slice`, which Linux slows down above 4.5 GB. A typecheck started while the group is already short stalls past its time limit, and every other job in the group stalls with it. The hook now reads `memory.pressure` of its own cgroup and its parents (only those with a memory limit). At 15% or more of the last 10 seconds it waits up to 3 minutes (`AGENTWEB_PREPUSH_MEMORY_WAIT_MS`), then refuses the push. It never skips the typecheck. If a check runs out of time while memory is short, the message says so. Machines without a limited cgroup (macOS, Windows) behave as before.

`GOGC=30 GOMEMLIMIT=3000MiB` is not the fix: it saved about 0.2 GB and used about five times the processor time.
