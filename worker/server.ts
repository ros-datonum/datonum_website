import { serve, type ServerType } from '@hono/node-server';
import { Cron } from 'croner';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Env } from './env';
import { app, jobs } from './index';
import { closeAll, openBus } from './lib/bus';
import { apiFeatures } from './lib/features';
import { startJobRunner } from './lib/jobs';
import { skippedDenyEntries } from './lib/n8nGuard';
import { outboundConfig } from './lib/outbound';
import { requesterFields } from './lib/tax';
import { runBackup, type DumpFn } from './platform/backup';
import { openFiles } from './platform/files';
import { MIGRATIONS_DIR, migrate } from './platform/migrate';
import { openPg, type Db } from './platform/pg';
import { publicRequest } from './platform/request';
import { staticHandler } from './platform/static';

/**
 * Ruling AK2: the daily housekeeping runs (retention, backup) run unless this is a test/dev server (TEST_HOOKS set) or
 * JOBS=off. The job runner (worker/lib/jobs.ts) is not housekeeping: it always starts, because requests queue work on it.
 */
export function jobsEnabled(source: Source): boolean {
  return !source.TEST_HOOKS && source.JOBS?.trim().toLowerCase() !== 'off';
}

/** Variables the server cannot run without. Everything else has a safe default (mail and OAuth features then answer errors). */
export const REQUIRED_ENV = ['DATABASE_URL', 'CODE_PEPPER', 'SITE_URL', 'MAIL_FROM'] as const;

/** UTC, off the hour so it does not queue behind other jobs on the VPS. */
export const SCHEDULES = { retention: '17 3 * * *', backup: '47 3 * * *' } as const;

export class MissingEnvError extends Error {
  constructor(readonly variable: string) {
    super(`missing required environment variable ${variable}`);
    this.name = 'MissingEnvError';
  }
}

type Source = Record<string, string | undefined>;

/** Throws MissingEnvError naming the first missing or empty variable. Never includes a value. */
export function checkEnv(source: Source): void {
  for (const name of REQUIRED_ENV) if (!source[name]?.trim()) throw new MissingEnvError(name);
}

export type ServerOptions = {
  port: number;
  /** The data volume (/data): `files/` for workflows, `backups/` for dumps. */
  dataDir: string;
  env: Source;
  /** Tests: a database to use instead of opening DATABASE_URL (the URL is still required). */
  db?: Db;
  /** Tests: replaces pg_dump. */
  dumpFn?: DumpFn;
  migrationsDir?: string;
  /** Called after SIGTERM/SIGINT shutdown completes. Default process.exit. */
  exit?: (code: number) => void;
};

export type ServerHandle = {
  port: number;
  jobs: { retention?: Cron; backup?: Cron };
  /** The event-driven job runner (worker/lib/jobs.ts); runs whatever JOBS and TEST_HOOKS say. */
  runner: { wake(): void; stop(): Promise<void> };
  /** Stops the jobs, the HTTP server and the pool. Safe to call twice. */
  close(): Promise<void>;
};

/** A comma list, trimmed, empties dropped. */
const list = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

export function buildEnv(source: Source, db: Db, dataDir: string): Env {
  return {
    DB: db,
    FILES: openFiles(join(dataDir, 'files')),
    SITE_URL: source.SITE_URL!,
    MAIL_FROM: source.MAIL_FROM!,
    ADMIN_EMAILS: source.ADMIN_EMAILS ?? '',
    BREVO_API_KEY: source.BREVO_API_KEY ?? '',
    ...(source.TEST_HOOKS ? { TEST_HOOKS: source.TEST_HOOKS } : {}),
    CODE_PEPPER: source.CODE_PEPPER!,
    GOOGLE_CLIENT_ID: source.GOOGLE_CLIENT_ID ?? '',
    GOOGLE_CLIENT_SECRET: source.GOOGLE_CLIENT_SECRET ?? '',
    MICROSOFT_CLIENT_ID: source.MICROSOFT_CLIENT_ID ?? '',
    MICROSOFT_CLIENT_SECRET: source.MICROSOFT_CLIENT_SECRET ?? '',
    STRIPE_SECRET_KEY: source.STRIPE_SECRET_KEY ?? '',
    STRIPE_WEBHOOK_SECRET: source.STRIPE_WEBHOOK_SECRET ?? '',
    STRIPE_TAX_RATE_ES: source.STRIPE_TAX_RATE_ES ?? '',
    HOLDED_API_KEY: source.HOLDED_API_KEY ?? '',
    HOLDED_SERIES_ID: source.HOLDED_SERIES_ID ?? '',
    HOLDED_CREDIT_SERIES_ID: source.HOLDED_CREDIT_SERIES_ID ?? '',
    HOLDED_TREASURY_ID: source.HOLDED_TREASURY_ID ?? '',
    N8N_KEY_SECRET: source.N8N_KEY_SECRET ?? '',
    N8N_DENY_IPS: list(source.N8N_DENY_IPS),
    DATONUM_VAT_ID: (source.DATONUM_VAT_ID ?? '').trim(),
    GITHUB_DEPLOY_TOKEN: (source.GITHUB_DEPLOY_TOKEN ?? '').trim(),
    GITHUB_REPO: (source.GITHUB_REPO ?? '').trim(),
    FEATURES: apiFeatures(source),
    OUTBOUND: outboundConfig(source),
  };
}

