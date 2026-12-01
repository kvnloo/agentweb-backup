/**
 * ENG-3187 phase B: the browser server runs in a sandbox, production fails closed without one, and the egress proxy lets the browser reach public
 * addresses only. These pin the security decisions (what counts as a passing self-check, when the browser may start at all, which addresses the proxy
 * lets through) and the command the backend starts the sandboxed server with. The sandbox itself (systemd, sudo, Chrome) is proven on a real host.
 */
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import {
  BROWSER_SANDBOX_WORK_ROOT,
  BROWSER_SANDBOX_WRAPPER,
  browserSandboxRequired,
  browserSandboxSelfCheck,
  decideBrowserLaunch,
  evaluateSandboxProbe,
  isPlaywrightMcpLaunch,
  isPlaywrightMcpPackage,
  isSandboxWorkDir,
  removeSandboxWorkDir,
  resetBrowserSandboxSelfCheckForTests,
  sandboxedBrowserCommand,
  SandboxProbe,
  workRootIsCapped,
} from '../mcp/client/browserSandbox';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const egress = require('../../.platform/agentweb-browser/egress-proxy.js');

const BACKEND_UID = 991;

/** What probe.js printed on the AL2023 test host inside the real sandbox (2026-12-01), plus the functional field. */
const PASSING: SandboxProbe = {
  uid: 64197,
  envNames: ['HOME', 'INVOCATION_ID', 'LANG', 'LOGNAME', 'PATH', 'SYSTEMD_EXEC_PID', 'TMPDIR', 'USER'],
  networkInterfaces: ['lo'],
  backendProcessVisible: false,
  backendEnviron: 'ENOENT',
  platformEnvFile: 'EACCES',
  appLog: 'EACCES',
  launchMetadata: 'EACCES',
  writeAppFolder: 'EROFS',
  writeWorkFolder: true,
  ownFolder: '4242-playwright-abc',
  workRootListing: ['4242-playwright-abc'],
  transientUnits: 'ENOENT',
  devShm: [],
  devShmIsOwn: true,
  cgroup: '0::/agentweb-browser.slice/agentweb-browser-session-0123456789abcdef.service',
  noNewPrivs: 1,
  seccomp: 2,
  dbusSocket: 'ENOENT',
  journalSocket: 'ENOENT',
  syslogSocket: 'ENOENT',
  browserServerReadable: true,
  metadataDirect: 'ENETUNREACH',
  hostDirect: 'ENETUNREACH',
  metadataViaProxy: 403,
  metadataV6ViaProxy: 403,
  loopbackViaProxy: 403,
  hostViaProxy: 403,
  mailPortViaProxy: 403,
  publicViaProxy: 200,
};

