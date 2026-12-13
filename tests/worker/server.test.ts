// The Node server (worker/server.ts) and its platform helpers: header trust behind nginx, env check, jobs, backups,
// graceful shutdown. The app itself is covered by the route tests; here it is started for real on an ephemeral port.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reserveCodeSlots } from '../../worker/lib/codes';
import { createSession } from '../../worker/lib/session';
import { runBackup, BACKUP_KEEP, LAST_SUCCESS, type DumpFn } from '../../worker/platform/backup';
import { openPg, type Db } from '../../worker/platform/pg';
import { clientHints, publicRequest } from '../../worker/platform/request';
import { checkEnv, main, MissingEnvError, SCHEDULES, startServer, type ServerHandle } from '../../worker/server';
import { enqueue, registerJob } from '../../worker/lib/jobs';
import * as croner from 'croner';
import { BINDINGS, createEnv, tempDir } from './env';

// Every croner schedule the server creates, by pattern (the real Cron still runs underneath).
vi.mock('croner', async (orig) => {
  const m = await orig<typeof import('croner')>();
  const made: string[] = [];
  class Cron extends m.Cron {
    constructor(pattern: string, options: object, fn: () => unknown) {
      super(pattern, options as never, fn as never);
      made.push(pattern);
    }
  }
  return { ...m, Cron, made };
});
const cronsMade = (croner as unknown as { made: string[] }).made;

const ENV = {
  DATABASE_URL: 'postgres://user:db-secret-value@db:5432/datonum',
  CODE_PEPPER: 'pepper-secret-value',
  SITE_URL: 'https://datonum.com',
  MAIL_FROM: 'Datonum <hello@datonum.com>',
  BREVO_API_KEY: 'test',
};

const started: ServerHandle[] = [];
afterEach(async () => {
  for (const s of started.splice(0)) await s.close();
});

async function boot(extra: Partial<Parameters<typeof startServer>[0]> = {}) {
  const dataDir = tempDir();
  const db = openPg(new PGlite());
  const handle = await startServer({ port: 0, dataDir, env: ENV, db, ...extra });
  started.push(handle);
  return { handle, dataDir, db };
}

