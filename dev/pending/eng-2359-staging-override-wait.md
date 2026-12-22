## ENG-2359: staging override script waits long enough and names what it left on (2026-12-22)

- `.github/scripts/staging-env-override.sh` waited 15 minutes for Ready, but a staging update has taken 22. The default is now 40 minutes.
- A `set` that times out now says the override is still on and prints the `restore` command.
- Found because a proof run on 2026-12-18 stopped partway and left lead-magnet execute disabled on staging for almost four days.
