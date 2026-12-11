// STATIC_DIR (local and e2e only): the built site next to the API, with the site's routing and no way out of the directory.
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openPg } from '../../worker/platform/pg';
import { startServer, type ServerHandle } from '../../worker/server';
import { tempDir } from './env';

let handle: ServerHandle;
let port: number;

beforeAll(async () => {
  const root = tempDir('datonum-static-');
  const site = join(root, 'dist');
  mkdirSync(join(site, '_astro'), { recursive: true });
  mkdirSync(join(site, 'account'), { recursive: true });
  writeFileSync(join(site, 'index.html'), '<h1>home</h1>');
  writeFileSync(join(site, 'custom.html'), '<h1>custom</h1>');
  writeFileSync(join(site, 'account.html'), '<h1>account</h1>');
  writeFileSync(join(site, 'account', 'x.html'), '<h1>nested</h1>');
  writeFileSync(join(site, '404.html'), '<h1>missing</h1>');
  writeFileSync(join(site, '_astro', 'app.js'), 'console.log(1)');
  writeFileSync(join(root, 'secret.txt'), 'outside');
  symlinkSync(join(root, 'secret.txt'), join(site, 'link.txt'));
  handle = await startServer({
    port: 0,
    dataDir: join(root, 'data'),
    db: openPg(new PGlite()),
    env: { DATABASE_URL: 'postgres://x', CODE_PEPPER: 'p', SITE_URL: 'http://localhost', MAIL_FROM: 'a@b.c', TEST_HOOKS: '1', STATIC_DIR: site },
  });
  port = handle.port;
});
afterAll(() => handle.close());

/** Node's fetch normalises the path; a raw request lets the test send exactly what an attacker would. */
function raw(path: string, method = 'GET'): Promise<{ status: number; type: string; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode!, type: String(res.headers['content-type']), body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('STATIC_DIR', () => {
  it('serves / as index.html and /custom as custom.html', async () => {
    expect(await raw('/')).toMatchObject({ status: 200, body: '<h1>home</h1>', type: 'text/html; charset=utf-8' });
    expect(await raw('/custom')).toMatchObject({ status: 200, body: '<h1>custom</h1>' });
    expect(await raw('/custom/')).toMatchObject({ status: 200, body: '<h1>custom</h1>' });
  });
  it('prefers the page over a same-named directory, and serves files by path with their type', async () => {
    expect((await raw('/account')).body).toBe('<h1>account</h1>');
    expect((await raw('/account/x')).body).toBe('<h1>nested</h1>');
    expect(await raw('/_astro/app.js')).toMatchObject({ status: 200, type: 'text/javascript; charset=utf-8', body: 'console.log(1)' });
  });
  it('answers unknown paths with 404.html and status 404', async () => {
    expect(await raw('/nope')).toMatchObject({ status: 404, body: '<h1>missing</h1>' });
    expect((await raw('/_astro')).status).toBe(404);
  });
  it('HEAD has no body, other methods are 405', async () => {
    expect(await raw('/custom', 'HEAD')).toMatchObject({ status: 200, body: '' });
    expect((await raw('/custom', 'POST')).status).toBe(405);
  });
  it('never lets /api/* fall through to static files', async () => {
    const health = await raw('/api/health');
    expect(health.type).toContain('application/json');
    const missing = await raw('/api/custom');
    expect(missing.status).toBe(404);
    expect(missing.type).toContain('application/json');
    expect(missing.body).not.toContain('<h1>');
    expect((await raw('/api')).type).toContain('application/json');
  });
  it('cannot read outside STATIC_DIR (dot segments, encoded slashes, backslashes, NUL, symlinks)', async () => {
    for (const p of ['/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt', '/%2e%2e%2fsecret.txt', '/..%5csecret.txt', '/a/..%2f..%2fsecret.txt', '/%00', '/link.txt', '/%2e%2e/%2e%2e/etc/passwd']) {
      const r = await raw(p);
      expect(r.body, p).not.toContain('outside');
      expect(r.body, p).not.toContain('root:');
      expect(r.status, p).toBe(404);
    }
  });
});
