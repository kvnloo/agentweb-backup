/**
 * ENG-3231: openPublicStreamFollowingRedirects asks for Accept-Encoding: identity, but a server
 * may ignore it. The stream is uploaded to X with its declared length, so a compressed body must
 * be refused, not passed through. These tests use a real local HTTP server that ignores
 * Accept-Encoding; only the DNS pinning is injected (to 127.0.0.1).
 */

import http from 'http';
import { AddressInfo } from 'net';
import zlib from 'zlib';
import { openPublicStreamFollowingRedirects } from '../utils/ssrfGuard';

const FILE = Buffer.from('plain file bytes '.repeat(64));
const GZIPPED = zlib.gzipSync(FILE);

let server: http.Server;
let base: string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    // Deliberately ignores the request's Accept-Encoding.
    switch (req.url) {
      case '/gzip':
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Encoding': 'gzip', 'Content-Length': GZIPPED.length });
        res.end(GZIPPED);
        return;
      case '/gzip-upper':
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Encoding': ' GZIP ' });
        res.end(GZIPPED);
        return;
      case '/list':
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Encoding': 'identity, gzip' });
        res.end(GZIPPED);
        return;
      case '/identity':
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Encoding': ' Identity ', 'Content-Length': FILE.length });
        res.end(FILE);
        return;
      case '/none':
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': FILE.length });
        res.end(FILE);
        return;
      default:
        res.writeHead(404);
        res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const deps = {
  resolvePinned: async (url: string) => ({ hostname: new URL(url).hostname, address: '127.0.0.1', family: 4 }),
};

async function readAll(body: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of body) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks);
}

describe('ENG-3231 openPublicStreamFollowingRedirects refuses non-identity Content-Encoding', () => {
  it('refuses a gzip body sent despite Accept-Encoding: identity', async () => {
    await expect(openPublicStreamFollowingRedirects(`${base}/gzip`, 1_000_000, 5_000, deps)).rejects.toThrow(
      /Content-Encoding "gzip".*uncompressed \(identity\)/,
    );
  });

  it('matches case-insensitively after trimming', async () => {
    await expect(openPublicStreamFollowingRedirects(`${base}/gzip-upper`, 1_000_000, 5_000, deps)).rejects.toThrow(
      /Content-Encoding "GZIP"/,
    );
  });

  it('treats a comma list as non-identity, even when it includes identity', async () => {
    await expect(openPublicStreamFollowingRedirects(`${base}/list`, 1_000_000, 5_000, deps)).rejects.toThrow(
      /Content-Encoding "identity, gzip"/,
    );
  });

  it('accepts Content-Encoding: identity (any case, trimmed) and streams the exact bytes', async () => {
    const s = await openPublicStreamFollowingRedirects(`${base}/identity`, 1_000_000, 5_000, deps);
    expect(s.contentLength).toBe(FILE.length);
    expect((await readAll(s.body)).equals(FILE)).toBe(true);
  });

  it('accepts a response with no Content-Encoding header', async () => {
    const s = await openPublicStreamFollowingRedirects(`${base}/none`, 1_000_000, 5_000, deps);
    expect(s.contentType).toBe('video/mp4');
    expect((await readAll(s.body)).equals(FILE)).toBe(true);
  });
});
