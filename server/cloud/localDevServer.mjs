/**
 * UniMart Cloud Mode — Local Development & Test HTTP Server
 *
 * Mirrors the exact Vercel routing split between `api/media.js` and `api/index.js`
 * so Vite (`/api` proxy) and automated C2/C3 tests validate identical routing, cookies,
 * CSRF headers, Private Blob delivery, and Firebase Auth/Firestore behavior locally.
 *
 * Also supports optional static `dist/` hosting when `staticDir` is passed so headless
 * browser E2E suites can execute genuine same-origin Cloud Mode journeys on a single origin!
 */

import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { handleCloudApiRequest } from './app.js';
import { handleCloudMediaRequest } from './handlers/mediaHandlers.js';
import { parseIncomingRequestUrl } from './httpUtils.js';

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon'
};

export function isMediaApiPathname(pathname) {
  if (pathname === '/api/media' || pathname.startsWith('/api/media/')) return true;
  if (pathname.startsWith('/api/admin/media/')) return true;
  if (/^\/api\/listings\/[^/]+\/photos\/[^/]+$/.test(pathname)) return true;
  if (/^\/api\/listings\/[^/]+\/pending-edit\/photos\/[^/]+$/.test(pathname)) return true;
  if (/^\/api\/admin\/listings\/[^/]+\/pending-edit\/photos\/[^/]+$/.test(pathname)) return true;
  return false;
}

async function serveStaticSpa(req, res, staticRoot, pathname) {
  const safeRel = pathname.replace(/^\/+/, '');
  const resolvedRoot = path.resolve(staticRoot);
  let targetPath = path.resolve(resolvedRoot, safeRel || 'index.html');
  if (targetPath !== resolvedRoot && !targetPath.startsWith(resolvedRoot + path.sep)) {
    res.statusCode = 403;
    res.end('Forbidden');
    return;
  }

  let stat = await fs.stat(targetPath).catch(() => null);
  if (!stat || !stat.isFile()) {
    targetPath = path.join(resolvedRoot, 'index.html');
    stat = await fs.stat(targetPath).catch(() => null);
  }
  if (!stat || !stat.isFile()) {
    res.statusCode = 404;
    res.end('Not Found');
    return;
  }

  const ext = path.extname(targetPath).toLowerCase();
  const data = await fs.readFile(targetPath);
  res.statusCode = 200;
  res.setHeader('Content-Type', STATIC_MIME[ext] || 'application/octet-stream');
  res.setHeader('Content-Length', String(data.length));
  res.end(data);
}

export function startCloudLocalServer({ host = '127.0.0.1', port = 0, staticDir = null } = {}) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const { pathname } = parseIncomingRequestUrl(req);
      const isApi = pathname === '/api' || pathname.startsWith('/api/');

      const work = isApi
        ? (isMediaApiPathname(pathname) ? handleCloudMediaRequest(req, res) : handleCloudApiRequest(req, res))
        : (staticDir ? serveStaticSpa(req, res, staticDir, pathname) : handleCloudApiRequest(req, res));

      work.catch((err) => {
        console.error('[CLOUD DEV SERVER] Fatal request error:', err?.message || err);
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
        }
        res.end(JSON.stringify({ error: 'Internal Server Error', code: 'INTERNAL_ERROR' }));
      });
    });

    server.on('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({
        server,
        host,
        port: addr.port,
        baseUrl: `http://${host}:${addr.port}`
      });
    });
  });
}

// Allow direct CLI invocation: `node server/cloud/localDevServer.mjs`
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())) {
  const port = Number(process.env.CLOUD_DEV_PORT || 8081);
  const host = process.env.CLOUD_DEV_HOST || '127.0.0.1';
  startCloudLocalServer({ host, port })
    .then(({ baseUrl }) => {
      console.log(`[UniMart Cloud Local Server] Listening on ${baseUrl}`);
      console.log(`[UniMart Cloud Local Server] Health: ${baseUrl}/api/health`);
      console.log(`[UniMart Cloud Local Server] Ready:  ${baseUrl}/api/ready`);
    })
    .catch((err) => {
      console.error('[UniMart Cloud Local Server] Failed to start:', err?.message || err);
      process.exit(1);
    });
}
