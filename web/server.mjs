import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.WEB_PORT ?? 5173);
const host = process.env.WEB_UPSTREAM_HOST ?? 'localhost';

const upstreams = {
  registration: Number(process.env.REGISTRATION_PORT ?? 3001),
  allocation: Number(process.env.ALLOCATION_PORT ?? 3002),
  scoring: Number(process.env.SCORING_PORT ?? 3003),
  results: Number(process.env.RESULTS_PORT ?? 3004),
  gateway: Number(process.env.GATEWAY_PORT ?? 4001),
};

const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

const hopByHop = new Set(['host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection']);

function proxy(req, res, service, rest) {
  const target = upstreams[service];
  if (!target) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'unknown service', code: 'unknown_service' }));
    return;
  }
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (!hopByHop.has(key)) headers[key] = value;
  }
  const upstream = http.request({ host, port: target, path: rest || '/', method: req.method, headers }, (up) => {
    const out = {};
    for (const [key, value] of Object.entries(up.headers)) {
      if (!hopByHop.has(key)) out[key] = value;
    }
    res.writeHead(up.statusCode ?? 502, out);
    up.pipe(res);
  });
  upstream.on('error', (err) => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: `cannot reach ${service} on port ${target}: ${err.code ?? err.message}`, code: 'upstream_down' }));
  });
  req.pipe(upstream);
}

function serveFile(req, res, urlPath) {
  const name = urlPath === '/' ? '/index.html' : urlPath;
  const file = path.normalize(path.join(root, name));
  const ext = path.extname(file);
  if (!file.startsWith(root + path.sep) || !types[ext]) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': types[ext], 'cache-control': 'no-store' });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  const url = req.url ?? '/';
  const match = /^\/api\/([a-z]+)(\/.*)?$/.exec(url);
  if (match) {
    proxy(req, res, match[1], match[2] ?? '/');
    return;
  }
  serveFile(req, res, url.split('?')[0]);
});

server.listen(port, () => {
  console.log(`web pages on http://localhost:${port}`);
});
