// ENG-3187 phase B: the only way out of the browser sandbox. Each browser server runs in a network namespace of its own (systemd PrivateNetwork:
// nothing but its own loopback), so it cannot reach this host's services, the cloud metadata address or the private network. Its traffic leaves
// through this proxy, which listens on a Unix socket (agentweb-browser-run's launcher forwards the browser's 127.0.0.1 proxy port to it) and
// connects only to public IPv4 addresses on web ports: it resolves the name itself (IPv4 only), refuses if ANY answer is not public or belongs to
// this host, and connects to the address it checked, so a redirect, a link or a DNS answer that changes between check and use cannot point inward.
// IPv6 is refused outright: the host's and the VPC's own IPv6 addresses are global unicast, so "public" cannot be told from "ours" by range.
//
// Runs as its own throwaway user under agentweb-browser-egress.service, whose own IPAddressDeny repeats the rule in the kernel (all of IPv6 and the
// private, loopback and link-local IPv4 ranges). Plain Node, no dependencies. Speaks HTTP CONNECT (https, wss) and absolute-form plain HTTP
// (http://), which is what Chrome sends a proxy.
'use strict';
const http = require('http');
const net = require('net');
const dns = require('dns');
const fs = require('fs');
const os = require('os');

const SOCKET_PATH = process.argv[2] || '/var/lib/agentweb-browser/egress/proxy.sock';
const CONNECT_TIMEOUT_MS = 15000;
const LOOKUP_TIMEOUT_MS = 5000;
const IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_CONNECTIONS = 1024;
/** Web ports only: no mail, database or other services from this host's address. */
const ALLOWED_PORTS = new Set([80, 443, 8080, 8443]);

// Every IPv4 range that is not the public internet (RFC 6890 special-purpose, plus loopback, link-local, private and multicast).
const NOT_PUBLIC_V4 = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
]) NOT_PUBLIC_V4.addSubnet(address, prefix, 'ipv4');

/** This host's own addresses, read at request time (an address may be added after start). */
function ownAddresses() {
  return new Set(Object.values(os.networkInterfaces()).flat().filter(Boolean).map((a) => a.address));
}

/** True only for a public IPv4 unicast address that is not this host's own. Every IPv6 address is refused. */
function isPublicAddress(address) {
  if (net.isIP(address) !== 4) return false;
  if (NOT_PUBLIC_V4.check(address, 'ipv4')) return false;
  return !ownAddresses().has(address);
}

/** The address to connect to for host, or a reason it is refused. Every IPv4 answer must be public, not just the first. */
function resolvePublic(host) {
  return new Promise((resolve) => {
    const bare = host.replace(/^\[(.*)\]$/, '$1');
    if (net.isIP(bare)) {
      resolve(isPublicAddress(bare) ? { address: bare } : { refused: 'not a public IPv4 address' });
      return;
    }
    let settled = false;
    const timer = setTimeout(() => { settled = true; resolve({ refused: 'name did not resolve in time' }); }, LOOKUP_TIMEOUT_MS);
    dns.lookup(bare, { all: true, family: 4 }, (error, answers) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error || !answers || answers.length === 0) { resolve({ refused: 'name did not resolve to an IPv4 address' }); return; }
      if (answers.some((a) => !isPublicAddress(a.address))) { resolve({ refused: 'name resolves to a non-public address' }); return; }
      resolve({ address: answers[0].address });
    });
  });
}

/** host and port from "host:port" or "[v6]:port"; null when malformed or not a web port. */
function parseTarget(authority, defaultPort) {
  const match = /^(\[[^\]]+\]|[^:[\]]+)(?::(\d{1,5}))?$/.exec(authority || '');
  if (!match) return null;
  const port = match[2] ? Number(match[2]) : defaultPort;
  if (!ALLOWED_PORTS.has(port)) return null;
  return { host: match[1], port };
}

function logRefusal(kind, target, reason) {
  console.log(`refused ${kind} ${target}: ${reason}`);
}

/** A status code Node's writeHead accepts; anything else from a hostile server becomes 502. */
function safeStatus(code) {
  return Number.isInteger(code) && code >= 100 && code <= 599 ? code : 502;
}

const REFUSED_BODY = 'The browser can only reach public web addresses.';

