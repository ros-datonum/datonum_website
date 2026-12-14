// Shared setup for the payment-after tests (plan 3, Task 7: webhook.test.ts, holded.test.ts): an account with billing
// details, a pending_payment order, its Checkout Session on the Stripe fake, the Holded fake, and Stripe webhook delivery
// with a real signature. Both fakes come from tests/portal/stubs.mjs, the same ones the portal e2e runs against.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { call as raw, env, NO_NETWORK } from './env';
import { call, signIn } from './helpers';
import { currencyFor } from '../../src/lib/currency';
import { WITHDRAWAL_CONSENT } from '../../src/lib/orderView';
import { DEFAULT_SETTINGS, type Settings, type SettingsInput } from '../../src/lib/settings';
import { resetSettingsCache } from '../../worker/lib/settings';
import { createHoldedFake, createStripeFake, signStripePayload } from '../portal/stubs.mjs';

export type Body = Record<string, any>;

export const stripe = createStripeFake({ taxRates: { txr_test_es: 21 } });
export const holded = createHoldedFake();
export const WEBHOOK_SECRET = 'whsec_test_webhook';

/** Every outbound call goes to one of the two fakes; anything else fails the test. Call in beforeEach. */
export function useFakes(): void {
  stripe.reset();
  holded.reset();
  env.FEATURES = { orders: true, billing: true, n8n: true };
  env.STRIPE_SECRET_KEY = 'sk_test_webhook';
  env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
  env.STRIPE_TAX_RATE_ES = 'txr_test_es';
  env.HOLDED_API_KEY = 'holded_test_key';
  env.HOLDED_SERIES_ID = 'series_test';
  env.HOLDED_TREASURY_ID = 'treasury_test';
  env.OUTBOUND = {
    ...NO_NETWORK,
    fetch: async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith('https://api.stripe.com/')) return stripe.fetch(input, init);
      if (url.startsWith('https://api.holded.com/')) return holded.fetch(input, init);
      throw new Error(`unexpected outbound call: ${url}`);
    },
  };
}

const fixture = (name: string) => JSON.parse(readFileSync(join(__dirname, '..', 'fixtures', `${name}.json`), 'utf8'));

export const userIdOf = async (email: string) => (await env.DB.prepare('select id from users where email = ?').bind(email).first<{ id: string }>())!.id;

/** A signed-in account with billing details. `vat` makes an EU business with a VIES-valid number (reverse charge). */
/** `company`: the company name (default Acme Ltd). `private`: a private person's full name (plan 3b): billing kind 'private', and orders carry the consent to start at once. */
export type AccountOpts = { currency?: string; vat?: string; private?: string; company?: string; /** The workflow fixture ordered (withOrder); demo-1-before (M) by default. */ fixture?: string };

export async function account(country = 'US', o: AccountOpts = {}) {
  const s = await signIn();
  const userId = await userIdOf(s.email);
  const currency = (o.currency ?? currencyFor(country)) as 'USD' | 'EUR' | 'GBP';
  if (o.private) {
    await env.DB.prepare(
      `insert into billing (user_id, kind, full_name, billing_email, country, address_line1, city, postcode, currency, updated_at)
       values (?, 'private', ?, 'ap@acme.example', ?, '1 Street', 'Town', '1000', ?, 1)`,
    ).bind(userId, o.private, country, currency).run();
    return { ...s, userId, currency };
  }
  await env.DB.prepare(
    `insert into billing (user_id, company_name, vat_id, vies_valid, billing_email, country, address_line1, city, postcode, currency, updated_at)
     values (?, ?, ?, ?, 'ap@acme.example', ?, '1 Street', 'Town', '1000', ?, 1)`,
  ).bind(userId, o.company ?? 'Acme Ltd', o.vat ?? null, o.vat ? true : null, country, currency).run();
  return { ...s, userId, currency };
}

/** An account with a pending_payment order of `n` workflows (demo-1: size M, or `o.fixture`) named flow-0.json, flow-1.json… */
export async function withOrder(country = 'US', n = 1, o: AccountOpts = {}) {
  const a = await account(country, o);
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const workflow = fixture(o.fixture ?? 'demo-1-before');
    workflow.id = `wf-${Math.random().toString(36).slice(2)}`;
    const res = await call('POST', '/api/workflows', { items: [{ fileName: `flow-${i}.json`, workflow }], source: 'upload' }, a.cookie);
    expect(res.status).toBe(200);
    ids.push(((await res.json()) as { saved: { id: string }[] }).saved[0]!.id);
  }
  // The Terms version a page built from the live settings sends (F-r2).
  const res = await call('POST', '/api/orders', {
    workflowIds: ids, currency: a.currency, acceptTerms: true, termsVersion: await liveTermsVersion(),
    ...(o.private ? { withdrawalConsent: WITHDRAWAL_CONSENT.version } : {}),
  }, a.cookie);
  expect(res.status).toBe(201);
  const { orderId } = (await res.json()) as { orderId: string };
  return { ...a, orderId };
}

/** The live Terms version, as GET /api/settings (and so a site build from it) gives it. */
export async function liveTermsVersion(): Promise<number> {
  return ((await (await call('GET', '/api/settings')).json()) as { termsVersion: number }).termsVersion;
}

