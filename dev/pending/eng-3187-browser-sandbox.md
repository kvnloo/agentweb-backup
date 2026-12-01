## ENG-3187: the agent's browser server runs in a sandbox of its own (phase B) (2026-12-01)

Phase A (#4246, #4251) took the backend's environment and working folder away from the Playwright MCP browser server, but the server still ran as the backend's OS user on the backend's network. Code that escapes `browser_run_code`'s Node `vm` could read `/proc/<backend pid>/environ`, call the backend on loopback and get a cloud metadata token. The browser has been switched off for the agent in production since 2026-11-26 (Harsha's decision, `excludeFromAgent` on `playwright` in AW-Settings `mcp_servers`) until this was closed.

**What runs now.** The backend starts the browser server through `sudo /usr/local/sbin/agentweb-browser-run` (the only thing `webapp` may run as root). The wrapper starts it under `systemd-run` with:

- `DynamicUser` (a new throwaway uid each time, in the shared group `agentweb-browser`);
- `ProtectProc=invisible`, `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`;
- `InaccessiblePaths` for `/opt/elasticbeanstalk`, `/var/log`, `/var/lib/cfn-init`, `/etc/cfn`, `/var/app/staging` and `/etc/sudoers.d`;
- `PrivateNetwork` (only its own loopback), no capabilities, and `KillMode=control-group`.

Its only way out is `agentweb-browser-egress.service`, a small CONNECT/HTTP proxy on a Unix socket. `launch.js` forwards the sandbox's own `127.0.0.1:3128` to that socket, and Playwright MCP gets `--proxy-server`. The proxy resolves every name itself, refuses if any answer is not a public address, and connects to the address it checked. Its own unit repeats the rule in the kernel (`IPAddressDeny`, with DNS to the resolver allowed).

Each sandbox has its own network namespace, so the DevTools port Playwright opens on loopback is no longer reachable from other browser servers either.

**Files.** All of the above lives in `backend/.platform/agentweb-browser/` and is installed by `.platform/hooks/predeploy/50_agentweb_browser_sandbox.sh` on every application deploy. The hook never fails the deploy. The backend side is `backend/src/mcp/client/browserSandbox.ts`.

**Fail-closed.** Anywhere `NODE_ENV` is not `development` or `test` (it is unset on Elastic Beanstalk), a browser server starts only inside the sandbox, and only after the sandbox's self-check passed. The self-check runs `probe.js` in the same sandbox once per process at start-up and logs one line:

- `MCP: browser sandbox self-check PASS in 0.6s (public page through the egress proxy: 200)`, or
- `... FAIL ...: <what failed>`.

Missing sandbox or failed check: the browser server does not start (`createTransport` throws). The test environment (`NODE_ENV=development`, no sandbox installed) keeps the old path.

**Proven on an AL2023 host (the test instance, 2026-12-01; same OS and systemd 252 as prod-3), with real Chrome 158 and @playwright/mcp 0.0.70 driven through the wrapper as `webapp`.** From inside `browser_run_code`, using the `vm` escape:

- the uid was a dynamic one, with only the sandbox's 8 variables;
- `/proc/<backend pid>/environ` returned ENOENT (the process is invisible) and the platform env file EACCES;
- a raw socket to 169.254.169.254 got ENETUNREACH;
- `page.request` / `page.goto` to the metadata address, the backend's loopback port and the host's own address got 403 from the proxy;
- public https pages and plain http (`http://example.com`) loaded, and a screenshot landed in the work folder readable by the backend;
- on close, the unit and every Chrome process were gone and the folder was removed by the backend.

The real compiled module ran on the host with the sandbox intact and the self-check passed. With `PrivateNetwork` and `ProtectProc` removed from the installed wrapper, the self-check failed ("not in a network namespace of its own; backend process visible") and the launch was refused.

**Not covered.**

- Every sandbox shares the group `agentweb-browser`. Work folders are created mode 2770 under a root a browser server cannot list, so it would need to know another folder's random name.
- `/dev/shm` is shared, but each Chrome's files there belong to its own dynamic uid.
- Chrome still runs with `--no-sandbox` and site isolation off (the stealth settings); the systemd sandbox is the boundary.
- `http://neverssl.com` shows ERR_BLOCKED_BY_CLIENT with or without the sandbox (Playwright's own behaviour, not this change).

**After deploy.** Look for the self-check line in CloudWatch (`/aws/elasticbeanstalk/Agentweb-backend-env-prod-3/var/log/web.stdout.log`) and `agentweb-browser-sandbox: installed` in the deploy log. Turning the browser back on for the agent is a separate decision (Harsha/Yugo, AW-Settings).

**Rollback.** Revert the PR. The installed files stay on the instance but are unused once the backend no longer calls the wrapper. To remove them: `systemctl disable --now agentweb-browser-egress`, then delete `/etc/sudoers.d/agentweb-browser`, `/usr/local/sbin/agentweb-browser-run`, `/usr/local/libexec/agentweb-browser`, `/etc/systemd/system/agentweb-browser-egress.service` and `/var/lib/agentweb-browser`. An instance replacement also clears them.