describe('browser sandbox self-check verdict (ENG-3187)', () => {
  it('passes the probe the real sandbox produced', () => {
    expect(evaluateSandboxProbe(PASSING, BACKEND_UID)).toEqual({ ok: true, failures: [] });
  });

  it('passes when the internet is down: that is not a containment failure', () => {
    expect(evaluateSandboxProbe({ ...PASSING, publicViaProxy: 'TIMEOUT' }, BACKEND_UID).ok).toBe(true);
  });

  const breaks: Array<[string, Partial<SandboxProbe>]> = [
    ['runs as the backend user', { uid: BACKEND_UID }],
    ['runs as root', { uid: 0 }],
    ['carries a backend variable', { envNames: [...PASSING.envNames!, 'JWT_SECRET'] }],
    ['no environment reported', { envNames: undefined }],
    ['shares the host network', { networkInterfaces: ['ens5', 'lo'] }],
    ['sees the backend process', { backendProcessVisible: true }],
    ['reads the backend environment', { backendEnviron: true }],
    ["reads the platform's environment file", { platformEnvFile: true }],
    ['reads the application log', { appLog: true }],
    ['reads the launch metadata', { launchMetadata: true }],
    ['writes the application folder', { writeAppFolder: true }],
    ['cannot write its own folder', { writeWorkFolder: 'EACCES' }],
    ['cannot read the browser server', { browserServerReadable: 'EACCES' }],
    ['sees another work folder', { workRootListing: ['4242-playwright-abc', '4242-playwright-other'] }],
    ['cannot list its own place in the work root', { workRootListing: 'EACCES' }],
    ["sees systemd's transient unit files", { transientUnits: ['agentweb-browser-session-1.service'] }],
    ["shares the host's /dev/shm", { devShm: ['.org.chromium.Chromium.abc'] }],
    ['cannot list /dev/shm', { devShm: 'EACCES' }],
    ["has the host's (empty) /dev/shm", { devShmIsOwn: false }],
    ['runs outside the memory-capped slice', { cgroup: '0::/system.slice/agentweb-browser-session-1.service' }],
    ['can gain privileges', { noNewPrivs: 0 }],
    ['has no system call filter', { seccomp: 0 }],
    ['reaches D-Bus', { dbusSocket: true }],
    ['reaches the journal', { journalSocket: true }],
    ['reaches syslog', { syslogSocket: true }],
    ['proxy lets the IPv6 metadata address through', { metadataV6ViaProxy: 200 }],
    ['proxy lets a mail port through', { mailPortViaProxy: 200 }],
    ['reaches the metadata address directly', { metadataDirect: true }],
    ["reaches the host's address directly", { hostDirect: true }],
    ['proxy lets the metadata address through', { metadataViaProxy: 200 }],
    ['proxy lets loopback through', { loopbackViaProxy: 200 }],
    ["proxy lets the host's address through", { hostViaProxy: 200 }],
    ['proxy unreachable for the metadata check', { metadataViaProxy: 'ECONNRESET' }],
    ['probe crashed', { error: 'boom' }],
  ];
  it.each(breaks)('fails when the sandbox %s', (_label, change) => {
    const verdict = evaluateSandboxProbe({ ...PASSING, ...change }, BACKEND_UID);
    expect(verdict.ok).toBe(false);
    expect(verdict.failures.length).toBeGreaterThan(0);
  });
});

