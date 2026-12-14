import { DEFAULT_SETTINGS } from '../../src/lib/settings';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { ApiError, acceptQuote, createOrder, deleteAccount, getBilling, listOrders, saveBilling, saveWorkflows, sendAnonymousScan, withdrawOrder } from '../../src/lib/api';
import { extractFeatures } from '../../src/lib/scanner/features';
import { PRICES_V } from '../../src/lib/scanner/prices';
import { SCANNER_V, scanWorkflow } from '../../src/lib/scanner/scan';

const item = (i: number, pad = 0) => ({ fileName: `w${i}.json`, workflow: { nodes: [], pad: 'x'.repeat(pad) } });
const MB = 1024 * 1024;

type Sent = { items: { fileName: string }[]; source: string; currency: string; origin: string };

/** A fetch that records each request body and answers like the API would. */
function stubFetch(fail?: { at: number; status: number; error: string }) {
  const calls: Sent[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as Sent;
      calls.push(body);
      if (fail && calls.length === fail.at) {
        return new Response(JSON.stringify({ error: fail.error }), { status: fail.status, headers: { 'content-type': 'application/json' } });
      }
      const saved = body.items.map((it) => ({ id: it.fileName, key: it.fileName, name: it.fileName, fileName: it.fileName, hotspots: 1, size: 'S' }));
      return new Response(JSON.stringify({ saved, replaced: [`r${calls.length}`] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }),
  );
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe('saveWorkflows chunks the request', () => {
  it('sends at most 50 items per request and merges the answers in order', async () => {
    const calls = stubFetch();
    const items = Array.from({ length: 120 }, (_, i) => item(i));
    const out = await saveWorkflows(items, 'USD', 'scan');
    expect(calls.map((c) => c.items.length)).toEqual([50, 50, 20]);
    expect(out.saved).toHaveLength(120);
    expect(out.saved[0]!.fileName).toBe('w0.json');
    expect(out.saved[119]!.fileName).toBe('w119.json');
    expect(out.replaced).toEqual(['r1', 'r2', 'r3']);
  });

  it('keeps each request under about 6 MB', async () => {
    const calls = stubFetch();
    const items = Array.from({ length: 5 }, (_, i) => item(i, Math.round(2.5 * MB)));
    await saveWorkflows(items, 'USD', 'scan');
    expect(calls.map((c) => c.items.length)).toEqual([2, 2, 1]);
    for (const c of calls) expect(JSON.stringify(c).length).toBeLessThan(6 * MB);
  });

  it('sends one item alone when it is bigger than the limit', async () => {
    const calls = stubFetch();
    await saveWorkflows([item(0), item(1, 7 * MB), item(2)], 'USD', 'portal');
    expect(calls.map((c) => c.items.length)).toEqual([1, 1, 1]);
  });

  it('sends one request for a small scan and carries source, currency and origin on every request', async () => {
    const calls = stubFetch();
    await saveWorkflows([item(0), item(1)], 'EUR', 'scan');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ source: 'upload', currency: 'EUR', origin: 'scan' });
    const many = stubFetch();
    await saveWorkflows(Array.from({ length: 60 }, (_, i) => item(i)), 'GBP', 'portal');
    expect(many.every((c) => c.origin === 'portal' && c.currency === 'GBP')).toBe(true);
  });

  it('stops at the first failing request and throws its code', async () => {
    const calls = stubFetch({ at: 2, status: 409, error: 'too_many_workflows' });
    const err = await saveWorkflows(Array.from({ length: 120 }, (_, i) => item(i)), 'USD', 'scan').catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('too_many_workflows');
    expect(calls).toHaveLength(2);
  });

  it('knows too_large (413)', async () => {
    stubFetch({ at: 1, status: 413, error: 'too_large' });
    const err = await saveWorkflows([item(0)], 'USD', 'scan').catch((e) => e);
    expect(err.code).toBe('too_large');
  });
});

describe('sendAnonymousScan (BA2)', () => {
  const good = () => {
    const wf = JSON.parse(readFileSync('tests/fixtures/demo-1-before.json', 'utf8'));
    return extractFeatures(wf, scanWorkflow(wf), { pricesV: PRICES_V, scannerV: SCANNER_V, sitePrices: DEFAULT_SETTINGS.prices, source: 'anonymous', page: 'home', currency: 'USD' });
  };
  it('drops an item that fails the schema and sends the rest in one request', async () => {
    const sent: { facts: unknown[] }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_u: string, init: RequestInit) => (sent.push(JSON.parse(init.body as string)), new Response('{}', { status: 200 }))));
    await sendAnonymousScan([good(), { nodes: 'not facts' }, null, good()]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.facts).toHaveLength(2);
  });
  it('sends nothing when no item is valid', async () => {
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    await sendAnonymousScan([{ bad: true }]);
    expect(f).not.toHaveBeenCalled();
  });
});

describe('deleteAccount (R17)', () => {
  function answer(status: number, error?: string) {
    const seen: RequestInit[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      seen.push(init);
      return status === 204 ? new Response(null, { status }) : new Response(JSON.stringify({ error }), { status, headers: { 'content-type': 'application/json' } });
    }));
    return seen;
  }

  it('sends no body by default and { forfeitClaim: true } once the client confirms', async () => {
    const seen = answer(204);
    await deleteAccount();
    await deleteAccount({ forfeitClaim: true });
    expect(seen[0]).toMatchObject({ method: 'DELETE' });
    expect(seen[0]!.body).toBeUndefined();
    expect(seen[1]).toMatchObject({ method: 'DELETE', body: JSON.stringify({ forfeitClaim: true }), headers: { 'content-type': 'application/json' } });
  });

  it('passes the two 409 codes through', async () => {
    for (const code of ['active_order', 'claim_window_open'] as const) {
      answer(409, code);
      const err = await deleteAccount().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(err).toMatchObject({ code, status: 409 });
    }
  });
});

