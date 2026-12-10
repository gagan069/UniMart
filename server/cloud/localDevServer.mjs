/**
 * UniMart Cloud Mode — Local Development & Test HTTP Server
 *
 * Executes the exact same `handleCloudApiRequest` handler deployed in `api/index.js`
 * so Vite (`/api` proxy) and automated C2 tests validate identical routing, cookies,
 * CSRF headers, and Firebase Auth/Firestore behavior locally against Firebase Emulators.
 */

import http from 'node:http';
import { handleCloudApiRequest } from './app.js';

export function startCloudLocalServer({ host = '127.0.0.1', port = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      handleCloudApiRequest(req, res).catch((err) => {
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
