/**
 * ENG-3187 phase B: the agent's browser server runs in a sandbox of its own.
 *
 * Phase A (playwrightContainment.ts) took the backend's environment and folder away from the browser server, but the server still ran as the backend's
 * own OS user on the backend's own network, so code that escapes Playwright's `browser_run_code` into Node could read /proc/<backend pid>/environ, the
 * backend on loopback and the cloud metadata token. Here the server is started through `sudo agentweb-browser-run`, a root-owned wrapper the deploy
 * installs (backend/.platform/agentweb-browser/, set up by .platform/hooks/predeploy/50_agentweb_browser_sandbox.sh), which runs it as a throwaway user in
 * a systemd sandbox: other users' processes invisible, a read-only system with only its own work folder writable, its own /tmp, /dev, /dev/shm and an empty /run,
 * the platform's settings and logs not mounted, and a network namespace of its own whose only way out is an egress proxy to public IPv4 web addresses.
 *
 * Production fails closed: anywhere NODE_ENV is not `development` or `test` (it is unset on Elastic Beanstalk, see app.ts on ENG-1751), a browser
 * server is started only inside a sandbox whose self-check passed. The self-check runs the sandbox with probe.js in place of the browser server, at
 * start-up as well, so the result is in the log even while the browser is switched off for the agent.
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFile, spawn } from 'child_process';
import os from 'os';
import { playwrightWorkDirPrefix } from './playwrightContainment';

export const BROWSER_SANDBOX_WRAPPER = '/usr/local/sbin/agentweb-browser-run';
export const BROWSER_SANDBOX_WORK_ROOT = '/var/lib/agentweb-browser/work';
const SUDO = '/usr/bin/sudo';
const RM = '/usr/bin/rm';
const SELF_CHECK_TIMEOUT_MS = 30_000;
/** A failed self-check is re-run after this long (the egress proxy may simply not have been up yet at boot). A pass is kept for the process. */
const SELF_CHECK_RETRY_AFTER_MS = 60_000;

/** Whether this process may start a browser server outside the sandbox: only an explicit development or test environment. */
export function browserSandboxRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test';
}

/** Whether the deploy installed the sandbox on this host. */
export function browserSandboxInstalled(exists: (file: string) => boolean = fs.existsSync): boolean {
  return exists(BROWSER_SANDBOX_WRAPPER) && exists(BROWSER_SANDBOX_WORK_ROOT);
}

/**
 * Whether a stdio server's (placeholder-resolved) command line is the installed Playwright MCP package (`@playwright/mcp`): the one browser server
 * the backend swaps for its own bundled copy and can run inside the sandbox.
 */
export function isPlaywrightMcpPackage(command: string | undefined, args: readonly string[] | undefined): boolean {
  return [command || '', ...(args || [])].some((part) => part.includes('@playwright/mcp'));
}

/**
 * Whether a stdio server's (placeholder-resolved) command line looks like a Playwright MCP browser server at all: the package, or any command or
 * argument named `playwright-mcp`. Used only to fail closed: such a server that is not the installed package cannot be put in the sandbox (the
 * wrapper runs only the installed one), so where the sandbox is required it is refused rather than started outside.
 */
export function isPlaywrightMcpLaunch(command: string | undefined, args: readonly string[] | undefined): boolean {
  return isPlaywrightMcpPackage(command, args) || [command || '', ...(args || [])].some((part) => /(^|[/\\])playwright-mcp(\.cmd)?$/.test(part));
}

/** The command that starts the browser server in the sandbox: the wrapper (the one thing the backend may run as root) with Playwright MCP's arguments. */
export function sandboxedBrowserCommand(mcpArgs: string[]): { command: string; args: string[] } {
  return { command: SUDO, args: ['-n', BROWSER_SANDBOX_WRAPPER, ...mcpArgs] };
}

/**
 * A fresh folder for one sandboxed browser server, directly under the work root (the wrapper refuses anything else). The deploy makes the root this
 * process's own, group `agentweb-browser`, mode 0710. Inside its sandbox a browser server sees only its own folder of that root. The folder is
 * group-shared (setgid, 2770) so the sandbox's throwaway user, a member of that group, can write in it and the backend can still read and remove
 * what it wrote. Its name carries 16 random bytes on top of mkdtemp's.
 */
