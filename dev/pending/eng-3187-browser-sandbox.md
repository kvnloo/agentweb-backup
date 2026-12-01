## ENG-3187: the agent's browser server runs in a sandbox of its own (phase B) (2026-12-01)

**Why.** Phase A (#4246, #4251) took the backend's environment and working folder away from the Playwright MCP browser server, but the server still ran as the backend's OS user on the backend's network. Code that escapes `browser_run_code`'s Node `vm` could read `/proc/<backend pid>/environ`, call the backend on loopback and get a cloud metadata token. The browser has been switched off for the agent in production since 2026-11-26 (Harsha's decision: `excludeFromAgent` on `playwright` in AW-Settings `mcp_servers`) until this was closed.

**What runs now.** The backend starts the browser server through `sudo /usr/local/sbin/agentweb-browser-run`, the only thing `webapp` may run as root (no PAM session). The wrapper fixes its own `PATH` and starts the server under `systemd-run` with:

- **Identity:** `DynamicUser` (a new throwaway uid each time, in the shared group `agentweb-browser`).
- **Processes and system:** `ProtectProc=invisible`, `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`, `PrivateDevices`, `PrivateIPC`, and a `/dev/shm` tmpfs of its own.
- **Files it can see:** of the work root, only its own folder (`TemporaryFileSystem` plus `BindPaths`). `/run` is an empty tmpfs, so there are no systemd transient unit files, no D-Bus, and no journal or syslog. `InaccessiblePaths` covers `/opt/elasticbeanstalk`, `/var/log`, `/var/lib/cfn-init`, `/etc/cfn`, `/var/app/staging` and `/etc/sudoers.d`.
- **Network:** `PrivateNetwork`, so it has only its own loopback.
- **Kernel limits:** no capabilities, `NoNewPrivileges`, `RestrictNamespaces`, native syscalls only, restricted address families.
- **Resource limits:** `MemoryMax=1536M` (`OOMPolicy=continue`, so one tab running out of memory does not stop the whole browser), `TasksMax=512`, `RuntimeMaxSec=12h`, and `TimeoutStopSec=5s` with `KillMode=control-group`.
- **All sandboxes together:** they share `agentweb-browser.slice` (`MemoryMax=4G`, `TasksMax=2048`), so a few heavy sessions cannot push the backend into an out-of-memory kill.
- **Disk:** the work root is a 2 GiB tmpfs (its own mount unit), so a sandbox cannot fill the root volume. The wrapper refuses to start if the work root is not mounted.
- **Cleanup:** once the unit has stopped, the wrapper removes the session's folder as root, including anything the backend's user could not enter.

**The way out.** Its only way out is `agentweb-browser-egress.service`, a small CONNECT/HTTP proxy on the Unix socket `/var/lib/agentweb-browser/egress/proxy.sock`. `launch.js` forwards the sandbox's own `127.0.0.1:3128` to it, and Playwright MCP gets `--proxy-server`.

The proxy runs as the static user `agentweb-egress`, which owns that folder (mode 0750, group `agentweb-browser`). Sandboxes can use the socket but cannot replace it. The folder is not a systemd `RuntimeDirectory`: one of those is recreated on every proxy restart and would strand running sandboxes on the deleted copy. The proxy:

- reaches only public IPv4 addresses on web ports (80, 443, 8080, 8443), and refuses IPv6 entirely along with this host's own addresses;
- resolves every name itself and refuses if any answer is not allowed, then connects to the address it checked;
- survives hostile responses, with idle timeouts and a connection cap;
- uses a fresh upstream connection per plain-http request;
- passes the tail of a response before closing;
- exits if it cannot listen.

Its own unit repeats the rule in the kernel (`IPAddressDeny` of the private, loopback and link-local IPv4 ranges and all of IPv6; DNS to the resolver is allowed). The proxy uses the instance's network identity, as the browser always did: anything that trusts the instance's public or NAT address also trusts the browser.

**Install.** All of this lives in `backend/.platform/agentweb-browser/` and is installed by `.platform/hooks/predeploy/50_agentweb_browser_sandbox.sh` on every application deploy (prod-3 deploys are immutable, so that means every fresh instance). The hook stops at the first failed step and never fails the deploy. Its line, `agentweb-browser-sandbox: installed` or `NOT installed …`, is in `/var/log/eb-hooks.log`. The backend side is `backend/src/mcp/client/browserSandbox.ts`. Sandbox folders are removed with GNU `rm -rf --one-file-system`, which does not follow links the sandbox may plant (`fs.rmSync` walks by path).

**Fail-closed.** Anywhere `NODE_ENV` is not `development` or `test`, a browser server starts only inside the sandbox, and only after the sandbox's self-check passed. That includes Elastic Beanstalk, where `NODE_ENV` is unset, and a local `npm run dev` without `NODE_ENV=development`. This is checked both when the launch is decided and in `createStdioTransport` itself, on the resolved command line, recognising the server by package or bin name.

The self-check runs `probe.js` in the same sandbox, and from the backend's side also checks that the work root is a size-capped tmpfs. It runs once at start-up and again on the next launch if a failure is more than a minute old. It logs one of:

- `MCP: browser sandbox self-check PASS in 0.6s (public page through the egress proxy: 200)`;
- a warning, when the sandbox holds but a public page did not load;
- `… FAIL …: <what failed>`.

**Proven on an AL2023 host** (the test instance, 2026-12-01; systemd 252 like prod-3), with real Chrome 158 and @playwright/mcp 0.0.70 driven through the wrapper as `webapp`. From inside `browser_run_code`, via the `vm` escape:

- it ran as a dynamic uid with only the sandbox's 8 variables;
- the backend process and the platform's env file were unreachable;
- the work root listed only its own folder;
- `/run/systemd/transient` and D-Bus did not exist;
- `/dev/shm` was empty (its own);
- `unshare -U` was refused;
- the metadata address, the host's address and loopback got ENETUNREACH directly and 403 through the proxy;
- public https pages and plain http (`http://example.com`) loaded, including after the egress proxy was restarted mid-session;
- on close, no unit or Chrome process was left, and a 0700 sub-folder the sandbox made was removed with its session folder.

The bundled real module passed its self-check in 0.6 s. With `PrivateNetwork` and `ProtectProc` removed from the installed wrapper, the self-check failed and the launch was refused.

**Not covered.**

- Chrome still runs with `--no-sandbox` and site isolation off (the stealth settings); the systemd sandbox is the boundary.
- All sandboxes share one proxy, whose connection cap is not per session, so one session could hold every slot. They also share the 2 GiB work tmpfs, so one or two sessions could fill it and make other sessions' screenshots and downloads fail until they end.
- The proxy allows ports 80, 443, 8080 and 8443. prod-3's security group allows only port 80, and only from its load balancer, so the instance's own public address is not reachable on the backend's port 8080.
- `http://neverssl.com` shows `ERR_BLOCKED_BY_CLIENT` with or without the sandbox (Playwright's behaviour).

**After deploy.**

- `agentweb-browser-sandbox: installed` in `/var/log/eb-hooks.log`.
- `MCP: browser sandbox self-check PASS` in CloudWatch `/aws/elasticbeanstalk/Agentweb-backend-env-prod-3/var/log/web.stdout.log`.

Turning the browser back on for the agent is a separate decision (Harsha/Yugo, AW-Settings).

**Rollback.** Revert the PR. The next immutable deploy lands on a fresh instance without the sandbox, and the reverted backend no longer calls it. The browser then runs as before this PR (phase A only).