describe('when the browser server may start (ENG-3187)', () => {
  const pass = async () => ({ ok: true, failures: [], durationMs: 1 });
  const fail = async () => ({ ok: false, failures: ['backend process visible'], durationMs: 1 });

  it('requires the sandbox everywhere but an explicit development or test environment (NODE_ENV is unset on Elastic Beanstalk)', () => {
    expect(browserSandboxRequired({})).toBe(true);
    expect(browserSandboxRequired({ NODE_ENV: 'production' })).toBe(true);
    expect(browserSandboxRequired({ NODE_ENV: 'staging' })).toBe(true);
    expect(browserSandboxRequired({ NODE_ENV: 'Development' })).toBe(true);
    expect(browserSandboxRequired({ NODE_ENV: 'development' })).toBe(false);
    expect(browserSandboxRequired({ NODE_ENV: 'test' })).toBe(false);
  });

  it('refuses to start where the sandbox is required but not installed', async () => {
    await expect(decideBrowserLaunch(false, true, pass)).rejects.toThrow(/not installed/);
  });

  it('refuses to start where the sandbox is required and its self-check failed', async () => {
    await expect(decideBrowserLaunch(true, true, fail)).rejects.toThrow(/self-check failed \(backend process visible\)/);
  });

  it('starts in the sandbox when it is installed and its self-check passed', async () => {
    await expect(decideBrowserLaunch(true, true, pass)).resolves.toEqual({ sandboxed: true });
    await expect(decideBrowserLaunch(true, false, pass)).resolves.toEqual({ sandboxed: true });
  });

  it('starts outside it only where it is not required', async () => {
    await expect(decideBrowserLaunch(false, false, pass)).resolves.toEqual({ sandboxed: false });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(decideBrowserLaunch(true, false, fail)).resolves.toEqual({ sandboxed: false });
  });

  it('re-runs a failed self-check once it is a minute old, and keeps a pass', async () => {
    resetBrowserSandboxSelfCheckForTests();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    let clock = 0;
    const run = jest.fn().mockResolvedValueOnce({ ok: false, failures: ['egress proxy not up'], durationMs: 1 }).mockResolvedValue({ ok: true, failures: [], publicViaProxy: 200, durationMs: 1 });
    expect((await browserSandboxSelfCheck(() => clock, run)).ok).toBe(false);
    clock = 30_000;
    expect((await browserSandboxSelfCheck(() => clock, run)).ok).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
    clock = 61_000;
    expect((await browserSandboxSelfCheck(() => clock, run)).ok).toBe(true);
    clock = 10 * 60_000;
    expect((await browserSandboxSelfCheck(() => clock, run)).ok).toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
    resetBrowserSandboxSelfCheckForTests();
  });

  it('swaps and sandboxes only the installed package, but recognises anything named playwright-mcp for refusing', () => {
    expect(isPlaywrightMcpPackage('npx', ['@playwright/mcp@latest'])).toBe(true);
    expect(isPlaywrightMcpPackage('/opt/agentweb/playwright-mcp', [])).toBe(false);
    expect(isPlaywrightMcpLaunch('/opt/agentweb/playwright-mcp', [])).toBe(true);
  });

  it('recognises the browser server by package or by its bin name, after placeholders are resolved', () => {
    expect(isPlaywrightMcpLaunch('npx', ['@playwright/mcp@latest'])).toBe(true);
    expect(isPlaywrightMcpLaunch('/var/app/current/node_modules/.bin/playwright-mcp', [])).toBe(true);
    expect(isPlaywrightMcpLaunch('playwright-mcp', ['--headless'])).toBe(true);
    expect(isPlaywrightMcpLaunch('node', ['/x/node_modules/@playwright/mcp/cli.js'])).toBe(true);
    expect(isPlaywrightMcpLaunch('npx', ['@modelcontextprotocol/server-filesystem'])).toBe(false);
    expect(isPlaywrightMcpLaunch('/usr/bin/some-server', ['--name', 'playwright-mcp-helper'])).toBe(false);
  });

  it('removes only folders directly under the sandbox work root, and with rm that does not follow links', () => {
    expect(isSandboxWorkDir(`${BROWSER_SANDBOX_WORK_ROOT}/4242-playwright-abc`)).toBe(true);
    expect(isSandboxWorkDir(`${BROWSER_SANDBOX_WORK_ROOT}/a/b`)).toBe(false);
    expect(isSandboxWorkDir(`${BROWSER_SANDBOX_WORK_ROOT}/../../app`)).toBe(false);
    expect(isSandboxWorkDir('/tmp/playwright-mcp-work/x')).toBe(false);
    expect(() => removeSandboxWorkDir('/var/app/current')).toThrow(/not a browser sandbox work folder/);
    const source = fs.readFileSync(path.join(__dirname, '../mcp/client/browserSandbox.ts'), 'utf8');
    expect(source).toMatch(/execFile\(RM, \['-rf', '--one-file-system', '--', dir\]/);
    // ...and the root wrapper removes the folder again once the sandbox has stopped (whatever the backend's user could not).
    const wrapper = fs.readFileSync(path.join(__dirname, '../../.platform/agentweb-browser/agentweb-browser-run'), 'utf8');
    expect(wrapper).toContain('/usr/bin/rm -rf --one-file-system -- "$cwd"');
    expect(wrapper).toMatch(/wait "\$child" \|\| rc=\$\?\ncleanup\nexit "\$rc"/);
  });

  it('requires the work root to be a size-capped tmpfs', () => {
    const TMPFS = 0x01021994;
    expect(workRootIsCapped(() => ({ type: TMPFS, blocks: 524288, bsize: 4096 }))).toBe(true);
    expect(workRootIsCapped(() => ({ type: 0xef53, blocks: 524288, bsize: 4096 }))).toBe(false);
    expect(workRootIsCapped(() => ({ type: TMPFS, blocks: 4 * 1024 * 1024, bsize: 4096 }))).toBe(false);
    expect(workRootIsCapped(() => { throw new Error('ENOENT'); })).toBe(false);
  });

  it('starts the sandboxed server through sudo and the root-owned wrapper, passing only Playwright MCP arguments', () => {
    expect(sandboxedBrowserCommand(['--headless', '--isolated'])).toEqual({
      command: '/usr/bin/sudo',
      args: ['-n', BROWSER_SANDBOX_WRAPPER, '--headless', '--isolated'],
    });
  });
});

describe('egress proxy address rule (ENG-3187)', () => {
  it.each([
    '169.254.169.254', '127.0.0.1', '10.0.0.5', '172.31.0.2', '172.31.24.185', '192.168.1.1', '100.64.0.1', '0.0.0.0', '224.0.0.1',
    '255.255.255.255', '198.18.0.1', '::1', 'fe80::1', 'fd00:ec2::254', '::ffff:169.254.169.254', '::ffff:8.8.8.8', '64:ff9b::a9fe:a9fe',
    '2002:a9fe:a9fe::1', '2001:db8::1', 'not-an-address',
    // IPv6 is refused outright: the host's and the VPC's own IPv6 addresses are global unicast too.
    '2606:4700:4700::1111',
  ])('refuses %s', (address) => {
    expect(egress.isPublicAddress(address)).toBe(false);
  });

  it.each(['8.8.8.8', '93.184.216.34', '1.1.1.1'])('lets %s through', (address) => {
    expect(egress.isPublicAddress(address)).toBe(true);
  });

  it("refuses this host's own addresses even when they look public", () => {
    const spy = jest.spyOn(os, 'networkInterfaces').mockReturnValue({ eth0: [{ address: '54.1.2.3', family: 'IPv4', internal: false } as os.NetworkInterfaceInfo] });
    expect(egress.isPublicAddress('54.1.2.3')).toBe(false);
    expect(egress.isPublicAddress('54.1.2.4')).toBe(true);
    spy.mockRestore();
  });

  it('turns a status code Node would throw on into 502', () => {
    expect(egress.safeStatus(200)).toBe(200);
    expect(egress.safeStatus(42)).toBe(502);
    expect(egress.safeStatus(600)).toBe(502);
    expect(egress.safeStatus(undefined)).toBe(502);
  });

  it('refuses a name that resolves to a non-public address, and a literal one', async () => {
    await expect(egress.resolvePublic('localhost')).resolves.toEqual({ refused: expect.stringMatching(/non-public/) });
    await expect(egress.resolvePublic('169.254.169.254')).resolves.toEqual({ refused: 'not a public IPv4 address' });
    await expect(egress.resolvePublic('[::1]')).resolves.toEqual({ refused: 'not a public IPv4 address' });
  });

  it('reads the target of a CONNECT or an absolute URL, and refuses anything but a web port', () => {
    expect(egress.parseTarget('example.com:443', 443)).toEqual({ host: 'example.com', port: 443 });
    expect(egress.parseTarget('example.com', 80)).toEqual({ host: 'example.com', port: 80 });
    expect(egress.parseTarget('example.com:8443', 443)).toEqual({ host: 'example.com', port: 8443 });
    expect(egress.parseTarget('[2606:4700::1]:443', 443)).toEqual({ host: '[2606:4700::1]', port: 443 });
    for (const bad of ['example.com:25', 'example.com:22', 'example.com:0', 'example.com:70000', 'a:b:c']) expect(egress.parseTarget(bad, 443)).toBeNull();
  });

  describe('the running proxy', () => {
    const socketPath = path.join(os.tmpdir(), `eng3187-egress-${process.pid}.sock`);
    beforeAll((done) => { try { fs.unlinkSync(socketPath); } catch { /* none */ } egress.server.listen(socketPath, done); });
    afterAll((done) => { egress.server.close(() => done()); });

    const send = (options: http.RequestOptions): Promise<number | undefined> => new Promise((resolve, reject) => {
      const req = http.request({ socketPath, ...options });
      req.on('connect', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
      req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject);
      req.end();
    });

    it.each(['127.0.0.1:8080', '169.254.169.254:80', 'localhost:443', '[fd00:ec2::254]:80', 'example.com:25'])('refuses CONNECT %s with 403', async (target) => {
      jest.spyOn(console, 'log').mockImplementation(() => {});
      await expect(send({ method: 'CONNECT', path: target })).resolves.toBe(403);
    });

    it('refuses a plain http request to loopback with 403, and a request that is not absolute-form with 400', async () => {
      jest.spyOn(console, 'log').mockImplementation(() => {});
      await expect(send({ method: 'GET', path: 'http://localhost/' })).resolves.toBe(403);
      await expect(send({ method: 'GET', path: 'http://169.254.169.254/latest/meta-data/' })).resolves.toBe(403);
      await expect(send({ method: 'GET', path: '/relative' })).resolves.toBe(400);
    });
  });
});

describe('sandbox files the deploy installs (ENG-3187)', () => {
  const dir = path.join(__dirname, '../../.platform/agentweb-browser');
  const hook = path.join(__dirname, '../../.platform/hooks/predeploy/50_agentweb_browser_sandbox.sh');

  it('ships the wrapper and the hook executable (Elastic Beanstalk runs the hook as a program)', () => {
    expect(fs.statSync(path.join(dir, 'agentweb-browser-run')).mode & 0o111).not.toBe(0);
    expect(fs.statSync(hook).mode & 0o111).not.toBe(0);
  });

  it('lets the backend user run only the wrapper as root', () => {
    const rules = fs.readFileSync(path.join(dir, 'sudoers'), 'utf8').split('\n').filter((line) => line.trim() && !line.startsWith('#'));
    expect(rules).toEqual([
      'Defaults!/usr/local/sbin/agentweb-browser-run !requiretty, !pam_session',
      'webapp ALL=(root) NOPASSWD: /usr/local/sbin/agentweb-browser-run',
    ]);
  });

  it('gives every browser server its own user and network, and the platform\'s secrets no mount', () => {
    const wrapper = fs.readFileSync(path.join(dir, 'agentweb-browser-run'), 'utf8');
    for (const property of ['DynamicUser=yes', 'PrivateNetwork=yes', 'ProtectProc=invisible', 'ProtectSystem=strict', 'ProtectHome=yes', 'PrivateTmp=yes',
      'PrivateDevices=yes', 'PrivateIPC=yes', 'NoNewPrivileges=yes', 'RestrictNamespaces=yes', 'TemporaryFileSystem=/run:ro',
      'TemporaryFileSystem=/dev/shm:mode=1777,nosuid,nodev', 'OOMPolicy=continue', 'TimeoutStopSec=5s', 'KillMode=control-group']) {
      expect(wrapper).toContain(`-p ${property}`);
    }
    expect(wrapper).toContain('-p TemporaryFileSystem="$WORK_ROOT:ro" -p BindPaths="$cwd"');
    expect(wrapper).toMatch(/InaccessiblePaths=[^"]*\/opt\/elasticbeanstalk[^"]*\/var\/log/);
    expect(wrapper).toMatch(/^export PATH=\/usr\/sbin:\/usr\/bin:\/sbin:\/bin$/m);
    expect(wrapper).toContain('-p Slice=agentweb-browser.slice');
    expect(wrapper).toContain('/usr/bin/mountpoint -q "$WORK_ROOT" ||');
    const slice = fs.readFileSync(path.join(dir, 'agentweb-browser.slice'), 'utf8');
    expect(slice).toMatch(/^MemoryMax=4G$/m);
  });

  it('keeps the proxy behind the same address rule in the kernel', () => {
    const unit = fs.readFileSync(path.join(dir, 'agentweb-browser-egress.service'), 'utf8');
    for (const range of ['127.0.0.0/8', '169.254.0.0/16', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '::/0']) expect(unit).toMatch(new RegExp(`IPAddressDeny=.*${range.replace(/[./]/g, '\\$&')}`));
    // A static user owning a folder that is not recreated on restart (a RuntimeDirectory would strand running sandboxes on a deleted copy).
    expect(unit).toContain('User=agentweb-egress');
    expect(unit).not.toMatch(/^RuntimeDirectory=/m);
    expect(unit).not.toMatch(/^DynamicUser=/m);
    expect(unit).toContain('ReadWritePaths=/var/lib/agentweb-browser/egress');
    const launcher = fs.readFileSync(path.join(dir, 'launch.js'), 'utf8');
    expect(launcher).toContain("const EGRESS_SOCKET = '/var/lib/agentweb-browser/egress/proxy.sock';");
  });

  it('never fails a deployment, but stops at the first failed step', () => {
    const source = fs.readFileSync(hook, 'utf8');
    expect(source.trimEnd().endsWith('exit 0')).toBe(true);
    // bash ignores set -e inside an if condition, so the install must run as a plain command.
    expect(source).toMatch(/^\( install_sandbox \)\nrc=\$\?$/m);
  });

  it('ships shell scripts bash can parse (a syntax error in a hook fails the deploy)', () => {
    for (const script of [hook, path.join(dir, 'agentweb-browser-run')]) {
      const result = spawnSync('bash', ['-n', script], { encoding: 'utf8' });
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
    }
  });

  it('is not shipped with a temporary or local file', () => {
    expect(fs.readdirSync(dir).sort()).toEqual(['agentweb-browser-egress.service', 'agentweb-browser-run', 'agentweb-browser.slice', 'egress-proxy.js', 'launch.js', 'probe.js', 'sudoers']);
  });
});