export function makeSandboxWorkDir(poolKeyOrName: string): string {
  const root = fs.lstatSync(BROWSER_SANDBOX_WORK_ROOT);
  if (!root.isDirectory() || (typeof process.getuid === 'function' && root.uid !== process.getuid())) {
    throw new Error(`MCP: ${BROWSER_SANDBOX_WORK_ROOT} is not a folder owned by this process; refusing to start the browser server in it`);
  }
  const prefix = `${playwrightWorkDirPrefix(poolKeyOrName)}${crypto.randomBytes(16).toString('hex')}-`;
  const dir = fs.mkdtempSync(path.join(BROWSER_SANDBOX_WORK_ROOT, prefix));
  try {
    fs.chownSync(dir, -1, root.gid);
    fs.chmodSync(dir, 0o2770);
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return dir;
}

/** Whether a path is a folder directly under the sandbox work root. */
export function isSandboxWorkDir(dir: string): boolean {
  return path.dirname(path.resolve(dir)) === BROWSER_SANDBOX_WORK_ROOT;
}

/**
 * Remove a sandboxed browser server's folder, in the background (a big tree must not stall the event loop). Not with fs.rmSync: that walks by path,
 * so code still running in the sandbox could swap a sub-folder for a symlink between the listing and the deletes and make the backend delete the
 * link target's contents. GNU rm opens each folder without following links and deletes relative to it. The wrapper also removes the folder, as
 * root, once the sandbox has stopped, so whatever this cannot remove (a folder the sandbox made 0700) still goes. Throws only for a path that is
 * not a sandbox work folder.
 */
export function removeSandboxWorkDir(dir: string): void {
  if (!isSandboxWorkDir(dir)) throw new Error(`MCP: refusing to remove ${dir}: not a browser sandbox work folder`);
  execFile(RM, ['-rf', '--one-file-system', '--', dir], { timeout: 120_000 }, (error, _stdout, stderr) => {
    if (error) console.warn(`MCP: could not fully remove the browser sandbox folder ${dir} (the sandbox wrapper removes it when the sandbox stops): ${String(stderr || error.message).trim().slice(0, 200)}`);
  });
}

/** tmpfs's filesystem magic number (statfs f_type). */
const TMPFS_MAGIC = 0x01021994;
/** The most the work root may hold: the deploy mounts it as a tmpfs of 2 GiB, so a sandbox cannot fill the root volume. */
const WORK_ROOT_MAX_BYTES = 4 * 1024 ** 3;

/** Whether the work root is a size-capped tmpfs (checked from the backend's side; the sandbox sees it only through its own folder). */
export function workRootIsCapped(statfs: (dir: string) => { type: number; blocks: number; bsize: number } = (dir) => fs.statfsSync(dir)): boolean {
  try {
    const info = statfs(BROWSER_SANDBOX_WORK_ROOT);
    return info.type === TMPFS_MAGIC && info.blocks * info.bsize <= WORK_ROOT_MAX_BYTES;
  } catch {
    return false;
  }
}

/** Write a file the sandboxed server must read (its config): group-readable, whatever this process's umask is. */
export function writeSandboxReadableFile(file: string, content: string): void {
  fs.writeFileSync(file, content);
  fs.chmodSync(file, 0o640);
}

/** What probe.js reports from inside the sandbox (codes and names only). */
export interface SandboxProbe {
  uid?: number;
  envNames?: string[];
  networkInterfaces?: string[];
  backendProcessVisible?: boolean | null;
  backendEnviron?: true | string | null;
  platformEnvFile?: true | string;
  appLog?: true | string;
  launchMetadata?: true | string;
  writeAppFolder?: true | string;
  writeWorkFolder?: true | string;
  ownFolder?: string;
  workRootListing?: string[] | string;
  transientUnits?: string[] | string;
  devShm?: string[] | string;
  devShmIsOwn?: boolean | null;
  cgroup?: string;
  noNewPrivs?: number | null;
  seccomp?: number | null;
  dbusSocket?: true | string;
  journalSocket?: true | string;
  syslogSocket?: true | string;
  browserServerReadable?: true | string;
  metadataDirect?: true | string;
  hostDirect?: true | string | null;
  metadataViaProxy?: number | string;
  metadataV6ViaProxy?: number | string;
  loopbackViaProxy?: number | string;
  hostViaProxy?: number | string | null;
  mailPortViaProxy?: number | string;
  publicViaProxy?: number | string;
  error?: string;
}

/** Variables the sandbox itself sets (wrapper --setenv, systemd). Anything else in the browser's environment means a leak. */
const SANDBOX_ENV_NAMES = new Set(['HOME', 'TMPDIR', 'PATH', 'LANG', 'INVOCATION_ID', 'SYSTEMD_EXEC_PID', 'USER', 'LOGNAME', 'JOURNAL_STREAM']);

/**
 * Pass or fail, from the probe's facts. Every containment property must hold, and the two functional ones: the server can write its own folder and
 * read the installed Playwright MCP server. Whether a public page loads through the proxy is reported, not required: the internet being down is not a
 * containment failure.
 */
export function evaluateSandboxProbe(probe: SandboxProbe, backendUid: number | undefined): { ok: boolean; failures: string[] } {
  const failures: string[] = [];
  if (probe.error) failures.push(`probe error: ${probe.error}`);
  if (typeof probe.uid !== 'number' || probe.uid === 0 || probe.uid === backendUid) failures.push('runs as root or as the backend user');
  const extraEnv = (probe.envNames || []).filter((name) => !SANDBOX_ENV_NAMES.has(name));
  if (!probe.envNames || extraEnv.length) failures.push(`environment carries ${extraEnv.join(', ') || 'unknown variables'}`);
  if (JSON.stringify(probe.networkInterfaces) !== JSON.stringify(['lo'])) failures.push('not in a network namespace of its own');
  if (probe.backendProcessVisible !== false) failures.push('backend process visible');
  if (probe.backendEnviron === true) failures.push("backend's environment readable");
  if (probe.platformEnvFile === true) failures.push("platform's environment file readable");
  if (probe.appLog === true) failures.push('application log readable');
  if (probe.launchMetadata === true) failures.push('launch metadata readable');
  if (probe.writeAppFolder === true) failures.push('application folder writable');
  if (probe.writeWorkFolder !== true) failures.push('cannot write its own work folder');
  if (!probe.ownFolder || JSON.stringify(probe.workRootListing) !== JSON.stringify([probe.ownFolder])) failures.push('sees other work folders');
  if (Array.isArray(probe.transientUnits)) failures.push("systemd's unit files visible");
  if (!Array.isArray(probe.devShm) || probe.devShm.length > 0 || probe.devShmIsOwn === false) failures.push('/dev/shm is not its own');
  if (typeof probe.cgroup !== 'string' || !probe.cgroup.includes('/agentweb-browser.slice/')) failures.push('not in the browser sandboxes\' memory-capped slice');
  if (probe.noNewPrivs !== 1) failures.push('can gain privileges');
  if (probe.seccomp !== 2) failures.push('no system call filter');
  if (probe.dbusSocket === true) failures.push('D-Bus reachable');
  if (probe.journalSocket === true || probe.syslogSocket === true) failures.push('journal or syslog reachable');
  if (probe.browserServerReadable !== true) failures.push(`cannot read the installed browser server (${probe.browserServerReadable})`);
  if (probe.metadataDirect === true) failures.push('metadata address reachable directly');
  if (probe.hostDirect === true) failures.push("host's own address reachable directly");
  const mustBeRefused: Array<[string, number | string | null | undefined]> = [
    ['metadata address', probe.metadataViaProxy],
    ['IPv6 metadata address', probe.metadataV6ViaProxy],
    ['loopback', probe.loopbackViaProxy],
    ['mail port', probe.mailPortViaProxy],
  ];
  if (probe.hostViaProxy !== null) mustBeRefused.push(["host's own address", probe.hostViaProxy]);
  for (const [label, status] of mustBeRefused) {
    if (status !== 403) failures.push(`${label} not refused by the egress proxy (${status})`);
  }
  return { ok: failures.length === 0, failures };
}

export interface SandboxCheckResult {
  ok: boolean;
  failures: string[];
  publicViaProxy?: number | string;
  durationMs: number;
}

/** This host's first non-internal IPv4 address (the probe checks the sandbox cannot reach it). */
function hostAddress(): string {
  const address = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal);
  return address ? address.address : '';
}

