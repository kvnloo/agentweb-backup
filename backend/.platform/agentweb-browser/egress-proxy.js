// ENG-3187 phase B: the only way out of the browser sandbox. Each browser server runs in a network namespace of its own (systemd PrivateNetwork:
// nothing but its own loopback), so it cannot reach this host's services, the cloud metadata address or the private network. Its traffic leaves
// through this proxy, which listens on a Unix socket (agentweb-browser-run's launcher forwards the browser's 127.0.0.1 proxy port to it) and
// connects only to public addresses: it resolves the name itself, refuses if ANY address is not public, and connects to the address it checked, so a
// redirect, a link or a DNS answer that changes between check and use cannot point the browser inward.
//
// Runs as its own throwaway user under agentweb-browser-egress.service, whose own IPAddressDeny repeats the same ranges in the kernel. Plain Node, no
// dependencies. Speaks HTTP CONNECT (https, wss and anything else) and absolute-form plain HTTP requests (http://), which is what Chrome sends a proxy.
'use strict';
const http = require('http');
const net = require('net');
const dns = require('dns');
const fs = require('fs');

const SOCKET_PATH = process.argv[2] || '/run/agentweb-browser-egress/proxy.sock';
const CONNECT_TIMEOUT_MS = 15000;
const LOOKUP_TIMEOUT_MS = 5000;

// Every address range that is not the public internet (RFC 6890 special-purpose, plus loopback, link-local, private and multicast). Two lists: Node's
// BlockList also matches an IPv4 address against an IPv4-mapped IPv6 rule, so ::ffff:0:0/96 in a shared list would refuse every IPv4 address.
const NOT_PUBLIC_V4 = new net.BlockList();
const NOT_PUBLIC_V6 = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
]) NOT_PUBLIC_V4.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['::', 128], ['::1', 128], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 23], ['2001:db8::', 32],
  ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
]) NOT_PUBLIC_V6.addSubnet(address, prefix, 'ipv6');

/** True only for a public unicast address. IPv6 outside 2000::/3 (global unicast) is refused outright. */
function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return !NOT_PUBLIC_V4.check(address, 'ipv4');
  if (family === 6) {
    const first = parseInt(address.split(':')[0] || '0', 16);
    if (!(first >= 0x2000 && first <= 0x3fff)) return false;
    return !NOT_PUBLIC_V6.check(address, 'ipv6');
  }
  return false;
}

/** The address to connect to for host, or a reason it is refused. Every answer must be public, not just the first. */
function resolvePublic(host) {
  return new Promise((resolve) => {
    const bare = host.replace(/^\[(.*)\]$/, '$1');
    if (net.isIP(bare)) {
      resolve(isPublicAddress(bare) ? { address: bare } : { refused: 'not a public address' });
      return;
    }
    let settled = false;
    const timer = setTimeout(() => { settled = true; resolve({ refused: 'name did not resolve in time' }); }, LOOKUP_TIMEOUT_MS);
    dns.lookup(bare, { all: true, verbatim: true }, (error, answers) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error || !answers || answers.length === 0) { resolve({ refused: 'name did not resolve' }); return; }
      if (answers.some((a) => !isPublicAddress(a.address))) { resolve({ refused: 'name resolves to a non-public address' }); return; }
      resolve({ address: (answers.find((a) => a.family === 4) || answers[0]).address });
    });
  });
}

function parseTarget(authority, defaultPort) {
  const match = /^(\[[^\]]+\]|[^:]+)(?::(\d{1,5}))?$/.exec(authority || '');
  if (!match) return null;
  const port = match[2] ? Number(match[2]) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host: match[1], port };
}

function logRefusal(kind, target, reason) {
  console.log(`refused ${kind} ${target}: ${reason}`);
}

const server = http.createServer(async (req, res) => {
  // Plain http:// through a proxy arrives in absolute form.
  let url;
  try { url = new URL(req.url); } catch { url = null; }
  if (!url || url.protocol !== 'http:') {
    res.writeHead(400, { 'Content-Type': 'text/plain' }).end('only absolute http:// requests or CONNECT');
    return;
  }
  const target = parseTarget(url.host, 80);
  if (!target) { res.writeHead(400).end(); return; }
  const resolved = await resolvePublic(target.host);
  if (!resolved.address) {
    logRefusal('http', `${target.host}:${target.port}`, resolved.refused);
    res.writeHead(403, { 'Content-Type': 'text/plain' }).end('The browser can only reach public web addresses.');
    return;
  }
  const headers = { ...req.headers };
  delete headers['proxy-connection'];
  delete headers['proxy-authorization'];
  const upstream = http.request({
    host: resolved.address, port: target.port, method: req.method, path: `${url.pathname}${url.search}`, headers, setHost: false, timeout: CONNECT_TIMEOUT_MS,
  }, (upstreamRes) => {
    res.writeHead(upstreamRes.statusCode || 502, upstreamRes.rawHeaders);
    upstreamRes.pipe(res);
  });
  upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
  upstream.on('error', () => { if (!res.headersSent) res.writeHead(502).end(); else res.destroy(); });
  req.pipe(upstream);
});

server.on('connect', async (req, clientSocket, head) => {
  clientSocket.on('error', () => {});
  const target = parseTarget(req.url, 443);
  if (!target) { clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
  const resolved = await resolvePublic(target.host);
  if (!resolved.address) {
    logRefusal('connect', `${target.host}:${target.port}`, resolved.refused);
    clientSocket.end('HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\nThe browser can only reach public web addresses.');
    return;
  }
  const upstream = net.connect({ host: resolved.address, port: target.port });
  upstream.setTimeout(CONNECT_TIMEOUT_MS, () => upstream.destroy());
  upstream.once('connect', () => {
    upstream.setTimeout(0);
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head && head.length) upstream.write(head);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });
  upstream.on('error', () => { if (!clientSocket.destroyed) clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
  clientSocket.on('close', () => upstream.destroy());
});

server.on('clientError', (_error, socket) => socket.destroy());

function start() {
  try { fs.unlinkSync(SOCKET_PATH); } catch { /* not there */ }
  server.listen(SOCKET_PATH, () => {
    // The browser servers reach the socket through the shared group (the directory is the group's; the socket is group-writable).
    fs.chmodSync(SOCKET_PATH, 0o660);
    console.log(`browser egress proxy listening on ${SOCKET_PATH}`);
  });
}

if (require.main === module) start();

module.exports = { isPublicAddress, resolvePublic, parseTarget };
