// Plan 4, Task 1: versioned settings, the public endpoint (no flag) and the flag-free admin router.
import { beforeEach, describe, expect, it } from 'vitest';
import { env } from './env';
import { call } from './helpers';
import { admin as adminSession } from './orderSetup';
import { signIn } from './helpers';
import { subscribe } from '../../worker/lib/bus';
import { currentSettings, resetSettingsCache, saveSettings } from '../../worker/lib/settings';
import { DEFAULT_SETTINGS, type SettingsInput } from '../../src/lib/settings';

type Body = Record<string, any>;
/** A PUT body as the Settings form sends it: the input and the version it was loaded from (T14). */
const withBase = async (i: SettingsInput) => ({ ...i, baseVersion: (await currentSettings(env)).version });
const base = (): SettingsInput => {
  const { version: _v, savedAt: _s, termsVersion: _t, termsUpdatedAt: _u, ...rest } = structuredClone(DEFAULT_SETTINGS);
  return rest;
};

beforeEach(async () => {
  env.FEATURES = { orders: false, billing: false, n8n: false };
  await env.DB.exec('truncate settings_versions restart identity');
  resetSettingsCache();
});

describe('settings', () => {
  it('applies the migration: the new tables and columns exist', async () => {
    const cols = async (t: string) => (await env.DB.prepare('select column_name from information_schema.columns where table_name = ?').bind(t).all<{ column_name: string }>()).results.map((r) => r.column_name);
    expect(await cols('settings_versions')).toEqual(expect.arrayContaining(['version', 'data', 'saved_at', 'saved_by', 'terms_changed', 'deploy_requested_at', 'deploy_error']));
    expect(await cols('users')).toEqual(expect.arrayContaining(['marketing_consent_at', 'marketing_consent_version', 'marketing_opted_out_at', 'marketing_last_sent_at', 'admin_note']));
    expect(await cols('pending_identities')).toContain('marketing');
    expect(await cols('orders')).toEqual(expect.arrayContaining(['guarantee_days', 'terms_version']));
    expect(await cols('workflows')).toContain('settings_v');
    expect(await cols('scan_facts')).toContain('settings_v');
  });

  it('GET /api/settings with every flag off: defaults, version 0, no marketing key, no session', async () => {
    const res = await call('GET', '/api/settings');
    expect(res.status).toBe(200);
    const b = (await res.json()) as Body;
    expect(b.version).toBe(0);
    expect(b.prices.L.GBP).toBe(1299);
    expect(b).not.toHaveProperty('marketing');
  });

  it('admin routes work with FEATURES empty, and unmatched admin paths still fall through to the flagged router', async () => {
    const a = await adminSession();
    expect((await call('GET', '/api/admin/settings', undefined, a.cookie)).status).toBe(200);
    expect((await call('GET', '/api/admin/orders', undefined, a.cookie)).status).toBe(404); // flagged router: orders off
    env.FEATURES = { orders: true, billing: false, n8n: false };
    expect((await call('GET', '/api/admin/orders', undefined, a.cookie)).status).toBe(200);
  });

  it('GET /api/admin/settings returns the full settings and deploy null', async () => {
    const a = await adminSession();
    const b = (await (await call('GET', '/api/admin/settings', undefined, a.cookie)).json()) as Body;
    expect(b.deploy).toBeNull();
    expect(b.savedBy).toBeNull();
    expect(b.settings.version).toBe(0);
    expect(b.settings.marketing.senderEmail).toBe('hello@datonum.com');
  });

  it('a bad price: 400 invalid_settings with the field; nothing saved', async () => {
    const a = await adminSession();
    const i = base();
    i.prices.S.USD = 0;
    const res = await call('PUT', '/api/admin/settings', await withBase(i), a.cookie);
    expect(res.status).toBe(400);
    const b = (await res.json()) as Body;
    expect(b.error).toBe('invalid_settings');
    expect(b.fields['prices.S.USD']).toBeTruthy();
    expect((await (await call('GET', '/api/settings')).json() as Body).version).toBe(0);
  });

  it('a valid save is live at once; terms version follows only terms changes (PF4-2)', async () => {
    const a = await adminSession();
    const i = base();
    i.prices.S.USD = 249;
    const r1 = await call('PUT', '/api/admin/settings', await withBase(i), a.cookie);
    expect(r1.status).toBe(200);
    const s1 = ((await r1.json()) as Body).settings;
    expect(s1.version).toBe(1);
    expect(((await (await call('GET', '/api/admin/settings', undefined, a.cookie)).json()) as Body).savedBy).toBe('hello@datonum.com');
    expect(s1.termsVersion).toBe(0); // price only
    expect(s1.termsUpdatedAt).toBeNull();
    expect(((await (await call('GET', '/api/settings')).json()) as Body).prices.S.USD).toBe(249);

    // A guarantee change is a terms change.
    const j = { ...i, guarantee: { ...i.guarantee, days: 60 } };
    const s2 = (((await (await call('PUT', '/api/admin/settings', await withBase(j), a.cookie)).json()) as Body).settings);
    expect(s2.version).toBe(2);
    expect(s2.termsVersion).toBe(2);
    expect(s2.termsUpdatedAt).toBe(s2.savedAt);

    // A price-only save after it keeps the terms version.
    const k = { ...j, prices: { ...j.prices, M: { ...j.prices.M, USD: 700 } } };
    const s3 = (((await (await call('PUT', '/api/admin/settings', await withBase(k), a.cookie)).json()) as Body).settings);
    expect(s3.version).toBe(3);
    expect(s3.termsVersion).toBe(2);
    expect(s3.termsUpdatedAt).toBe(s2.savedAt);
    const rows = (await env.DB.prepare('select version, terms_changed, saved_by from settings_versions order by version').all<Body>()).results;
    expect(rows.map((r) => r.terms_changed)).toEqual([false, true, false]);
    expect(rows[0]!.saved_by).toBe('hello@datonum.com');

    // Survives a cold start (cache dropped, read back from the table).
    resetSettingsCache();
    const again = ((await (await call('GET', '/api/admin/settings', undefined, a.cookie)).json()) as Body).settings;
    expect(again.version).toBe(3);
    expect(again.termsVersion).toBe(2);
  });

  it('non-admin and signed-out: 404 for GET and PUT', async () => {
    const u = await signIn();
    for (const cookie of [u.cookie, undefined]) {
      expect((await call('GET', '/api/admin/settings', undefined, cookie)).status).toBe(404);
      expect((await call('PUT', '/api/admin/settings', base(), cookie)).status).toBe(404);
    }
    expect(((await (await call('GET', '/api/settings')).json()) as Body).version).toBe(0);
  });

  it('T14: a form loaded from an older version is refused with 409 settings_changed and overwrites nothing; so is a body without baseVersion', async () => {
    const a = await adminSession();
    // Two tabs load version 0; the first saves.
    const first = base();
    first.prices.S.USD = 249;
    const r1 = await call('PUT', '/api/admin/settings', { ...first, baseVersion: 0 }, a.cookie);
    expect(r1.status).toBe(200);
    expect(((await r1.json()) as Body).settings.version).toBe(1);
    // The second still carries version 0.
    const second = base();
    second.marketing.senderName = 'Datonum Desk';
    const seen: unknown[] = [];
    const off = subscribe({ userId: 'x', sessionHash: 'h', isAdmin: true }, (e) => seen.push(e));
    for (const body of [{ ...second, baseVersion: 0 }, { ...second }, { ...second, baseVersion: '1' }, { ...second, baseVersion: 2 }]) {
      const res = await call('PUT', '/api/admin/settings', body, a.cookie);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'settings_changed' });
    }
    off();
    expect(seen).toEqual([]);
    const live = ((await (await call('GET', '/api/admin/settings', undefined, a.cookie)).json()) as Body).settings;
    expect(live).toMatchObject({ version: 1, prices: { S: { USD: 249 } }, marketing: { senderName: 'Datonum' } });
    expect((await env.DB.prepare('select count(*)::int as n from settings_versions').first<Body>())!.n).toBe(1);
    // Reloaded (base version 1), the same edit saves.
    const r2 = await call('PUT', '/api/admin/settings', { ...second, prices: first.prices, baseVersion: 1 }, a.cookie);
    expect(r2.status).toBe(200);
    expect(((await r2.json()) as Body).settings).toMatchObject({ version: 2, marketing: { senderName: 'Datonum Desk' } });
  });

  it('a save publishes an admin settings event', async () => {
    const a = await adminSession();
    const seen: unknown[] = [];
    const off = subscribe({ userId: 'x', sessionHash: 'h', isAdmin: true }, (e) => seen.push(e));
    await call('PUT', '/api/admin/settings', await withBase(base()), a.cookie);
    off();
    expect(seen).toContainEqual({ type: 'admin', change: 'settings' });
  });

  it('a first save from version 0 that changes terms makes terms version 1', async () => {
    const a = await adminSession();
    const i = base();
    i.delivery.S = { min: 4, max: 6 };
    const s1 = ((await (await call('PUT', '/api/admin/settings', await withBase(i), a.cookie)).json()) as Body).settings;
    expect(s1.version).toBe(1);
    expect(s1.termsVersion).toBe(1);
    expect(s1.termsUpdatedAt).toBe(s1.savedAt);
    const row = await env.DB.prepare('select terms_changed as t from settings_versions where version = 1').first<Body>();
    expect(row!.t).toBe(true);
  });

  it('a cold load that resolves after a save does not replace the newer settings', async () => {
    resetSettingsCache();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // The same database, but every read of the loader waits for the gate after its query ran.
    const slow = { ...env, DB: { ...env.DB, prepare: (sql: string) => ({ first: async <T>() => { const v = await env.DB.prepare(sql).first<T>(); await gate; return v; } }) } } as unknown as typeof env;
    const cold = currentSettings(slow);
    await new Promise((r) => setTimeout(r, 20));
    const i = base();
    i.prices.S.USD = 249;
    const saved = await saveSettings(env, i, 'test', 0);
    expect(saved.version).toBe(1);
    release();
    expect((await cold).version).toBe(1);
    expect((await currentSettings(env)).prices.S.USD).toBe(249);
  });

  it('the settings handed out are frozen, the defaults included', async () => {
    const d = await currentSettings(env);
    expect(d.version).toBe(0);
    expect(() => ((d.prices.S as { USD: number }).USD = 1)).toThrow(TypeError);
    expect(DEFAULT_SETTINGS.prices.S.USD).toBe(199);
    const i = base();
    i.prices.S.USD = 249;
    await saveSettings(env, i, 'test', 0);
    const s = await currentSettings(env);
    expect(() => ((s.prices.S as { USD: number }).USD = 1)).toThrow(TypeError);
    expect(() => (s.marketing.subject = 'x')).toThrow(TypeError);
  });
});
