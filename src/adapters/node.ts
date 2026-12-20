import { BlockList, isIP } from 'node:net';
import { gzip as gzipCallback } from 'node:zlib';
import { promisify } from 'node:util';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Engine } from '../engine-interface';
import type { HttpMethod, TighRequest } from '../types';
import { normalizePath } from '../router/radix-router';

/**
 * Zero-Copy High-Performance HTTP request listener for Node.js `http.createServer`.
 *
 * Bypasses intermediate Web Request / Response / ArrayBuffer cloning and writes
 * Tigh's pre-serialized Uint8Array buffers directly to the Node.js socket.
 */
const gzip = promisify(gzipCallback);
export interface NodeHandlerOptions {
  maxBodyBytes?: number | ((request: IncomingMessage) => number);
  /** Exact proxy addresses or CIDRs. Forwarded headers are ignored by default. */
  trustedProxies?: string[];
  compressJson?: boolean;
}

export function createNodeHandler(engine: Engine, options: NodeHandlerOptions = {}) {
  const trusted = new BlockList();
  const normalizeIp = (ip: string) => ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  for (const entry of options.trustedProxies ?? []) {
    const [rawAddress, prefix] = entry.split('/');
    const address = normalizeIp(rawAddress!);
    const family = isIP(address);
    if (!family) throw new Error(`Invalid trusted proxy address: ${entry}`);
    if (prefix === undefined) trusted.addAddress(address, family === 6 ? 'ipv6' : 'ipv4');
    else trusted.addSubnet(address, Number(prefix), family === 6 ? 'ipv6' : 'ipv4');
  }
  const isTrusted = (ip: string) => {
    const address = normalizeIp(ip), family = isIP(address);
    return Boolean(family && trusted.check(address, family === 6 ? 'ipv6' : 'ipv4'));
  };
  return (req: IncomingMessage, res: ServerResponse): void => {
    const bodyChunks: Buffer[] = [];
    const limit = typeof options.maxBodyBytes === 'function' ? options.maxBodyBytes(req) : options.maxBodyBytes ?? 1024 * 1024;
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Invalid request body limit');
    let received = 0;
    let rejected = false;
    const rejectBody = (status: number, message: string) => {
      if (rejected) return;
      rejected = true;
      bodyChunks.length = 0;
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', connection: 'close' });
      res.end(JSON.stringify({ error: message }));
      req.resume();
    };
    const declared = req.headers['content-length'];
    if (declared !== undefined && (!/^\d+$/.test(declared) || !Number.isSafeInteger(Number(declared)))) rejectBody(400, 'Invalid Content-Length');
    else if (declared !== undefined && Number(declared) > limit) rejectBody(413, 'Request body too large');
    req.on('data', (chunk: Buffer) => {
      if (rejected) return;
      received += chunk.length;
      if (received > limit) { rejectBody(413, 'Request body too large'); return; }
      bodyChunks.push(chunk);
    });

    req.on('end', async () => {
      if (rejected || res.destroyed) return;
      try {
        const rawUrl = req.url || '/';
        const qIdx = rawUrl.indexOf('?');
        const rawPathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
        const rawSearch = qIdx >= 0 ? rawUrl.slice(qIdx + 1) : '';

        // NFC-decode Persian / Unicode path
        const path = rawPathname.includes('%')
          ? rawPathname
              .split('/')
              .map((s) => {
                try {
                  return decodeURIComponent(s).normalize('NFC');
                } catch {
                  return s.normalize('NFC');
                }
              })
              .join('/')
          : rawPathname.normalize('NFC');

        const query: Record<string, string> = {};
        if (rawSearch.length > 0) {
          const sp = new URLSearchParams(rawSearch);
          sp.forEach((v, k) => {
            query[k] = v.normalize('NFC');
          });
        }

        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (Array.isArray(v)) {
            headers[k.toLowerCase()] = v.join(', ');
          } else if (v !== undefined) {
            headers[k.toLowerCase()] = v;
          }
        }

        let body: unknown = undefined;
        let rawBody: string | Uint8Array | undefined = undefined;

        const method = (req.method || 'GET').toUpperCase() as HttpMethod;
        if (method !== 'GET' && method !== 'HEAD' && bodyChunks.length > 0) {
          const buf = bodyChunks.length === 1 ? bodyChunks[0]! : Buffer.concat(bodyChunks);
          const text = buf.toString('utf8');
          rawBody = buf;
          const ct = headers['content-type'] || '';
          if (ct.includes('application/json')) {
            try {
              body = text.length > 0 ? JSON.parse(text) : undefined;
            } catch {
              rejectBody(400, 'Invalid JSON');
              return;
            }
          } else {
            body = text;
          }
        }

        const socket = req.socket as unknown as { remoteAddress?: string } | undefined;
        const remoteIp = normalizeIp(socket?.remoteAddress || '');
        let clientIp = remoteIp || 'anonymous';
        if (isTrusted(remoteIp)) {
          const forwarded = headers['x-forwarded-for'] || headers['cf-connecting-ip'] || headers['x-real-ip'];
          const chain = forwarded?.split(',').map(ip => normalizeIp(ip.trim()));
          if (chain?.length && chain.every(ip => isIP(ip))) {
            clientIp = [...chain, remoteIp].reverse().find(ip => !isTrusted(ip)) || chain[0]!;
          }
        }

        const tighReq: TighRequest = {
          method,
          path: normalizePath(path),
          url: rawUrl,
          headers,
          query,
          params: {},
          body,
          rawBody,
          ip: clientIp,
          timestamp: Date.now(),
        };

        const response = await engine.handle(method, tighReq.path, tighReq);

        const responseHeaders = { ...response.headers };
        let responseBody = response.body;
        if (options.compressJson && responseBody && responseBody.length > 1024
          && responseHeaders['content-type']?.includes('application/json') && !responseHeaders['content-encoding']) {
          responseHeaders.vary = responseHeaders.vary ? `${responseHeaders.vary}, Accept-Encoding` : 'Accept-Encoding';
          if (/(?:^|,)\s*gzip\s*(?:;\s*q=(?!0(?:\.0*)?(?:\s|,|$))[^,]+)?(?:,|$)/i.test(headers['accept-encoding'] || '')) {
            responseBody = await gzip(responseBody);
            responseHeaders['content-encoding'] = 'gzip';
            delete responseHeaders['content-length'];
          }
        }
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(response.status, responseHeaders);
        res.end(responseBody);

      } catch (err) {
        if (res.destroyed || res.writableEnded) return;
        const message = 'Internal Server Error';
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Internal Server Error', message }));
      }
    });

    req.on('error', (err) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Bad Request', message: err.message }));
    });
  };
}

/**
 * Connect/Express-compatible middleware adapter.
 */
export function createNodeMiddleware(engine: Engine) {
  const handler = createNodeHandler(engine);
  return (
    req: IncomingMessage,
    res: ServerResponse,
    _next?: (err?: unknown) => void
  ): void => {
    handler(req, res);
  };
}
