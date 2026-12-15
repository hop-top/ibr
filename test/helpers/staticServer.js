import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, '../fixtures/html');

/**
 * Start a static HTTP server that serves files from test/fixtures/html/.
 * Binds to OS-assigned port 0.
 *
 * By default a request is served the fixture named by its path's basename
 * (query ignored). `routes` maps an exact request path to a fixture file,
 * for pages whose real path has no .html basename (e.g. /search/advanced).
 *
 * @param {{ routes?: Record<string, string> }} [opts]
 * Every request path+query is appended to `requests`, so a test can assert what
 * a fixture page reported back (e.g. an outcome beacon) after the browser is gone.
 *
 * @returns {Promise<{ baseUrl: string, requests: string[], close: () => void }>}
 */
export function startStaticServer({ routes = {} } = {}) {
  return new Promise((resolve, reject) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      requests.push(req.url);
      const reqPath = req.url.split('?')[0];
      const filename = routes[reqPath] ?? path.basename(reqPath);
      const filePath = path.join(FIXTURES_DIR, filename);

      if (!filename || !fs.existsSync(filePath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found');
        return;
      }

      const content = fs.readFileSync(filePath);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(content);
    });

    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise(r => server.close(r)),
      });
    });

    server.on('error', reject);
  });
}
