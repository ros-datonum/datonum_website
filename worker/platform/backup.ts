import { execFile } from 'node:child_process';
import { chmod, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Dumps the database at `url` into `file`. Injectable so unit tests need no pg_dump. */
export type DumpFn = (url: string, file: string) => Promise<void>;

export const BACKUP_KEEP = 7;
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

const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

/**
 * Writes `<dataDir>/backups/datonum-YYYYMMDDTHHMMSSZ.dump` (via a temp name, so a failed dump never leaves a file that
 * looks complete) and keeps the newest 7. Returns the file path. A failure keeps the earlier backups and throws
 * "backup failed" without the underlying message, which could carry the connection string.
 */
export async function runBackup(opts: { dataDir: string; databaseUrl: string; dumpFn?: DumpFn; now?: Date; keep?: number }): Promise<string> {
  const dir = join(opts.dataDir, 'backups');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `datonum-${stamp(opts.now ?? new Date())}.dump`);
  const tmp = `${file}.partial`;
  try {
    await (opts.dumpFn ?? pgDump)(opts.databaseUrl, tmp);
    await chmod(tmp, 0o600);
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true });
    console.error(`backup failed (${err instanceof Error ? err.name : 'error'})`);
    throw new Error('backup failed');
  }
  const keep = opts.keep ?? BACKUP_KEEP;
  const old = (await readdir(dir)).filter((n) => NAME.test(n)).sort().reverse().slice(keep);
  for (const n of old) await rm(join(dir, n), { force: true });
  return file;
}
