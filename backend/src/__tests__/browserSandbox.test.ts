/**
 * ENG-3187 phase B: the browser server runs in a sandbox, production fails closed without one, and the egress proxy lets the browser reach public
 * addresses only. These pin the security decisions (what counts as a passing self-check, when the browser may start at all, which addresses the proxy
 * lets through) and the command the backend starts the sandboxed server with. The sandbox itself (systemd, sudo, Chrome) is proven on a real host.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  BROWSER_SANDBOX_WRAPPER,
  browserSandboxRequired,
  decideBrowserLaunch,
  evaluateSandboxProbe,
  sandboxedBrowserCommand,
  SandboxProbe,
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
  browserServerReadable: true,
  metadataDirect: 'ENETUNREACH',
  hostDirect: 'ENETUNREACH',
  metadataViaProxy: 403,
  loopbackViaProxy: 403,
  hostViaProxy: 403,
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
  ])('refuses %s', (address) => {
    expect(egress.isPublicAddress(address)).toBe(false);
  });

  it.each(['8.8.8.8', '93.184.216.34', '1.1.1.1', '2606:4700:4700::1111'])('lets %s through', (address) => {
    expect(egress.isPublicAddress(address)).toBe(true);
  });

  it('refuses a name that resolves to a non-public address, and a literal one', async () => {
    await expect(egress.resolvePublic('localhost')).resolves.toEqual({ refused: expect.stringMatching(/non-public/) });
    await expect(egress.resolvePublic('169.254.169.254')).resolves.toEqual({ refused: 'not a public address' });
    await expect(egress.resolvePublic('[::1]')).resolves.toEqual({ refused: 'not a public address' });
  });

  it('reads the target of a CONNECT or an absolute URL, and refuses a bad port', () => {
    expect(egress.parseTarget('example.com:443', 443)).toEqual({ host: 'example.com', port: 443 });
    expect(egress.parseTarget('example.com', 80)).toEqual({ host: 'example.com', port: 80 });
    expect(egress.parseTarget('[2606:4700::1]:8443', 443)).toEqual({ host: '[2606:4700::1]', port: 8443 });
    expect(egress.parseTarget('example.com:0', 443)).toBeNull();
    expect(egress.parseTarget('example.com:70000', 443)).toBeNull();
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
      'Defaults!/usr/local/sbin/agentweb-browser-run !requiretty',
      'webapp ALL=(root) NOPASSWD: /usr/local/sbin/agentweb-browser-run',
    ]);
  });

  it('gives every browser server its own user and network, and the platform\'s secrets no mount', () => {
    const wrapper = fs.readFileSync(path.join(dir, 'agentweb-browser-run'), 'utf8');
    for (const property of ['DynamicUser=yes', 'PrivateNetwork=yes', 'ProtectProc=invisible', 'ProtectSystem=strict', 'ProtectHome=yes', 'PrivateTmp=yes', 'NoNewPrivileges=yes', 'KillMode=control-group']) {
      expect(wrapper).toContain(`-p ${property}`);
    }
    expect(wrapper).toMatch(/InaccessiblePaths=[^"]*\/opt\/elasticbeanstalk[^"]*\/var\/log/);
  });

  it('keeps the proxy behind the same address rule in the kernel', () => {
    const unit = fs.readFileSync(path.join(dir, 'agentweb-browser-egress.service'), 'utf8');
    for (const range of ['127.0.0.0/8', '169.254.0.0/16', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7']) expect(unit).toMatch(new RegExp(`IPAddressDeny=.*${range.replace(/[./]/g, '\\$&')}`));
    expect(unit).toContain('DynamicUser=yes');
  });

  it('never fails a deployment', () => {
    expect(fs.readFileSync(hook, 'utf8').trimEnd().endsWith('exit 0')).toBe(true);
  });

  it('is not shipped with a temporary or local file', () => {
    expect(fs.readdirSync(dir).sort()).toEqual(['agentweb-browser-egress.service', 'agentweb-browser-run', 'egress-proxy.js', 'launch.js', 'probe.js', 'sudoers']);
    expect(os.EOL).toBe('\n');
  });
});
