import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from './pg';

/**
 * The schema files, applied in name order: `worker/db/pg/NNNN_name.sql` when run from source. The esbuild bundle
 * (`npm run build:api`) sits at `dist-api/server.mjs` with the files copied beside it in `dist-api/migrations/`, which
 * wins when present.
 */
export const MIGRATIONS_DIR = fileURLToPath(existsSync(new URL('./migrations/', import.meta.url)) ? new URL('./migrations/', import.meta.url) : new URL('../db/pg/', import.meta.url));

// Any constant works; it only has to be the same for every process that migrates this database.
const MIGRATION_LOCK = 4_720_261_210;

/**
 * Applies every schema file not yet recorded in `schema_migrations`, all in one transaction under an advisory lock, so
 * two servers starting at once apply each file exactly once and a failing file leaves nothing half-done.
 * Returns the names applied by this call.
 */
export async function migrate(db: Db, dir = MIGRATIONS_DIR): Promise<string[]> {
  const files = (await readdir(dir)).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();
  return db.tx(async (t) => {
    await t.prepare('select pg_advisory_xact_lock(?)').bind(MIGRATION_LOCK).run();
    await t.exec('create table if not exists schema_migrations (name text primary key, applied_at bigint not null)');
    const done = new Set((await t.prepare('select name from schema_migrations').all<{ name: string }>()).results.map((r) => r.name));
    const applied: string[] = [];
    for (const f of files) {
      if (done.has(f)) continue;
      await t.exec(await readFile(join(dir, f), 'utf8'));
      await t.prepare('insert into schema_migrations (name, applied_at) values (?, ?)').bind(f, Date.now()).run();
      applied.push(f);
    }
    return applied;
  });
}