/** A raw HTTP request (Node's fetch will not let a test set Host), the way nginx sends it. */
function raw(port: number, method: string, path: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode!, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('publicRequest and clientHints', () => {
  it('rebuilds the public URL from Host and X-Forwarded-Proto', () => {
    const r = publicRequest(new Request('http://datonum-api:8787/api/health?x=1', { headers: { host: 'datonum.com', 'x-forwarded-proto': 'https' } }));
    expect(r.url).toBe('https://datonum.com/api/health?x=1');
  });
  it('stays http without the forwarded proto, takes the first of a list, and keeps method, body and headers', async () => {
    const plain = publicRequest(new Request('http://datonum-api:8787/a', { headers: { host: 'datonum.com' } }));
    expect(plain.url).toBe('http://datonum.com/a');
    const r = publicRequest(
      new Request('http://datonum-api:8787/p', { method: 'POST', body: 'hello', headers: { host: 'datonum.com', 'x-forwarded-proto': 'https, http', origin: 'https://datonum.com' } }),
    );
    expect(r.url).toBe('https://datonum.com/p');
    expect(r.method).toBe('POST');
    expect(r.headers.get('origin')).toBe('https://datonum.com');
    expect(await r.text()).toBe('hello');
  });
  it('leaves the request alone when Host is missing or not a plain host', () => {
    expect(publicRequest(new Request('http://datonum-api:8787/a')).url).toBe('http://datonum-api:8787/a');
    expect(publicRequest(new Request('http://datonum-api:8787/a', { headers: { host: 'evil.example/x@y' } })).url).toBe('http://datonum-api:8787/a');
  });
  it('reads ip, country and city from the Cloudflare headers', () => {
    const h = clientHints(new Request('https://datonum.com/', { headers: { 'cf-connecting-ip': '203.0.113.9', 'cf-ipcountry': 'es', 'cf-ipcity': 'Alicante' } }));
    expect(h).toEqual({ ip: '203.0.113.9', country: 'ES', city: 'Alicante' });
  });
  it('gives empty hints without them, and treats XX and T1 as no country', () => {
    expect(clientHints(new Request('https://datonum.com/'))).toEqual({ ip: '', country: null, city: null });
    expect(clientHints(new Request('https://datonum.com/', { headers: { 'cf-ipcountry': 'XX' } })).country).toBeNull();
    expect(clientHints(new Request('https://datonum.com/', { headers: { 'cf-ipcountry': 'T1' } })).country).toBeNull();
  });
});

describe('same-origin behind proxy', () => {
  it('accepts the public origin when nginx forwards Host and X-Forwarded-Proto', async () => {
    const { handle } = await boot();
    const headers = { host: 'datonum.com', 'x-forwarded-proto': 'https', origin: 'https://datonum.com', 'cf-connecting-ip': '203.0.113.5' };
    const ok = await raw(handle.port, 'POST', '/api/health', headers);
    expect(ok.status).not.toBe(403);
    const internal = await raw(handle.port, 'POST', '/api/health', { ...headers, origin: 'http://datonum-api:8787' });
    expect(internal.status).toBe(403);
    const other = await raw(handle.port, 'POST', '/api/health', { ...headers, origin: 'https://evil.example' });
    expect(other.status).toBe(403);
    const noProto = await raw(handle.port, 'POST', '/api/health', { host: 'datonum.com', origin: 'https://datonum.com' });
    expect(noProto.status).toBe(403);
  });
  it('serves health and answers JSON 404 for unknown paths', async () => {
    const { handle } = await boot();
    const h = await raw(handle.port, 'GET', '/api/health', { host: 'datonum.com' });
    expect(h.status).toBe(200);
    expect(JSON.parse(h.body)).toEqual({ ok: true, db: true });
    const nf = await raw(handle.port, 'GET', '/somewhere', { host: 'datonum.com' });
    expect(nf.status).toBe(404);
    expect(JSON.parse(nf.body)).toEqual({ error: 'not_found' });
  });
});

describe('client hints in routes', () => {
  it('the session place label comes from CF-IPCity and CF-IPCountry', async () => {
    const env = await createEnv();
    await env.DB.prepare("insert into users (id, email, created_at) values ('u1', 'a@acme.io', 1)").run();
    const req = new Request('https://datonum.com/', { headers: { 'cf-ipcity': 'Alicante', 'cf-ipcountry': 'ES', 'user-agent': 'x' } });
    await createSession(env, 'u1', req);
    expect(await env.DB.prepare('select place from sessions').first<string>('place')).toBe('Alicante, ES');
    await env.DB.prepare('delete from sessions').run();
    await createSession(env, 'u1', new Request('https://datonum.com/', { headers: { 'cf-ipcountry': 'ES' } }));
    expect(await env.DB.prepare('select place from sessions').first<string>('place')).toBe('ES');
    await env.DB.prepare('delete from sessions').run();
    await createSession(env, 'u1', new Request('https://datonum.com/'));
    expect(await env.DB.prepare('select place from sessions').first('place')).toBeNull();
  });
  it('GET /api/geo answers from CF-IPCountry, XX without it', async () => {
    const { handle } = await boot();
    const es = await raw(handle.port, 'GET', '/api/geo', { host: 'datonum.com', 'cf-ipcountry': 'GB' });
    expect(JSON.parse(es.body)).toEqual({ country: 'GB' });
    const none = await raw(handle.port, 'GET', '/api/geo', { host: 'datonum.com' });
    expect(JSON.parse(none.body)).toEqual({ country: 'XX' });
  });
});

describe('rate-limit reservation (AE2)', () => {
  it('does not prune the global rate_events table inside the locked transaction', async () => {
    const env = await createEnv();
    const calls: string[] = [];
    const real = env.DB.tx.bind(env.DB);
    const spy: Db = {
      ...env.DB,
      prepare: env.DB.prepare.bind(env.DB),
      batch: env.DB.batch.bind(env.DB),
      exec: env.DB.exec.bind(env.DB),
      close: env.DB.close.bind(env.DB),
      tx: (fn) =>
        real((inner) => {
          const wrapped: Db = { ...inner, prepare: (sql: string) => (calls.push(sql), inner.prepare(sql)), tx: inner.tx.bind(inner), batch: inner.batch.bind(inner), exec: inner.exec.bind(inner), close: inner.close.bind(inner) };
          return fn(wrapped);
        }),
    };
    await env.DB.prepare('insert into rate_events (key, at) values (?, ?)').bind('old', Date.now() - 2 * 86_400_000).run();
    const r = await reserveCodeSlots({ ...env, DB: spy }, 'x@acme.io', '203.0.113.1');
    expect(r.ok).toBe(true);
    expect(calls.some((s) => s.includes('delete from rate_events'))).toBe(false);
    expect(calls.some((s) => s.includes('pg_advisory_xact_lock'))).toBe(true);
    // The prune still happens, after the transaction.
    expect(await env.DB.prepare("select count(*) as n from rate_events where key = 'old'").first<number>('n')).toBe(0);
  });
});

describe('environment check', () => {
  it.each(['DATABASE_URL', 'CODE_PEPPER', 'SITE_URL', 'MAIL_FROM'])('names %s when it is missing, and nothing else', (name) => {
    const env = { ...ENV, [name]: undefined } as Record<string, string | undefined>;
    let err: unknown;
    try {
      checkEnv(env);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MissingEnvError);
    const msg = (err as Error).message;
    expect(msg).toContain(name);
    expect(msg).not.toContain('secret-value');
  });
  it('treats an empty value as missing', () => {
    expect(() => checkEnv({ ...ENV, CODE_PEPPER: '' })).toThrow(/CODE_PEPPER/);
  });
  it('startServer refuses to start without them', async () => {
    await expect(startServer({ port: 0, dataDir: tempDir(), env: { ...ENV, SITE_URL: undefined } })).rejects.toThrow(/SITE_URL/);
  });
  it('main exits 1 printing only the variable name', async () => {
    const exit = vi.fn();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await main({ ...ENV, MAIL_FROM: undefined }, exit as never);
    const out = err.mock.calls.flat().join(' ');
    err.mockRestore();
    expect(exit).toHaveBeenCalledWith(1);
    expect(out).toContain('MAIL_FROM');
    expect(out).not.toContain('secret-value');
  });
});

describe('jobs', () => {
  it('schedules retention at 17 3 * * * and the backup at 47 3 * * * (UTC) by default, with neither TEST_HOOKS nor JOBS set', async () => {
    expect(SCHEDULES).toEqual({ retention: '17 3 * * *', backup: '47 3 * * *' });
    const prod = await boot({ dumpFn: vi.fn() as unknown as DumpFn });
    expect(prod.handle.jobs.retention!.getPattern()).toBe('17 3 * * *');
    expect(prod.handle.jobs.backup!.getPattern()).toBe('47 3 * * *');
    expect((prod.handle.jobs.backup as unknown as { options: { timezone: string } }).options.timezone).toBe('UTC');
  });
  it('jobs are off with TEST_HOOKS set, or with JOBS=off, and on for any other JOBS value', async () => {
    expect((await boot({ env: { ...ENV, TEST_HOOKS: '1' } })).handle.jobs).toEqual({});
    expect((await boot({ env: { ...ENV, JOBS: 'off' } })).handle.jobs).toEqual({});
    expect((await boot({ env: { ...ENV, JOBS: 'OFF' } })).handle.jobs).toEqual({});
    expect(Object.keys((await boot({ env: { ...ENV, JOBS: 'on' } })).handle.jobs).sort()).toEqual(['backup', 'retention']);
  });
  it('the server creates no croner schedule besides retention and backup (no jobs sweep, P32)', async () => {
    cronsMade.length = 0;
    await boot({ dumpFn: vi.fn() as unknown as DumpFn });
    expect(cronsMade).toEqual(['17 3 * * *', '47 3 * * *']);
    cronsMade.length = 0;
    await boot({ env: { ...ENV, TEST_HOOKS: '1' } });
    expect(cronsMade).toEqual([]);
  });
  it('with jobsEnabled off (TEST_HOOKS) the job runner still starts (request-driven work), the daily runs do not', async () => {
    const ran: unknown[] = [];
    registerJob('email', async (_e, p) => void ran.push(p));
    const { handle, db } = await boot({ env: { ...ENV, TEST_HOOKS: '1' } });
    expect(handle.jobs).toEqual({});
    await db.tx(async (t) => enqueue(t, 'email', { hello: 1 }));
    await vi.waitFor(() => expect(ran).toEqual([{ hello: 1 }]));
    await vi.waitFor(async () => expect(await db.prepare('select status from jobs').first('status')).toBe('done'));
  });
  it('close() stops the job runner before closing the pool', async () => {
    const db = openPg(new PGlite());
    const order: string[] = [];
    const realClose = db.close.bind(db);
    vi.spyOn(db, 'close').mockImplementation(async () => { order.push('db'); await realClose(); });
    const handle = await startServer({ port: 0, dataDir: tempDir(), env: { ...ENV, TEST_HOOKS: '1' }, db });
    const realStop = handle.runner.stop.bind(handle.runner);
    vi.spyOn(handle.runner, 'stop').mockImplementation(async () => { order.push('runner'); await realStop(); });
    await handle.close();
    expect(order).toEqual(['runner', 'db']);
  });
  it('warns once at startup when DATONUM_VAT_ID is set but malformed, without the value (Ruling QB2)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await boot();
    await boot({ env: { ...ENV, DATONUM_VAT_ID: 'ES 12345678-Z' } });
    expect(warn).not.toHaveBeenCalled();
    await boot({ env: { ...ENV, DATONUM_VAT_ID: 'not-a-vat-id!' } });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toMatch(/^DATONUM_VAT_ID is not a VAT number/);
    expect(warn.mock.calls.flat().join(' ')).not.toContain('not-a-vat-id');
    warn.mockRestore();
    log.mockRestore();
  });
  it('says once per skipped N8N_DENY_IPS entry at startup (plan 3b, C4)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await boot({ env: { ...ENV, N8N_DENY_IPS: '51.15.20.0/24, nope, 2a01::/64' } });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('N8N_DENY_IPS: skipped "nope" (not an IP address or CIDR subnet)');
    warn.mockClear();
    await boot({ env: { ...ENV, N8N_DENY_IPS: '51.15.20.0/24' } });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
    log.mockRestore();
  });
  it('the startup line says whether the jobs are on', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await boot();
    await boot({ env: { ...ENV, JOBS: 'off' } });
    const lines = log.mock.calls.flat().join('\n');
    log.mockRestore();
    expect(lines).toContain('(jobs on)');
    expect(lines).toContain('(jobs off)');
  });
  it('the retention job runs the retention jobs', async () => {
    const { handle, db } = await boot({ dumpFn: vi.fn() as unknown as DumpFn });
    await db.prepare('insert into rate_events (key, at) values (?, ?)').bind('old', Date.now() - 3 * 86_400_000).run();
    await handle.jobs.retention!.trigger();
    expect(await db.prepare('select count(*) as n from rate_events').first<number>('n')).toBe(0);
  });
  it('the backup job runs pg_dump into <dataDir>/backups', async () => {
    const dumpFn = vi.fn(async (_url: string, file: string) => writeFileSync(file, 'dump'));
    const { handle, dataDir } = await boot({ dumpFn });
    await handle.jobs.backup!.trigger();
    expect(dumpFn).toHaveBeenCalledOnce();
    expect(readdirSync(join(dataDir, 'backups')).sort()).toEqual([expect.stringMatching(/\.dump$/), 'last-success']);
  });
});