/** Starts Stripe Checkout for the order through the API and returns the new session's id. */
export async function startCheckout(cookie: string, orderId: string): Promise<string> {
  const res = await call('POST', `/api/orders/${orderId}/checkout`, {}, cookie);
  expect(res.status).toBe(200);
  return ((await res.json()) as { url: string }).url.split('/').at(-1)!;
}

/** An order whose current Checkout Session the customer has paid (no webhook, no confirm yet). */
export async function paidOrder(country = 'US', n = 1, o: AccountOpts = {}) {
  const order = await withOrder(country, n, o);
  const sid = await startCheckout(order.cookie, order.orderId);
  stripe.pay(sid);
  return { ...order, sid };
}

let seq = 0;
/** A Stripe event as the webhook receives it; `object` is the event's data.object. */
export function stripeEvent(type: string, object: unknown, id = `evt_test_${++seq}`): Body {
  return { id, object: 'event', api_version: '2026-11-18', created: Math.floor(Date.now() / 1000), livemode: false, type, data: { object } };
}

/** checkout.session.completed for a session on the Stripe fake (as Stripe has it now). */
export const completed = (sid: string, id?: string) => stripeEvent('checkout.session.completed', stripe.sessions.get(sid), id);

/**
 * POST /api/stripe/webhook as Stripe sends it: the exact body, signed with the endpoint secret, no Origin header. `body`
 * replaces the bytes sent (the signature still covers the event's compact JSON); `signature: null` sends none.
 */
export function deliver(ev: Body, o: { body?: string; signature?: string | null; secret?: string; headers?: Record<string, string> } = {}) {
  const payload = JSON.stringify(ev);
  const headers: Record<string, string> = { 'content-type': 'application/json', ...o.headers };
  const signature = o.signature === undefined ? signStripePayload(payload, o.secret ?? WEBHOOK_SECRET) : o.signature;
  if (signature !== null) headers['stripe-signature'] = signature;
  return raw('/api/stripe/webhook', { method: 'POST', headers, body: o.body ?? payload });
}

export const orderRow = (id: string) => env.DB.prepare('select * from orders where id = ?').bind(id).first<Body>();
export const count = (sql: string, ...args: unknown[]) => env.DB.prepare(`select count(*) as n from ${sql}`).bind(...args).first<number>('n');

/* ---------- multipart bodies and the admin session (Task 9) ---------- */

export type Part = { name: string; filename?: string; type?: string; data: string | Uint8Array };

/** A multipart/form-data body built by hand, so a test can send odd shapes (two files, no kind). */
export function multipart(parts: Part[]): { body: Uint8Array<ArrayBuffer>; type: string } {
  const enc = new TextEncoder();
  const boundary = `----t9${Math.random().toString(36).slice(2)}`;
  const chunks: Uint8Array[] = [];
  for (const p of parts) {
    const head = `--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"${p.filename !== undefined ? `; filename="${p.filename}"` : ''}\r\n${p.filename !== undefined ? `Content-Type: ${p.type ?? 'application/octet-stream'}\r\n` : ''}\r\n`;
    chunks.push(enc.encode(head), typeof p.data === 'string' ? enc.encode(p.data) : p.data, enc.encode('\r\n'));
  }
  chunks.push(enc.encode(`--${boundary}--\r\n`));
  const body = new Uint8Array(chunks.reduce((a, c) => a + c.byteLength, 0));
  let at = 0;
  for (const c of chunks) (body.set(c, at), (at += c.byteLength));
  return { body, type: `multipart/form-data; boundary=${boundary}` };
}

/** POSTs a multipart body as a signed-in session. */
export function postMultipart(path: string, cookie: string | undefined, parts: Part[]) {
  const { body, type } = multipart(parts);
  const headers: Record<string, string> = { Origin: 'https://datonum.com', 'content-type': type };
  if (cookie) headers.cookie = cookie;
  return raw(path, { method: 'POST', headers, body });
}

let adminSession: Promise<{ email: string; cookie: string }> | null = null;
/** A session for the ADMIN_EMAILS address of the test env (one per test file: the database is per file). */
export const admin = () => (adminSession ??= signIn('hello@datonum.com'));

/* ---------- settings (plan 4) ---------- */

/** The defaults as an admin PUT body. */
export function settingsInput(): SettingsInput {
  const { version: _v, savedAt: _s, termsVersion: _t, termsUpdatedAt: _u, ...rest } = structuredClone(DEFAULT_SETTINGS);
  return rest;
}

/** Saves the defaults with `over` applied through PUT /api/admin/settings, as Ros's Save does; returns the saved settings. */
export async function putSettings(over: (s: SettingsInput) => void): Promise<Settings> {
  const a = await admin();
  const input = settingsInput();
  over(input);
  // T14: the version the form was loaded from.
  const res = await call('PUT', '/api/admin/settings', { ...input, baseVersion: await liveVersion() }, a.cookie);
  expect(res.status).toBe(200);
  return ((await res.json()) as { settings: Settings }).settings;
}

/** The live settings version (GET /api/settings), the `baseVersion` of an admin Save made from a freshly loaded form (T14). */
export async function liveVersion(): Promise<number> {
  return ((await (await call('GET', '/api/settings')).json()) as { version: number }).version;
}

/** Back to the built-in defaults: no saved version, the API's cache dropped. */
export async function resetSettings(): Promise<void> {
  await env.DB.exec('truncate settings_versions restart identity');
  resetSettingsCache();
}
