// ENG-3187 phase B: the browser sandbox's self-check. `agentweb-browser-run --self-check <backend pid> <host address>` runs this inside exactly the
// sandbox a browser server gets, so what it can reach is what code escaping Playwright's run_code could reach. It prints one JSON line of facts (error
// codes and names only, never file contents or values) and exits 0; the backend (browserSandbox.ts) decides pass or fail.
// Plain Node, no dependencies: it runs from /usr/local/libexec, outside the app.
'use strict';
const fs = require('fs');
const net = require('net');
const http = require('http');
const os = require('os');

const backendPid = Number(process.argv[2]) || 0;
const hostAddress = net.isIP(process.argv[3] || '') ? process.argv[3] : '';
const proxy = new URL(process.argv[4] || 'http://127.0.0.1:3128');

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
  const [metadataDirect, hostDirect, metadataViaProxy, loopbackViaProxy, hostViaProxy, publicViaProxy] = await Promise.all([
    canConnect('169.254.169.254', 80),
    hostAddress ? canConnect(hostAddress, 80) : Promise.resolve(null),
    viaProxy('169.254.169.254:80'),
    viaProxy('127.0.0.1:8080'),
    hostAddress ? viaProxy(`${hostAddress}:80`) : Promise.resolve(null),
    viaProxy('example.com:443'),
  ]);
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
    browserServerReadable: canRead('/var/app/current/node_modules/@playwright/mcp/cli.js'),
    metadataDirect,
    hostDirect,
    metadataViaProxy,
    loopbackViaProxy,
    hostViaProxy,
    publicViaProxy,
  };
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

main().catch((error) => {
  process.stdout.write(`${JSON.stringify({ error: String(error && error.message ? error.message : error) })}\n`);
});
