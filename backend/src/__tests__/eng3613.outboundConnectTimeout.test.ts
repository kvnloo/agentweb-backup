/** ENG-3613: a busy process must not fail a connection to a host that is up. */
import fs from 'fs';
import net from 'net';
import path from 'path';
import { allowSlowConnects, CONNECT_ATTEMPT_TIMEOUT_MS } from '../utils/outboundConnectTimeout';

const original = net.getDefaultAutoSelectFamilyAttemptTimeout();
let server: net.Server;
let port: number;

beforeEach(async () => {
  net.setDefaultAutoSelectFamilyAttemptTimeout(original);
  server = net.createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as net.AddressInfo).port;
});
afterEach(async () => {
  net.setDefaultAutoSelectFamilyAttemptTimeout(original);
  await new Promise((resolve) => server.close(resolve));
});

/** Connects to a host whose IPv4 address answers and whose IPv6 address does not, while the process is busy for 400 ms. */
function connectWhileBusy(): Promise<{ connected: boolean; code?: string; message?: string }> {
  return new Promise((resolve) => {
    const socket = net.connect({
      host: 'dual-stack.test',
      port,
      autoSelectFamily: true,
      lookup: ((_host: string, _opts: unknown, cb: (e: null, a: unknown) => void) =>
        cb(null, [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }])) as any,
    });
    socket.on('connect', () => { socket.destroy(); resolve({ connected: true }); });
    socket.on('error', (e: NodeJS.ErrnoException) => resolve({ connected: false, code: e.code, message: e.message }));
    const start = Date.now();
    while (Date.now() - start < 400) { /* busy */ }
  });
}

describe('ENG-3613 outbound connect timeout', () => {
  it('with the server\'s setting, it connects', async () => {
    allowSlowConnects();
    expect(net.getDefaultAutoSelectFamilyAttemptTimeout()).toBe(CONNECT_ATTEMPT_TIMEOUT_MS);
    await expect(connectWhileBusy()).resolves.toEqual({ connected: true });
  });

  it('the server applies it at start', () => {
    expect(fs.readFileSync(path.join(__dirname, '../server.ts'), 'utf8')).toMatch(/^allowSlowConnects\(\);$/m);
  });
});
