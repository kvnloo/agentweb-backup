/**
 * ENG-3865: a proxy on this host's loopback that a headless browser is started with, so that whatever the page does (a redirect, a
 * sub-request, a frame, a pop-up, a worker, a web socket) can only connect to public addresses. Checking the requests of one page with
 * request interception doesn't see pop-ups and web sockets, and the browser asks DNS again after the check; here the connection goes to
 * the address that was checked.
 */
import http from 'http';
import net, { AddressInfo } from 'net';
import { resolvePinnedPublicAddress } from './ssrfGuard';

export interface PublicOnlyProxy {
  /**
   * Start Chrome with these. The second one sends loopback and link-local addresses through the proxy too; Chrome skips it for them.
   * The third stops WebRTC, which doesn't use the proxy, from sending UDP itself (ENG-3869; `--force-webrtc-...` has no effect).
   */
  chromeArgs: string[];
  close: () => void;
}

export async function startPublicOnlyProxy(resolvePinned = resolvePinnedPublicAddress): Promise<PublicOnlyProxy> {
  // Every connection from the browser and to a site. A tunnel's sockets no longer belong to the HTTP server, so close() ends them here.
  const open = new Set<net.Socket>();
  let closed = false;
  const track = (socket: net.Socket) => {
    if (closed) return void socket.destroy();
    open.add(socket);
    socket.on('close', () => open.delete(socket));
  };

  const server = http.createServer(async (req, res) => {
    const refuse = () => { if (!res.headersSent) res.writeHead(403); res.end(); };
    try {
      const target = new URL(req.url || '');
      if (target.protocol !== 'http:') return refuse();
      const pinned = await resolvePinned(target.href);
      if (closed || res.destroyed) return; // the browser gave up while DNS was asked
      const { 'proxy-connection': _dropped, ...headers } = req.headers;
      const upstream = http.request(
        { host: pinned.address, family: pinned.family, port: target.port || 80, method: req.method, path: target.pathname + target.search, headers },
        (answer) => { res.writeHead(answer.statusCode || 502, answer.headers); answer.on('error', () => res.destroy()); answer.pipe(res); },
      );
      upstream.on('socket', track);
      upstream.on('error', refuse);
      res.on('close', () => upstream.destroy());
      req.pipe(upstream);
    } catch {
      refuse();
    }
  });

  // https and web sockets: the browser asks for a tunnel to host:port.
  server.on('connect', async (req, client, head) => {
    client.on('error', () => client.destroy());
    try {
      const target = new URL(`http://${req.url}`);
      const pinned = await resolvePinned(target.href);
      if (closed || client.destroyed) return;
      const upstream = net.connect({ host: pinned.address, family: pinned.family, port: Number(target.port) || 80 }, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      track(upstream);
      upstream.on('error', () => client.destroy());
      upstream.on('close', () => client.destroy());
      client.on('close', () => upstream.destroy());
    } catch {
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    }
  });

  server.on('connection', track);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    chromeArgs: [
      `--proxy-server=http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      '--proxy-bypass-list=<-loopback>',
      '--webrtc-ip-handling-policy=disable_non_proxied_udp',
    ],
    close: () => { closed = true; server.close(); for (const socket of open) socket.destroy(); },
  };
}
