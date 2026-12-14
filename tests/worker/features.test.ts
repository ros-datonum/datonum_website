// Feature flags (R15, P10), outbound configuration (P43), the new environment names and the portal e2e stub server (P35).
import { readFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import type { AppEnv } from '../../worker/env';
import { apiFeatures, requireFeature } from '../../worker/lib/features';
import { outboundConfig } from '../../worker/lib/outbound';
import { buildEnv } from '../../worker/server';
import { parseFeatures } from '../../src/lib/featureList';
import { FEATURES } from '../../src/config/features';
import { env } from './env';

describe('parseFeatures and apiFeatures', () => {
  it("FEATURES='orders,n8n' turns on orders and n8n only", () => {
    expect(parseFeatures('orders,n8n')).toEqual({ orders: true, billing: false, n8n: true });
    expect(apiFeatures({ FEATURES: 'orders,n8n' })).toEqual({ orders: true, billing: false, n8n: true });
  });
  it('empty or missing is all off; unknown names are ignored; spaces and case do not matter', () => {
    expect(parseFeatures('')).toEqual({ orders: false, billing: false, n8n: false });
    expect(apiFeatures({})).toEqual({ orders: false, billing: false, n8n: false });
    expect(parseFeatures(' Billing , payments,,orders ')).toEqual({ orders: true, billing: true, n8n: false });
    expect(parseFeatures('__proto__,constructor,toString')).toEqual({ orders: false, billing: false, n8n: false });
  });
});

describe('requireFeature', () => {
  const app = new Hono<AppEnv>();
  app.get('/x', requireFeature('orders'), (c) => c.json({ ok: true }));
  const get = (features: { orders: boolean; billing: boolean; n8n: boolean }) => app.request('/x', undefined, { ...env, FEATURES: features });
  it('answers 404 not_found when the feature is off', async () => {
    const r = await get({ orders: false, billing: true, n8n: true });
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: 'not_found' });
  });
  it('passes through when it is on', async () => {
    const r = await get({ orders: true, billing: false, n8n: false });
    expect(r.status).toBe(200);
  });
});

describe('outboundConfig (P43)', () => {
  const overrides = { STRIPE_API_URL: 'http://127.0.0.1:9/stripe', HOLDED_API_URL: 'http://127.0.0.1:9/holded/', VIES_API_URL: 'http://127.0.0.1:9/vies', GITHUB_API_URL: 'http://127.0.0.1:9/github' };
  it('uses the real base URLs, and ignores STRIPE_API_URL and the others without TEST_HOOKS=1', () => {
    for (const source of [overrides, { ...overrides, TEST_HOOKS: 'true' }, { ...overrides, TEST_HOOKS: '' }]) {
      const o = outboundConfig(source);
      expect(o).toMatchObject({
        stripe: 'https://api.stripe.com',
        holded: 'https://api.holded.com',
        vies: 'https://ec.europa.eu/taxation_customs/vies/rest-api',
        github: 'https://api.github.com',
      });
      expect(typeof o.fetch).toBe('function');
    }
  });
  it('honours the overrides with TEST_HOOKS=1 (trailing slash dropped)', () => {
    expect(outboundConfig({ ...overrides, TEST_HOOKS: '1' })).toMatchObject({
      stripe: 'http://127.0.0.1:9/stripe', holded: 'http://127.0.0.1:9/holded', vies: 'http://127.0.0.1:9/vies', github: 'http://127.0.0.1:9/github',
    });
  });
});