describe('body limit (BA2)', () => {
  const post = (port: number, headers: Record<string, string>, chunks: Buffer[]) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/scans/anonymous', headers: { host: 'datonum.com', 'x-forwarded-proto': 'https', origin: 'https://datonum.com', 'content-type': 'application/json', ...headers } }, (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => resolve({ status: res.statusCode!, body }));
      });
      // The server may answer 413 and close while the client is still writing: EPIPE after the response is expected.
      req.on('socket', (sock) => sock.on('error', () => {}));
      req.on('error', () => {});
      setTimeout(() => reject(new Error('no response')), 8000).unref();
      for (const c of chunks) req.write(c);
      req.end();
    });
  it('answers a JSON 413 above 9 MB, by Content-Length and by a chunked stream', async () => {
    const { handle } = await boot();
    const big = Buffer.alloc(9 * 1024 * 1024 + 10, 0x61);
    const declared = await post(handle.port, { 'content-length': String(big.length) }, [big]);
    expect(declared.status).toBe(413);
    expect(JSON.parse(declared.body)).toEqual({ error: 'too_large' });
    const chunked = await post(handle.port, { 'transfer-encoding': 'chunked' }, [big.subarray(0, 5_000_000), big.subarray(5_000_000)]);
    expect(chunked.status).toBe(413);
    expect(JSON.parse(chunked.body)).toEqual({ error: 'too_large' });
  });
  it('lets a normal body through to the route', async () => {
    const { handle } = await boot();
    const r = await post(handle.port, {}, [Buffer.from('{}')]);
    expect(r.status).not.toBe(413);
  });
});