describe('billing (plan 3b: private persons)', () => {
  const PRIVATE = {
    kind: 'private', fullName: 'Ana López', companyName: null, vatId: null, viesValid: null, viesCheckedAt: null, viesRequestId: null,
    billingEmail: 'ana@example.com', country: 'ES', addressLine1: 'Calle 1', addressLine2: null, city: 'Alicante', postcode: '03001', region: null,
    currency: 'EUR', updatedAt: 1, tax: { kind: 'spanish-vat', ratePct: 21, note: null },
  };
  const answer = (status: number, body: unknown) =>
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })));

  it('getBilling returns a private body (no companyName)', async () => {
    answer(200, PRIVATE);
    expect(await getBilling()).toEqual(PRIVATE);
  });
  it('getBilling is null before the first save', async () => {
    answer(200, null);
    expect(await getBilling()).toBeNull();
  });
  it('saveBilling returns a private body and passes name_required through', async () => {
    answer(200, PRIVATE);
    expect(await saveBilling({ kind: 'private', fullName: 'Ana López', billingEmail: 'ana@example.com', country: 'ES', addressLine1: 'Calle 1', city: 'Alicante', postcode: '03001' })).toEqual(PRIVATE);
    answer(400, { error: 'name_required' });
    const err = await saveBilling({ kind: 'private', billingEmail: 'ana@example.com', country: 'ES', addressLine1: 'Calle 1', city: 'Alicante', postcode: '03001' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ code: 'name_required', status: 400 });
  });
});

describe('orders and quotes (plan 3b: the consent to start at once)', () => {
  /** Records each request's path and JSON body and answers `status` with `body`. */
  const record = (status: number, body: unknown) => {
    const sent: { url: string; body: unknown }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      sent.push({ url, body: init.body ? JSON.parse(init.body as string) : null });
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    }));
    return sent;
  };

  it('createOrder sends the terms, the Terms version and, when given, the consent version; never a price', async () => {
    const sent = record(201, { orderId: 'o1' });
    await createOrder({ workflowIds: ['w'], currency: 'EUR', withdrawalConsent: '2026-12-13', termsVersion: 3 });
    await createOrder({ workflowIds: ['w'], currency: 'EUR', termsVersion: 0 });
    expect(sent.map((s) => s.body)).toEqual([
      { workflowIds: ['w'], currency: 'EUR', withdrawalConsent: '2026-12-13', termsVersion: 3, acceptTerms: true },
      { workflowIds: ['w'], currency: 'EUR', termsVersion: 0, acceptTerms: true },
    ]);
  });

  it('acceptQuote sends what the caller passes: acceptTerms, the Terms version and the consent version when given', async () => {
    const sent = record(201, { orderId: 'o1' });
    expect(await acceptQuote('q1', { acceptTerms: true, withdrawalConsent: '2026-12-13', termsVersion: 2 })).toEqual({ orderId: 'o1' });
    await acceptQuote('q1', { acceptTerms: true, termsVersion: 0 });
    expect(sent.map((s) => s.body)).toEqual([{ acceptTerms: true, withdrawalConsent: '2026-12-13', termsVersion: 2 }, { acceptTerms: true, termsVersion: 0 }]);
  });

  it('withdrawal_consent_required comes through as its own code', async () => {
    record(400, { error: 'withdrawal_consent_required' });
    const err = await acceptQuote('q1', { acceptTerms: true, termsVersion: 0 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ code: 'withdrawal_consent_required', status: 400 });
  });

  it('terms_changed (F-r2) comes through as its own code from both order paths', async () => {
    record(409, { error: 'terms_changed' });
    expect(await createOrder({ workflowIds: ['w'], currency: 'USD', termsVersion: 0 }).catch((e: unknown) => e)).toMatchObject({ code: 'terms_changed', status: 409 });
    record(409, { error: 'terms_changed' });
    expect(await acceptQuote('q1', { acceptTerms: true, termsVersion: 0 }).catch((e: unknown) => e)).toMatchObject({ code: 'terms_changed', status: 409 });
  });

  it('listOrders returns the buyer kind (null without billing details)', async () => {
    record(200, { orders: [], quotes: [], buyer: 'private', email: 'ana@me.example' });
    expect(await listOrders()).toEqual({ orders: [], quotes: [], buyer: 'private', email: 'ana@me.example' });
    record(200, { orders: [], quotes: [], buyer: null });
    expect(await listOrders()).toMatchObject({ buyer: null, email: null });
  });

  it('withdrawOrder posts no fields; 409 not_withdrawable comes through as its own code (plan 3b, Task 6)', async () => {
    const sent = record(200, { status: 'cancelled', refundId: null });
    await withdrawOrder('o 1');
    expect(sent).toEqual([{ url: '/api/orders/o%201/withdraw', body: {} }]);
    record(409, { error: 'not_withdrawable' });
    const err = await withdrawOrder('o1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ code: 'not_withdrawable', status: 409 });
  });
});