/** Matches nginx `client_max_body_size 9m`; a chunked body without Content-Length is counted as it streams. */
export const MAX_API_BODY = 9 * 1024 * 1024;

/** The app behind a body-size guard (defence in depth if the proxy is bypassed): JSON 413 on overflow. */
const guarded = new Hono<{ Bindings: Env }>();
guarded.use('/api/*', bodyLimit({ maxSize: MAX_API_BODY, onError: (c) => c.json({ error: 'too_large' }, 413, { 'Cache-Control': 'no-store' }) }));
guarded.all('*', (c) => app.fetch(c.req.raw, c.env));

const errName = (e: unknown) => (e instanceof Error ? e.name : 'error');

export async function startServer(opts: ServerOptions): Promise<ServerHandle> {
  checkEnv(opts.env);
  const db = opts.db ?? openPg(opts.env.DATABASE_URL!);
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const withJobs = jobsEnabled(opts.env);
  const env = buildEnv(opts.env, db, opts.dataDir);
  // Ruling QB2: a malformed DATONUM_VAT_ID is not sent to VIES (checks run without a consultation number). Said once, at
  // startup, without the value.
  if (env.DATONUM_VAT_ID && !requesterFields(env.DATONUM_VAT_ID)) {
    console.warn('DATONUM_VAT_ID is not a VAT number like ES12345678Z: VIES checks run without a consultation number');
  }
  // C4: an N8N_DENY_IPS entry that is neither an address nor a CIDR subnet blocks nothing; say so once per entry.
  for (const entry of skippedDenyEntries(env.N8N_DENY_IPS)) {
    console.warn(`N8N_DENY_IPS: skipped "${entry}" (not an IP address or CIDR subnet)`);
  }
  // A previous server in this process (tests) may have closed the bus on shutdown.
  openBus();

  let server: ServerType | undefined;
  try {
    await migrate(db, opts.migrationsDir ?? MIGRATIONS_DIR);
    // Local and e2e only: STATIC_DIR serves the built site on the same origin. Production static files come from nginx.
    const files = opts.env.STATIC_DIR?.trim() ? await staticHandler(opts.env.STATIC_DIR.trim()) : undefined;
    const fetch = (req: Request) => {
      const request = publicRequest(req);
      const path = new URL(request.url).pathname;
      return files && path !== '/api' && !path.startsWith('/api/') ? files(request) : guarded.fetch(request, env);
    };
    server = await new Promise<ServerType>((resolve, reject) => {
      const s = serve({ fetch, port: opts.port, hostname: opts.port === 0 ? '127.0.0.1' : '0.0.0.0' }, () => resolve(s));
      s.once('error', reject);
    });
  } catch (err) {
    await db.close().catch(() => undefined);
    throw err;
  }
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : opts.port;

  const crons: ServerHandle['jobs'] = {};
  if (withJobs) {
    const options = (name: string) => ({
      timezone: 'UTC',
      protect: true,
      catch: (e: unknown) => console.error(`job failed: ${name} (${errName(e)})`),
    });
    crons.retention = new Cron(SCHEDULES.retention, options('retention'), () => jobs.runRetention(env, Date.now()).then(() => undefined));
    crons.backup = new Cron(SCHEDULES.backup, options('backup'), async () => {
      const file = await runBackup({ dataDir: opts.dataDir, databaseUrl: opts.env.DATABASE_URL!, dumpFn: opts.dumpFn });
      console.log(`backup written: ${file}`);
    });
  }

  // Wakes on pg_notify, an in-process kick after each enqueue, a one-shot timer at the next due time, and onListen.
  const runner = startJobRunner(env);

  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      process.off('SIGTERM', onSignal);
      process.off('SIGINT', onSignal);
      // Open SSE streams first: they never end by themselves, so server.close() would wait for the 10 s force below.
      closeAll();
      for (const c of Object.values(crons)) c.stop();
      // Before the pool closes: a run in progress gets a few seconds; an unfinished job keeps its lease and runs later.
      await runner.stop();
      await new Promise<void>((resolve) => {
        const force = setTimeout(() => (server as { closeAllConnections?: () => void }).closeAllConnections?.(), 10_000);
        force.unref();
        server!.close(() => (clearTimeout(force), resolve()));
        (server as { closeIdleConnections?: () => void }).closeIdleConnections?.();
      });
      await db.close();
    })());

  function onSignal() {
    close().then(
      () => exit(0),
      (err) => (console.error(`shutdown failed (${errName(err)})`), exit(1)),
    );
  }
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  console.log(`api listening on ${port}${withJobs ? ' (jobs on)' : ' (jobs off)'}`);
  return { port, jobs: crons, runner, close };
}

/** The process entry: reads the environment, starts the server, exits naming only the variable that is missing. */
export async function main(source: Source = process.env, exit: (code: number) => void = (c) => process.exit(c)): Promise<void> {
  try {
    await startServer({ port: Number(source.PORT) || 8787, dataDir: source.DATA_DIR || '/data', env: source, exit });
  } catch (err) {
    if (err instanceof MissingEnvError) console.error(err.message);
    else console.error(`startup failed (${errName(err)})`);
    exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