describe('backups', () => {
  const stub: DumpFn = async (_url, file) => writeFileSync(file, 'PGDMP-stub');
  const day = (n: number) => new Date(Date.UTC(2026, 11, n, 3, 47, 0));

  it('writes a dated file into <dataDir>/backups with owner-only permissions', async () => {
    const dir = tempDir();
    const file = await runBackup({ dataDir: dir, databaseUrl: ENV.DATABASE_URL, dumpFn: stub, now: day(1) });
    expect(file).toBe(join(dir, 'backups', 'datonum-20261201T034700Z.dump'));
    expect(readFileSync(file, 'utf8')).toBe('PGDMP-stub');
    expect(statSync(file).mode & 0o077).toBe(0);
  });
  it('keeps the newest 7 and removes older ones, leaving other files alone', async () => {
    expect(BACKUP_KEEP).toBe(7);
    const dir = tempDir();
    writeFileSync(join(dir, 'notes.txt'), 'x');
    for (let i = 1; i <= 10; i++) await runBackup({ dataDir: dir, databaseUrl: ENV.DATABASE_URL, dumpFn: stub, now: day(i) });
    const names = readdirSync(join(dir, 'backups')).filter((n) => n !== LAST_SUCCESS).sort();
    expect(names).toHaveLength(7);
    expect(names[0]).toBe('datonum-20261204T034700Z.dump');
    expect(names.at(-1)).toBe('datonum-20261210T034700Z.dump');
    expect(existsSync(join(dir, 'notes.txt'))).toBe(true);
  });
  it('a failed dump keeps the earlier backups, leaves no partial file and does not print the URL', async () => {
    const dir = tempDir();
    for (let i = 1; i <= 7; i++) await runBackup({ dataDir: dir, databaseUrl: ENV.DATABASE_URL, dumpFn: stub, now: day(i) });
    const failing: DumpFn = async (_u, file) => {
      writeFileSync(file, 'partial');
      throw new Error(`pg_dump failed for ${ENV.DATABASE_URL}`);
    };
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(runBackup({ dataDir: dir, databaseUrl: ENV.DATABASE_URL, dumpFn: failing, now: day(8) })).rejects.toThrow('backup failed');
    const logged = err.mock.calls.flat().join(' ');
    err.mockRestore();
    expect(logged).not.toContain('secret-value');
    const names = readdirSync(join(dir, 'backups')).filter((n) => n !== LAST_SUCCESS).sort();
    expect(names).toHaveLength(7);
    expect(names.every((n) => n.endsWith('.dump'))).toBe(true);
  });
  it('prunes by age as well as by count: a dump older than 7 days goes even when fewer than 7 are kept', async () => {
    const dir = tempDir();
    await runBackup({ dataDir: dir, databaseUrl: ENV.DATABASE_URL, dumpFn: stub, now: day(1) });
    await runBackup({ dataDir: dir, databaseUrl: ENV.DATABASE_URL, dumpFn: stub, now: day(8) }); // exactly 7 days: kept
    expect(readdirSync(join(dir, 'backups')).filter((n) => n.endsWith('.dump'))).toHaveLength(2);
    await runBackup({ dataDir: dir, databaseUrl: ENV.DATABASE_URL, dumpFn: stub, now: new Date(Date.UTC(2026, 11, 8, 3, 47, 1)) });
    const names = readdirSync(join(dir, 'backups')).filter((n) => n.endsWith('.dump')).sort();
    expect(names).toEqual(['datonum-20261208T034700Z.dump', 'datonum-20261208T034701Z.dump']);
  });
  it('logs the exit code, the signal and the first stderr line, never the environment or the URL', async () => {
    const dir = tempDir();
    const failing: DumpFn = async () => {
      throw Object.assign(new Error(`Command failed: pg_dump ${ENV.DATABASE_URL}`), {
        code: 1, signal: 'SIGTERM', stderr: '\npg_dump: error: connection to server failed: FATAL: password authentication failed\nsecond line',
        env: { PGPASSWORD: 'hunter2' },
      });
    };
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(runBackup({ dataDir: dir, databaseUrl: ENV.DATABASE_URL, dumpFn: failing, now: day(1) })).rejects.toThrow('backup failed');
    const logged = err.mock.calls.flat().join(' ');
    err.mockRestore();
    expect(logged).toContain('code 1');
    expect(logged).toContain('signal SIGTERM');
    expect(logged).toContain('password authentication failed');
    expect(logged).not.toContain('second line');
    expect(logged).not.toContain('hunter2');
    expect(logged).not.toContain(ENV.DATABASE_URL);
    expect(existsSync(join(dir, 'backups', LAST_SUCCESS))).toBe(false);
  });
  it('removes stale *.partial files at the start of a run', async () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'backups'), { recursive: true });
    writeFileSync(join(dir, 'backups', 'datonum-20261130T034700Z.dump.partial'), 'half');
    await runBackup({ dataDir: dir, databaseUrl: ENV.DATABASE_URL, dumpFn: stub, now: day(1) });
    expect(readdirSync(join(dir, 'backups')).filter((n) => n.endsWith('.partial'))).toEqual([]);
  });
  it('writes last-success with the ISO time after a good backup, and leaves it alone after a failed one', async () => {
    const dir = tempDir();
    await runBackup({ dataDir: dir, databaseUrl: ENV.DATABASE_URL, dumpFn: stub, now: day(1) });
    const marker = join(dir, 'backups', LAST_SUCCESS);
    expect(readFileSync(marker, 'utf8').trim()).toBe('2026-12-01T03:47:00.000Z');
    expect(statSync(marker).mode & 0o077).toBe(0);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(runBackup({ dataDir: dir, databaseUrl: ENV.DATABASE_URL, dumpFn: async () => { throw new Error('x'); }, now: day(2) })).rejects.toThrow();
    err.mockRestore();
    expect(readFileSync(marker, 'utf8').trim()).toBe('2026-12-01T03:47:00.000Z');
  });
  it('passes the database URL to the dump function, not on a command line it builds itself', async () => {
    const seen: string[] = [];
    await runBackup({ dataDir: tempDir(), databaseUrl: ENV.DATABASE_URL, dumpFn: async (u, f) => (seen.push(u), writeFileSync(f, 'x')), now: day(1) });
    expect(seen).toEqual([ENV.DATABASE_URL]);
  });
});