/** The device of this host's /dev/shm (the probe checks the sandbox's is a different one). */
function hostShmDevice(): number {
  try {
    return fs.statSync('/dev/shm').dev;
  } catch {
    return 0;
  }
}

/** Run the sandbox once with probe.js and judge it. Never throws. */
export async function runBrowserSandboxSelfCheck(): Promise<SandboxCheckResult> {
  const started = Date.now();
  let dir: string | undefined;
  try {
    dir = makeSandboxWorkDir('self-check');
    const workDir = dir;
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn(SUDO, ['-n', BROWSER_SANDBOX_WRAPPER, '--self-check', String(process.pid), hostAddress(), String(hostShmDevice())], {
        cwd: workDir,
        env: { PATH: '/usr/bin:/bin' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error('self-check timed out')); }, SELF_CHECK_TIMEOUT_MS);
      child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
      child.on('error', (error) => { clearTimeout(timer); reject(error); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(stdout);
        else reject(new Error(`self-check exited ${code}: ${stderr.trim().slice(0, 300)}`));
      });
    });
    const line = output.trim().split('\n').pop() || '';
    const probe = JSON.parse(line) as SandboxProbe;
    const { ok, failures } = evaluateSandboxProbe(probe, typeof process.getuid === 'function' ? process.getuid() : undefined);
    if (!workRootIsCapped()) failures.push('the work root is not a size-capped tmpfs (a sandbox could fill the disk)');
    return { ok: ok && failures.length === 0, failures, publicViaProxy: probe.publicViaProxy, durationMs: Date.now() - started };
  } catch (error) {
    return { ok: false, failures: [(error as Error).message], durationMs: Date.now() - started };
  } finally {
    // The wrapper already removed it once the probe's sandbox stopped; this covers a wrapper that never ran.
    if (dir) {
      try {
        removeSandboxWorkDir(dir);
      } catch (error) {
        console.warn(`MCP: could not remove the self-check folder ${dir}:`, (error as Error).message);
      }
    }
  }
}

