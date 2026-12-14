// Back-office settings on the API (plan 4, Task 1). The live settings are the highest `settings_versions` row, cached in memory
// (one API process) and replaced on save; no row = DEFAULT_SETTINGS (version 0).
import type { Env } from '../env';
import { DEFAULT_SETTINGS, deepFreeze, termsChanged, type Settings, type SettingsInput } from '../../src/lib/settings';
import { publishAdmin } from './bus';

type Row = { version: number; data: unknown; saved_at: number | string };
type TermsRow = { version: number; saved_at: number | string };

let cache: Settings | null = null;

/** Forgets the cached settings (tests that swap the database). */
export function resetSettingsCache(): void {
  cache = null;
}

const parse = (d: unknown): SettingsInput => (typeof d === 'string' ? JSON.parse(d) : d) as SettingsInput;

type Reader = Pick<Env['DB'], 'prepare'>;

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

/** Saves `input` as the next version (one transaction), replaces the cache, then tells the admin screens. */
export async function saveSettings(env: Env, input: SettingsInput, by: string): Promise<Settings> {
  const saved = await env.DB.tx(async (db) => {
    // Serializes saves so the previous version read below is the one this row follows.
    await db.prepare('lock table settings_versions in exclusive mode').run();
    const prev = await load(db);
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