const server = http.createServer(async (req, res) => {
  // Plain http:// through a proxy arrives in absolute form.
  let url;
  try { url = new URL(req.url); } catch { url = null; }
  if (!url || url.protocol !== 'http:') {
    res.writeHead(400, { 'Content-Type': 'text/plain' }).end('only absolute http:// requests or CONNECT');
    return;
  }
  const target = parseTarget(url.host, 80);
  if (!target) {
    logRefusal('http', url.host, 'not a web port');
    res.writeHead(403, { 'Content-Type': 'text/plain' }).end(REFUSED_BODY);
    return;
  }
  const resolved = await resolvePublic(target.host);
  if (!resolved.address) {
    logRefusal('http', `${target.host}:${target.port}`, resolved.refused);
    res.writeHead(403, { 'Content-Type': 'text/plain' }).end(REFUSED_BODY);
    return;
  }
  const headers = { ...req.headers };
  delete headers['proxy-connection'];
  delete headers['proxy-authorization'];
  // agent: false: a fresh connection per request, so the connect timer below always sees 'connect' (a reused keep-alive socket never fires it).
  const upstream = http.request({
    host: resolved.address, port: target.port, method: req.method, path: `${url.pathname}${url.search}`, headers, setHost: false, agent: false,
  }, (upstreamRes) => {
    try {
      res.writeHead(safeStatus(upstreamRes.statusCode), upstreamRes.rawHeaders);
    } catch {
      upstreamRes.destroy();
      if (!res.headersSent) res.writeHead(502).end(); else res.destroy();
      return;
    }
    upstreamRes.pipe(res);
  });
  const connectTimer = setTimeout(() => upstream.destroy(new Error('connect timeout')), CONNECT_TIMEOUT_MS);
  upstream.on('socket', (socket) => {
    socket.once('connect', () => clearTimeout(connectTimer));
    socket.setTimeout(IDLE_TIMEOUT_MS, () => upstream.destroy(new Error('idle')));
  });
  upstream.on('error', () => {
    clearTimeout(connectTimer);
    if (!res.headersSent) res.writeHead(502).end(); else res.destroy();
  });
  req.pipe(upstream);
});

server.on('connect', async (req, clientSocket, head) => {
  clientSocket.on('error', () => {});
  const target = parseTarget(req.url, 443);
  if (!target) {
    logRefusal('connect', req.url, 'malformed or not a web port');
    clientSocket.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\n${REFUSED_BODY}`);
    return;
  }
  const resolved = await resolvePublic(target.host);
  if (!resolved.address) {
    logRefusal('connect', `${target.host}:${target.port}`, resolved.refused);
    clientSocket.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\n${REFUSED_BODY}`);
    return;
  }
  const upstream = net.connect({ host: resolved.address, port: target.port });
  const connectTimer = setTimeout(() => upstream.destroy(new Error('connect timeout')), CONNECT_TIMEOUT_MS);
  let established = false;
  const closeBoth = () => { upstream.destroy(); clientSocket.destroy(); };
  upstream.once('connect', () => {
    clearTimeout(connectTimer);
    established = true;
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head && head.length) upstream.write(head);
    upstream.setTimeout(IDLE_TIMEOUT_MS, closeBoth);
    clientSocket.setTimeout(IDLE_TIMEOUT_MS, closeBoth);
    // pipe() ends each side when the other ends, after flushing what is queued; destroying on 'close' would drop the tail of a response.
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });
  upstream.on('error', () => {
    clearTimeout(connectTimer);
    if (!established) { if (!clientSocket.destroyed) clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); }
    else clientSocket.destroy();
  });
  clientSocket.on('close', () => upstream.destroy());
});

server.on('clientError', (_error, socket) => socket.destroy());
server.maxConnections = MAX_CONNECTIONS;

function start() {
  // One hostile response must not take the proxy (and every browser's browsing) down.
  process.on('uncaughtException', (error) => console.error(`egress proxy error: ${error && error.message}`));
  try { fs.unlinkSync(SOCKET_PATH); } catch { /* not there */ }
  // A proxy that cannot listen must exit (systemd restarts it), not sit there looking alive behind the uncaughtException logger.
  server.once('error', (error) => { console.error(`egress proxy cannot listen on ${SOCKET_PATH}: ${error.message}`); process.exit(1); });
  server.listen(SOCKET_PATH, () => {
    // The browser servers reach the socket through the shared group: they may traverse the folder (0750, this user's) and write to the socket, but
    // cannot create, replace or remove anything in the folder.
    fs.chmodSync(SOCKET_PATH, 0o660);
    console.log(`browser egress proxy listening on ${SOCKET_PATH}`);
  });
}

if (require.main === module) start();

module.exports = { isPublicAddress, resolvePublic, parseTarget, safeStatus, server };
