// Back-office settings on the API (plan 4, Task 1). The live settings are the highest `settings_versions` row, cached in memory
// (one API process) and replaced on save; no row = DEFAULT_SETTINGS (version 0).
import type { Env } from '../env';
import { DEFAULT_SETTINGS, deepFreeze, termsChanged, type Settings, type SettingsInput } from '../../src/lib/settings';
import { publishAdmin } from './bus';
import { HttpError } from './http';

type Row = { version: number; data: unknown; saved_at: number | string };
type TermsRow = { version: number; saved_at: number | string };

let cache: Settings | null = null;

/** Forgets the cached settings (tests that swap the database). */
export function resetSettingsCache(): void {
  cache = null;
}

const parse = (d: unknown): SettingsInput => (typeof d === 'string' ? JSON.parse(d) : d) as SettingsInput;

type Reader = Pick<Env['DB'], 'prepare'>;

/** The Terms version of the latest save that changed the Terms (PF4-2), read from the table; 0 = the built-in defaults. */
async function liveTermsVersion(db: Reader): Promise<number> {
  const row = await db.prepare('select version from settings_versions where terms_changed order by version desc limit 1').first<{ version: number }>();
  return row ? Number(row.version) : 0;
}

async function load(db: Reader): Promise<Settings> {
  const row = await db.prepare('select version, data, saved_at from settings_versions order by version desc limit 1').first<Row>();
  if (!row) return DEFAULT_SETTINGS;
  const terms = await db.prepare('select version, saved_at from settings_versions where terms_changed order by version desc limit 1').first<TermsRow>();
  return deepFreeze({
    ...parse(row.data),
    version: row.version,
    savedAt: Number(row.saved_at),
    termsVersion: terms ? terms.version : 0,
    termsUpdatedAt: terms ? Number(terms.saved_at) : null,
  });
}

/** Keeps the newer of the cached and the loaded settings: a read that started before a save never replaces it. */
function remember(s: Settings): Settings {
  if (!cache || s.version > cache.version) cache = s;
  return cache;
}

/** The live settings (frozen; read them on each request path, never keep them in a module constant). */
export async function currentSettings(env: Env): Promise<Settings> {
  return cache ?? remember(await load(env.DB));
}

/**
 * Saves `input` as the next version (one transaction), replaces the cache, then tells the admin screens. `baseVersion` (T14): the
 * version the Settings form was loaded from; when another save has landed since (it is not the live version, under the lock),
 * HttpError 409 `settings_changed` and nothing is written, so a form never overwrites a save it did not see. A body without a
 * whole-number baseVersion (an old cached admin page) is refused the same way.
 */
export async function saveSettings(env: Env, input: SettingsInput, by: string, baseVersion: unknown): Promise<Settings> {
  const saved = await env.DB.tx(async (db) => {
    // Serializes saves so the previous version read below is the one this row follows.
    await db.prepare('lock table settings_versions in exclusive mode').run();
    const prev = await load(db);
    if (prev.version !== baseVersion) throw new HttpError(409, 'settings_changed');
    const changed = prev.version === 0 ? termsChanged(DEFAULT_SETTINGS, input) : termsChanged(prev, input);
    await db
      .prepare('insert into settings_versions (data, saved_at, saved_by, terms_changed) values (?::jsonb, ?, ?, ?)')
      .bind(JSON.stringify(input), Date.now(), by, changed)
      .run();
    return load(db);
  });
  remember(saved);
  publishAdmin({ type: 'admin', change: 'settings' });
  return saved;
}

/** Who saved the live version (the admin's email); null before the first Save. Admin screens only. */
export async function currentSavedBy(env: Env): Promise<string | null> {
  const row = await env.DB.prepare('select saved_by as "savedBy" from settings_versions order by version desc limit 1').first<{ savedBy: string }>();
  return row ? row.savedBy : null;
}

/**
 * F-r2: an order is only made on the Terms the client was shown. The site is static, so the order dialog and the quote row print
 * the guarantee, delivery days and inputs of the build (SITE_SETTINGS.termsVersion), and /terms is the build's too; between a
 * Save that changes the Terms and the finished rebuild, the page lags the API. Run in the transaction that freezes the terms
 * (insertOrder): a share lock waits for a Save in progress (saveSettings holds an exclusive one), then the live Terms version is
 * read from the table. HttpError 409 `terms_changed` (nothing written) unless the version the page sent and the version of the
 * settings frozen on the order both equal it.
 * A page cached from before this check sends no version (`seen` undefined, null or not a whole number): it is treated as the
 * defaults' version 0, so it still orders while no Save has changed the Terms, and is refused once one has (live > 0).
 */
export async function checkTermsVersion(db: Reader, frozen: Pick<Settings, 'termsVersion'>, seen: unknown): Promise<void> {
  await db.prepare('lock table settings_versions in share mode').run();
  const live = await liveTermsVersion(db);
  const shown = typeof seen === 'number' && Number.isInteger(seen) ? seen : 0;
  if (shown !== live || frozen.termsVersion !== live) throw new HttpError(409, 'terms_changed');
}