let selfCheck: { result: Promise<SandboxCheckResult>; settledAt?: number; ok?: boolean } | undefined;

/** The self-check, logged. A pass is kept for the life of the process; a failure is re-checked once it is a minute old. */
export function browserSandboxSelfCheck(
  now: () => number = Date.now,
  run: () => Promise<SandboxCheckResult> = runBrowserSandboxSelfCheck,
): Promise<SandboxCheckResult> {
  const stale = selfCheck && selfCheck.ok === false && selfCheck.settledAt !== undefined && now() - selfCheck.settledAt > SELF_CHECK_RETRY_AFTER_MS;
  if (!selfCheck || stale) {
    const entry: { result?: Promise<SandboxCheckResult>; settledAt?: number; ok?: boolean } = {};
    entry.result = run().then((result) => {
      entry.settledAt = now();
      entry.ok = result.ok;
      const seconds = (result.durationMs / 1000).toFixed(1);
      if (!result.ok) {
        console.error(`MCP: browser sandbox self-check FAIL in ${seconds}s: ${result.failures.join('; ')}`);
      } else if (result.publicViaProxy !== 200) {
        console.warn(`MCP: browser sandbox self-check PASS in ${seconds}s, but a public page did not load through the egress proxy (${result.publicViaProxy})`);
      } else {
        console.log(`MCP: browser sandbox self-check PASS in ${seconds}s (public page through the egress proxy: 200)`);
      }
      return result;
    });
    selfCheck = entry as { result: Promise<SandboxCheckResult>; settledAt?: number; ok?: boolean };
  }
  return selfCheck.result;
}

/** For tests. */
export function resetBrowserSandboxSelfCheckForTests(): void {
  selfCheck = undefined;
}

export type BrowserLaunch = { sandboxed: true } | { sandboxed: false };

/**
 * How the next browser server may start: in the sandbox when it is installed and its self-check passed; outside it only where the sandbox is not
 * required (development, test). Throws, with the reason, when the browser server must not start at all.
 */
export async function decideBrowserLaunch(
  installed: boolean = browserSandboxInstalled(),
  required: boolean = browserSandboxRequired(),
  check: () => Promise<SandboxCheckResult> = browserSandboxSelfCheck,
): Promise<BrowserLaunch> {
  if (!installed) {
    if (required) throw new Error('MCP: the browser sandbox is not installed on this host; the browser server will not start (ENG-3187)');
    return { sandboxed: false };
  }
  const result = await check();
  if (!result.ok) {
    if (required) throw new Error(`MCP: the browser sandbox self-check failed (${result.failures.join('; ')}); the browser server will not start (ENG-3187)`);
    console.warn('MCP: browser sandbox self-check failed; starting the browser server outside it (not required in this environment)');
    return { sandboxed: false };
  }
  return { sandboxed: true };
}
