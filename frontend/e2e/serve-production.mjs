import { createServer, request as proxyRequest } from 'node:http';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { isSpaPath } from '../src/pwa/workerPolicy.ts';

const origin = process.env.CRM_E2E_ORIGIN || 'http://127.0.0.1:4173';
const backend = new URL(process.env.CRM_E2E_API || 'http://127.0.0.1:48000');
const pointer = process.env.CRM_E2E_DIST_FILE;
const fallback = process.env.CRM_E2E_DIST || resolve('dist');
const types = new Map(
  Object.entries({
    css: 'text/css',
    html: 'text/html; charset=utf-8',
    js: 'text/javascript',
    json: 'application/json',
    png: 'image/png',
    svg: 'image/svg+xml',
    webmanifest: 'application/manifest+json',
    woff2: 'font/woff2',
  }),
);

const server = createServer(async (request, response) => {
  const pathname = new URL(request.url, origin).pathname;
  if (pathname.startsWith('/api/') || ['/health', '/ready', '/openapi.json'].includes(pathname)) {
    const upstream = proxyRequest(
      new URL(request.url, backend),
      {
        method: request.method,
        headers: { ...request.headers, host: backend.host },
      },
      (incoming) => {
        response.writeHead(incoming.statusCode, incoming.headers);
        incoming.pipe(response);
      },
    );
    upstream.on('error', () => {
      if (!response.headersSent) response.writeHead(502);
      response.end();
    });
    request.pipe(upstream);
    return;
  }

  try {
    const dir = resolve(pointer ? (await readFile(pointer, 'utf8')).trim() : fallback);
    const route = isSpaPath(pathname) ? '/index.html' : pathname;
    const filename = resolve(dir, '.' + route);
    if (!filename.startsWith(dir + sep) || !(await stat(filename)).isFile()) {
      response.writeHead(404).end();
      return;
    }
    const contentType = types.get(filename.split('.').at(-1)) || 'application/octet-stream';
    const cache = route.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-store';
    response.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': cache });
    if (request.method === 'HEAD') response.end();
    else createReadStream(filename).pipe(response);
  } catch {
    response.writeHead(404).end();
  }
});

const port = Number(new URL(origin).port) || 4173;
server.listen(port, '127.0.0.1');
