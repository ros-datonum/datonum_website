// scripts/fetch-settings.mjs: the build's settings file, with a local HTTP server standing in for GET /api/settings.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, publicSettings } from '../../src/lib/settings';

const SCRIPT = join(__dirname, '..', '..', 'scripts', 'fetch-settings.mjs');
let dir: string;
let server: Server | null = null;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fetch-settings-'));
});
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  server = null;
  rmSync(dir, { recursive: true, force: true });
});

const generated = () => join(dir, 'src', 'generated', 'settings.json');
const served = (over: object = {}) => ({ ...publicSettings(DEFAULT_SETTINGS), version: 3, savedAt: 1_800_000_000_000, termsVersion: 2, termsUpdatedAt: 1_790_000_000_000, ...over });

async function serve(handler: (url: string) => { status?: number; body?: unknown; hang?: boolean }): Promise<string> {
  server = createServer((req, res) => {
    const r = handler(req.url ?? '/');
    if (r.hang) return;
    res.writeHead(r.status ?? 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(r.body ?? {}));
  });
  await new Promise<void>((ok) => server!.listen(0, '127.0.0.1', ok));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/settings`;
}

// Async: the server runs in this process, so the child must not block the event loop.
function run(env: Record<string, string> = {}): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    
    const base = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' };
    const child = spawn(process.execPath, [SCRIPT], { cwd: dir, env: { ...base, ...env } });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ code, stderr }));
  });
}

describe('fetch-settings', () => {
  it('writes the built-in defaults when SETTINGS_URL is in neither the environment nor .env', async () => {
    const r = await run();
    expect(r.code).toBe(0);
    expect(JSON.parse(readFileSync(generated(), 'utf8'))).toEqual(JSON.parse(JSON.stringify(publicSettings(DEFAULT_SETTINGS))));
  });

  it('reads SETTINGS_URL from a .env file in the working directory and writes the served settings', async () => {
    const url = await serve(() => ({ body: served() }));
    writeFileSync(join(dir, '.env'), `# comment\nPUBLIC_X=1\nSETTINGS_URL="${url}"\n`);
    const r = await run();
    expect(r.code).toBe(0);
    const file = JSON.parse(readFileSync(generated(), 'utf8'));
    expect(file).toMatchObject({ version: 3, termsVersion: 2, termsUpdatedAt: 1_790_000_000_000 });
    expect(file.prices.S.USD).toBe(199);
    expect(file.marketing).toBeUndefined();
  });

  it('the environment wins over .env', async () => {
    const url = await serve(() => ({ body: served({ version: 7 }) }));
    writeFileSync(join(dir, '.env'), 'SETTINGS_URL=http://127.0.0.1:1/never\n');
    expect((await run({ SETTINGS_URL: url })).code).toBe(0);
    expect(JSON.parse(readFileSync(generated(), 'utf8')).version).toBe(7);
  });

  it('exits non-zero and leaves no generated file when the server answers 500', async () => {
    const url = await serve(() => ({ status: 500 }));
    const r = await run({ SETTINGS_URL: url });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('500');
    expect(existsSync(generated())).toBe(false);
  });

  it('exits non-zero and leaves no generated file when the server answers 200 with something that is not JSON', async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html>maintenance</html>');
    });
    await new Promise<void>((ok) => server!.listen(0, '127.0.0.1', ok));
    const r = await run({ SETTINGS_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/settings` });
    expect(r.code).not.toBe(0);
    expect(existsSync(generated())).toBe(false);
  });

  it('exits non-zero and leaves no generated file when the server does not answer in time', async () => {
    const url = await serve(() => ({ hang: true }));
    const r = await run({ SETTINGS_URL: url, SETTINGS_TIMEOUT_MS: '300' });
    expect(r.code).not.toBe(0);
    expect(existsSync(generated())).toBe(false);
  });

  it('exits non-zero and leaves no generated file when the settings do not validate', async () => {
    const bad = served();
    bad.guarantee = { ...bad.guarantee, days: 7 };
    const url = await serve(() => ({ body: bad }));
    const r = await run({ SETTINGS_URL: url });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('guarantee.days');
    expect(existsSync(generated())).toBe(false);
  });

  it('removes a generated file left by an earlier build when the fetch fails', async () => {
    expect((await run()).code).toBe(0);
    const url = await serve(() => ({ status: 503 }));
    expect((await run({ SETTINGS_URL: url })).code).not.toBe(0);
    expect(existsSync(generated())).toBe(false);
  });
});
