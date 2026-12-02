// ENG-3187 phase B: the first process inside a browser sandbox (agentweb-browser-run starts it). The sandbox has a network namespace of its own with
// nothing but loopback, so this forwards 127.0.0.1:3128 (its own loopback) to the egress proxy's Unix socket, the only way out, and then runs either
// the Playwright MCP server (told to use that proxy) or the self-check probe, on this process's stdin/stdout. It exits with the child.
// Plain Node, no dependencies.
'use strict';
const net = require('net');
const { spawn } = require('child_process');

// A folder the deploy makes and the proxy's own (static) user owns, not a systemd RuntimeDirectory: that one is deleted and recreated on every proxy
// restart, which would strand running sandboxes on the old copy. This path is looked up afresh on every connection.
const EGRESS_SOCKET = '/var/lib/agentweb-browser/egress/proxy.sock';
const PROXY_PORT = 3128;
const MCP_CLI = '/var/app/current/node_modules/@playwright/mcp/cli.js';
const PROBE = '/usr/local/libexec/agentweb-browser/probe.js';

const [mode, ...rest] = process.argv.slice(2);
const proxyUrl = `http://127.0.0.1:${PROXY_PORT}`;
let script;
let args;
if (mode === 'mcp') {
  script = MCP_CLI;
  args = [...rest, '--proxy-server', proxyUrl];
} else if (mode === 'self-check') {
  script = PROBE;
  args = [...rest, proxyUrl];
} else {
  process.stderr.write(`launch.js: unknown mode ${mode}\n`);
  process.exit(64);
}

const forwarder = net.createServer((client) => {
  const upstream = net.connect(EGRESS_SOCKET);
  client.on('error', () => upstream.destroy());
  upstream.on('error', () => client.destroy());
  client.pipe(upstream);
  upstream.pipe(client);
});

forwarder.listen(PROXY_PORT, '127.0.0.1', () => {
  const child = spawn(process.execPath, [script, ...args], { stdio: 'inherit' });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal));
  child.on('exit', (code, signal) => process.exit(code === null ? (signal === 'SIGTERM' ? 143 : 1) : code));
  child.on('error', (error) => { process.stderr.write(`launch.js: ${error.message}\n`); process.exit(70); });
});
forwarder.on('error', (error) => { process.stderr.write(`launch.js: proxy forwarder: ${error.message}\n`); process.exit(70); });