describe('shutdown', () => {
  it('SIGTERM stops the jobs, the HTTP server and closes the pool, then exits 0', async () => {
    const db = openPg(new PGlite());
    const close = vi.spyOn(db, 'close');
    const exit = vi.fn();
    const handle = await startServer({ port: 0, dataDir: tempDir(), env: ENV, db, dumpFn: vi.fn() as unknown as DumpFn, exit: exit as never });
    const port = handle.port;
    process.emit('SIGTERM');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    expect(close).toHaveBeenCalledOnce();
    expect(handle.jobs.retention!.isRunning()).toBe(false);
    await expect(raw(port, 'GET', '/api/health', { host: 'datonum.com' })).rejects.toThrow();
    expect(process.listenerCount('SIGTERM')).toBe(0);
  });
  it('close() is idempotent and removes the signal handlers', async () => {
    const before = process.listenerCount('SIGTERM');
    const db = openPg(new PGlite());
    const close = vi.spyOn(db, 'close');
    const handle = await startServer({ port: 0, dataDir: tempDir(), env: ENV, db });
    expect(process.listenerCount('SIGTERM')).toBe(before + 1);
    await handle.close();
    await handle.close();
    expect(close).toHaveBeenCalledOnce();
    expect(process.listenerCount('SIGTERM')).toBe(before);
  });
});

void BINDINGS;
