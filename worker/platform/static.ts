// Local and e2e only: serves the built Astro site (STATIC_DIR) next to the API on one origin. In production nginx serves
// the static files and this is never configured. Routing matches the site's `build.format: 'file'` and
// `trailingSlash: 'never'`: `/` is index.html, `/custom` is custom.html, an asset is served by its path, and anything
// else gets 404.html with status 404. `/api/*` never reaches this handler.
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.zip': 'application/zip',
};

async function fileAt(root: string, rel: string): Promise<string | undefined> {
  const path = resolve(root, '.' + sep + rel);
  if (path !== root && !path.startsWith(root + sep)) return undefined;
  try {
    if (!(await stat(path)).isFile()) return undefined;
    // A symlink inside the directory must not lead out of it.
    const real = await realpath(path);
    return real.startsWith(root + sep) ? real : undefined;
  } catch {
    return undefined;
  }
}

/** Returns a handler for one built directory: a Response for every GET/HEAD outside /api, 405 for other methods. */
export async function staticHandler(dir: string): Promise<(req: Request) => Promise<Response>> {
  const root = await realpath(resolve(dir));
  const respond = async (file: string, status: number, head: boolean): Promise<Response> => {
    const type = TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
    const body = head ? null : new Uint8Array(await readFile(file));
    return new Response(body, { status, headers: { 'content-type': type, 'cache-control': 'no-cache' } });
  };
  return async (req) => {
    const head = req.method === 'HEAD';
    if (req.method !== 'GET' && !head) return new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
    let path: string;
    try {
      path = decodeURIComponent(new URL(req.url).pathname);
    } catch {
      path = '\0';
    }
    if (path.includes('\0') || path.includes('\\')) return notFound(root, head, respond);
    if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
    const candidates = path === '/' ? ['index.html'] : [path, `${path}.html`, `${path}/index.html`];
    for (const c of candidates) {
      const file = await fileAt(root, c);
      if (file) return respond(file, 200, head);
    }
    return notFound(root, head, respond);
  };
}

async function notFound(root: string, head: boolean, respond: (f: string, s: number, h: boolean) => Promise<Response>): Promise<Response> {
  const page = await fileAt(root, '404.html');
  return page ? respond(page, 404, head) : new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}
