import { execFile } from 'node:child_process';
import { chmod, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Dumps the database at `url` into `file`. Injectable so unit tests need no pg_dump. */
export type DumpFn = (url: string, file: string) => Promise<void>;

export const BACKUP_KEEP = 7;
/** Privacy Policy: server nightly backups are kept up to 7 days. Pruned by age as well as by count. */
export const BACKUP_MAX_AGE_DAYS = 7;
/** Written after every successful backup (ISO timestamp); `docs/launch.md` says how to check it. */
export const LAST_SUCCESS = 'last-success';
const NAME = /^datonum-\d{8}T\d{6}Z\.dump$/;

/** pg_dump, custom format. The connection goes in PG* variables, so the password never appears in a process listing. */
export const pgDump: DumpFn = async (url, file) => {
  const u = new URL(url);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    PGHOST: decodeURIComponent(u.hostname),
    PGPORT: u.port || '5432',
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
    PGDATABASE: decodeURIComponent(u.pathname.slice(1)),
  };
  const sslmode = u.searchParams.get('sslmode');
  if (sslmode) env.PGSSLMODE = sslmode;
  await run('pg_dump', ['--format=custom', '--no-owner', '--file', file], { env, timeout: 15 * 60_000 });
};

/** What went wrong, without the environment or the connection string: exit code, signal and the first stderr line. */
function describeFailure(err: unknown): string {
  const e = err as { name?: unknown; code?: unknown; signal?: unknown; stderr?: unknown } | null;
  const parts = [typeof e?.name === 'string' ? e.name : 'error'];
  if (e?.code !== undefined && e.code !== null) parts.push(`exit/code ${String(e.code).slice(0, 40)}`);
  if (e?.signal) parts.push(`signal ${String(e.signal).slice(0, 40)}`);
  const first = (typeof e?.stderr === 'string' ? e.stderr : Buffer.isBuffer(e?.stderr) ? e.stderr.toString('utf8') : '')
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean);
  return first ? `${parts.join(', ')}: ${first.slice(0, 300)}` : parts.join(', ');
}

/** The instant in a dump's file name (`datonum-YYYYMMDDTHHMMSSZ.dump`). */
function stampTime(name: string): number {
  const m = /^datonum-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\.dump$/.exec(name)!;
  return Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!);
}

const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

/**
 * Writes `<dataDir>/backups/datonum-YYYYMMDDTHHMMSSZ.dump` (via a temp name, so a failed dump never leaves a file that
 * looks complete) and keeps the newest 7 that are no more than 7 days old. Stale `*.partial` files from a crashed run are removed first, and
 * `last-success` (ISO timestamp) is written after each good backup. Returns the file path. A failure keeps the earlier backups and throws
 * "backup failed" without the underlying message, which could carry the connection string.
 */
export async function runBackup(opts: { dataDir: string; databaseUrl: string; dumpFn?: DumpFn; now?: Date; keep?: number }): Promise<string> {
  const dir = join(opts.dataDir, 'backups');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const n of await readdir(dir)) if (n.endsWith('.partial')) await rm(join(dir, n), { force: true });
  const now = opts.now ?? new Date();
  const file = join(dir, `datonum-${stamp(now)}.dump`);
  const tmp = `${file}.partial`;
  try {
    await (opts.dumpFn ?? pgDump)(opts.databaseUrl, tmp);
    await chmod(tmp, 0o600);
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true });
    console.error(`backup failed (${describeFailure(err)})`);
    throw new Error('backup failed');
  }
  const keep = opts.keep ?? BACKUP_KEEP;
  const dumps = (await readdir(dir)).filter((n) => NAME.test(n)).sort().reverse();
  const cutoff = now.getTime() - BACKUP_MAX_AGE_DAYS * 86_400_000;
  const old = dumps.filter((n, i) => i >= keep || stampTime(n) < cutoff);
  for (const n of old) await rm(join(dir, n), { force: true });
  await writeFile(join(dir, LAST_SUCCESS), `${now.toISOString()}\n`, { mode: 0o600 });
  return file;
}