describe('buildEnv: the new names', () => {
  const base = { DATABASE_URL: 'postgres://x', CODE_PEPPER: 'p', SITE_URL: 'https://datonum.com', MAIL_FROM: 'a@b.c' };
  it('defaults every new name to empty and every flag to off; missing values never stop the server', () => {
    const e = buildEnv(base, env.DB, '/tmp/x');
    expect(e).toMatchObject({
      STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: '', STRIPE_TAX_RATE_ES: '', HOLDED_API_KEY: '', HOLDED_SERIES_ID: '', HOLDED_CREDIT_SERIES_ID: '',
      HOLDED_TREASURY_ID: '', N8N_KEY_SECRET: '', N8N_DENY_IPS: [], DATONUM_VAT_ID: '', GITHUB_DEPLOY_TOKEN: '', GITHUB_REPO: '', FEATURES: { orders: false, billing: false, n8n: false },
    });
    expect(e.OUTBOUND.stripe).toBe('https://api.stripe.com');
  });
  it('reads the values, splits N8N_DENY_IPS and parses FEATURES', () => {
    const e = buildEnv({
      ...base, STRIPE_SECRET_KEY: 'sk', STRIPE_WEBHOOK_SECRET: 'wh', STRIPE_TAX_RATE_ES: 'txr', HOLDED_API_KEY: 'hk', HOLDED_SERIES_ID: 's', HOLDED_CREDIT_SERIES_ID: 'cs',
      HOLDED_TREASURY_ID: 't', N8N_KEY_SECRET: 'k', N8N_DENY_IPS: ' 203.0.113.7, 2001:db8::7 ,', DATONUM_VAT_ID: ' ES12345678Z ', GITHUB_DEPLOY_TOKEN: ' ghp_x ', GITHUB_REPO: 'o/r', FEATURES: 'billing',
    }, env.DB, '/tmp/x');
    expect(e).toMatchObject({
      STRIPE_SECRET_KEY: 'sk', STRIPE_WEBHOOK_SECRET: 'wh', STRIPE_TAX_RATE_ES: 'txr', HOLDED_API_KEY: 'hk', HOLDED_SERIES_ID: 's', HOLDED_CREDIT_SERIES_ID: 'cs',
      HOLDED_TREASURY_ID: 't', N8N_KEY_SECRET: 'k', N8N_DENY_IPS: ['203.0.113.7', '2001:db8::7'], DATONUM_VAT_ID: 'ES12345678Z', GITHUB_DEPLOY_TOKEN: 'ghp_x', GITHUB_REPO: 'o/r', FEATURES: { orders: false, billing: true, n8n: false },
    });
  });
});

describe('.env.api.example', () => {
  const text = readFileSync('.env.api.example', 'utf8');
  const lines = text.split('\n').filter((l) => l && !l.startsWith('#'));
  it('lists every new name with an empty value', () => {
    for (const name of ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_TAX_RATE_ES', 'HOLDED_API_KEY', 'HOLDED_SERIES_ID', 'HOLDED_CREDIT_SERIES_ID', 'HOLDED_TREASURY_ID', 'N8N_KEY_SECRET', 'N8N_DENY_IPS', 'DATONUM_VAT_ID', 'FEATURES', 'GITHUB_DEPLOY_TOKEN'])
      expect(lines, name).toContain(`${name}=`);
  });
  it('has no jobs safety sweep (P32) and no test-only names', () => {
    expect(text).not.toContain('JOBS_SAFETY_SWEEP_MIN');
    for (const name of ['STRIPE_API_URL', 'HOLDED_API_URL', 'VIES_API_URL', 'GITHUB_API_URL', 'TEST_HOOKS']) expect(text).not.toContain(name);
  });
});

describe('src/config/features.ts (P10)', () => {
  it('defaults to all false', () => {
    expect(FEATURES).toEqual({ orders: false, billing: false, n8n: false });
  });
  it('loads when import.meta.env is undefined (as in an esbuild bundle)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'features-'));
    const out = join(dir, 'features.mjs');
    await build({ entryPoints: ['src/config/features.ts'], bundle: true, platform: 'node', format: 'esm', outfile: out, logLevel: 'silent' });
    expect(readFileSync(out, 'utf8')).toContain('import.meta.env');
    const mod = await import(pathToFileURL(out).href);
    expect(mod.FEATURES).toEqual({ orders: false, billing: false, n8n: false });
    // And a bundle that does get the variable turns the flags on.
    const on = join(dir, 'features-on.mjs');
    await build({ entryPoints: ['src/config/features.ts'], bundle: true, platform: 'node', format: 'esm', outfile: on, logLevel: 'silent',
      define: { 'import.meta.env': JSON.stringify({ PUBLIC_FEATURES: 'orders,billing,n8n' }) } });
    expect((await import(pathToFileURL(on).href)).FEATURES).toEqual({ orders: true, billing: true, n8n: true });
  });
});

describe('portal e2e stub server (P35)', () => {
  it('answers VIES check-vat-number: valid, invalid and unavailable', async () => {
    const { startStubs } = await import('../portal/stubs.mjs');
    const stubs = await startStubs({ port: 0 });
    try {
      const post = (body: unknown) => fetch(`${stubs.url}/vies/check-vat-number`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const ok = await post({ countryCode: 'DE', vatNumber: '123456789' });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ countryCode: 'DE', vatNumber: '123456789', valid: true });
      expect(await (await post({ countryCode: 'DE', vatNumber: '123456000' })).json()).toMatchObject({ valid: false });
      expect((await post({ countryCode: 'DE', vatNumber: '123456999' })).status).toBe(503);
      expect((await fetch(`${stubs.url}/nothing`)).status).toBe(404);
    } finally {
      await stubs.close();
    }
  });
});
