import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

export type StaticHandler = (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;

/**
 * Serves the production client build (dist/client) with SPA fallback to
 * index.html. Returns null when the build output does not exist — the server
 * then runs API-only, which is the normal development mode (Vite serves the
 * frontend in dev).
 */
export function createStaticHandler(root: string): StaticHandler | null {
  const indexPath = join(root, 'index.html');
  if (!existsSync(indexPath)) return null;
  const resolvedRoot = resolve(root);

  return async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    const url = new URL(req.url ?? '/', 'http://localhost');
    let pathname = decodeURIComponent(url.pathname);
    if (pathname.endsWith('/')) pathname += 'index.html';

    const filePath = resolve(resolvedRoot, pathname.replace(/^\/+/, ''));
    if (!filePath.startsWith(resolvedRoot + sep) && filePath !== resolvedRoot) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('forbidden');
      return true;
    }

    const hasExtension = extname(filePath) !== '';
    const target = existsSync(filePath) ? filePath : hasExtension ? null : join(resolvedRoot, 'index.html');
    if (target === null) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return true;
    }

    const content = await readFile(target);
    const contentType = CONTENT_TYPES[extname(target)] ?? 'application/octet-stream';
    res.writeHead(200, { 'content-type': contentType, 'content-length': content.length });
    if (req.method === 'HEAD') {
      res.end();
    } else {
      res.end(content);
    }
    return true;
  };
}
