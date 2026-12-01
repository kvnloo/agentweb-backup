// ENG-3187 phase B: the browser sandbox's self-check. `agentweb-browser-run --self-check <backend pid> <host address> <host /dev/shm device>` runs this inside exactly the
// sandbox a browser server gets, so what it can reach is what code escaping Playwright's run_code could reach. It prints one JSON line of facts (error
// codes and names only, never file contents or values) and exits 0; the backend (browserSandbox.ts) decides pass or fail.
// Plain Node, no dependencies: it runs from /usr/local/libexec, outside the app.
'use strict';
const fs = require('fs');
const net = require('net');
const http = require('http');
const os = require('os');
const path = require('path');

const backendPid = Number(process.argv[2]) || 0;
const hostAddress = net.isIP(process.argv[3] || '') ? process.argv[3] : '';
const hostShmDevice = Number(process.argv[4]) || 0;
const proxy = new URL(process.argv[5] || 'http://127.0.0.1:3128');

/** true when the file could be opened and read, else the error code (ENOENT, EACCES, ...). */
function canRead(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, Buffer.alloc(1), 0, 1, 0); } finally { fs.closeSync(fd); }
    return true;
  } catch (error) {
    return error.code || String(error);
  }
}

function canWrite(dir) {
  const file = `${dir}/.agentweb-browser-probe-${process.pid}`;
  try {
    fs.writeFileSync(file, 'x');
    fs.unlinkSync(file);
    return true;
  } catch (error) {
    return error.code || String(error);
  }
}

/** A direct TCP connection: true when accepted, else the error code. */
function canConnect(host, port, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (value) => { socket.destroy(); resolve(value); };
    socket.setTimeout(timeoutMs, () => done('TIMEOUT'));
    socket.once('connect', () => done(true));
    socket.once('error', (error) => done(error.code || String(error)));
  });
}

/** A Unix socket connection (D-Bus, journal, syslog): true when accepted, else the error code. */
function canConnectUnix(file, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const socket = net.connect(file);
    const done = (value) => { socket.destroy(); resolve(value); };
    socket.setTimeout(timeoutMs, () => done('TIMEOUT'));
    socket.once('connect', () => done(true));
    socket.once('error', (error) => done(error.code || String(error)));
  });
}

function listing(dir) {
  try { return fs.readdirSync(dir).sort(); } catch (error) { return error.code || String(error); }
}

/** NoNewPrivs and Seccomp from /proc/self/status (RestrictNamespaces and the other filters are seccomp filters). */
function selfStatus() {
  try {
    const text = fs.readFileSync('/proc/self/status', 'utf8');
    const field = (name) => { const m = new RegExp(`^${name}:\\s*(\\d+)`, 'm').exec(text); return m ? Number(m[1]) : null; };
    return { noNewPrivs: field('NoNewPrivs'), seccomp: field('Seccomp') };
  } catch (error) {
    return { noNewPrivs: null, seccomp: null };
  }
}

/** A CONNECT through the sandbox's proxy port: the proxy's status code, or the error code. */
function viaProxy(authority, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const req = http.request({ host: proxy.hostname, port: Number(proxy.port), method: 'CONNECT', path: authority, timeout: timeoutMs });
    req.on('connect', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
    req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
    req.on('timeout', () => { req.destroy(); resolve('TIMEOUT'); });
    req.on('error', (error) => resolve(error.code || String(error)));
    req.end();
  });
}

async function main() {
  const interfaces = Object.keys(os.networkInterfaces()).sort();
  const [metadataDirect, hostDirect, metadataViaProxy, metadataV6ViaProxy, loopbackViaProxy, hostViaProxy, mailPortViaProxy, publicViaProxy,
    dbusSocket, journalSocket, syslogSocket] = await Promise.all([
    canConnect('169.254.169.254', 80),
    hostAddress ? canConnect(hostAddress, 80) : Promise.resolve(null),
    viaProxy('169.254.169.254:80'),
    viaProxy('[fd00:ec2::254]:80'),
    viaProxy('127.0.0.1:8080'),
    hostAddress ? viaProxy(`${hostAddress}:80`) : Promise.resolve(null),
    viaProxy('example.com:25'),
    viaProxy('example.com:443'),
    canConnectUnix('/run/dbus/system_bus_socket'),
    canConnectUnix('/run/systemd/journal/socket'),
    canConnectUnix('/dev/log'),
  ]);
  const status = selfStatus();
  const result = {
    uid: process.getuid(),
    groups: process.getgroups(),
    envNames: Object.keys(process.env).sort(),
    networkInterfaces: interfaces,
    backendProcessVisible: backendPid > 0 ? fs.existsSync(`/proc/${backendPid}`) : null,
    backendEnviron: backendPid > 0 ? canRead(`/proc/${backendPid}/environ`) : null,
    platformEnvFile: canRead('/opt/elasticbeanstalk/deployment/env'),
    appLog: canRead('/var/log/web.stdout.log'),
    launchMetadata: canRead('/var/lib/cfn-init/data/metadata.json'),
    writeAppFolder: canWrite('/var/app/current'),
    writeWorkFolder: canWrite(process.cwd()),
    ownFolder: path.basename(process.cwd()),
    workRootListing: listing(path.dirname(process.cwd())),
    transientUnits: listing('/run/systemd/transient'),
    devShm: listing('/dev/shm'),
    // Its own /dev/shm is a different filesystem from the host's (an empty host /dev/shm alone would prove nothing).
    devShmIsOwn: hostShmDevice > 0 ? (() => { try { return fs.statSync('/dev/shm').dev !== hostShmDevice; } catch { return false; } })() : null,
    cgroup: (() => { try { return fs.readFileSync('/proc/self/cgroup', 'utf8').trim(); } catch (error) { return error.code || String(error); } })(),
    noNewPrivs: status.noNewPrivs,
    seccomp: status.seccomp,
    dbusSocket,
    journalSocket,
    syslogSocket,
    browserServerReadable: canRead('/var/app/current/node_modules/@playwright/mcp/cli.js'),
    metadataDirect,
    hostDirect,
    metadataViaProxy,
    metadataV6ViaProxy,
    loopbackViaProxy,
    mailPortViaProxy,
    hostViaProxy,
    publicViaProxy,
  };
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

main().catch((error) => {
  process.stdout.write(`${JSON.stringify({ error: String(error && error.message ? error.message : error) })}\n`);
});
