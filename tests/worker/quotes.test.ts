// Plan 3, Task 13: custom quotes. The admin creates a quote for an email (email 9, a `quotes` event); the owner accepts it
// (`POST /api/quotes/:id/accept`): one order, priced exactly at the quote, taxed per line by the billing treatment, then the
// normal checkout. Expired (410), already accepted (409) and not yours (404) are refused; two accepts at once make one order.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { call as raw, env, NO_NETWORK } from './env';
import { call, ORIGIN, signIn } from './helpers';
import { account, admin, count, postMultipart, stripe, useFakes, type Body } from './orderSetup';
import { openBus, subscribe, type LiveEvent } from '../../worker/lib/bus';
import { runDueJobs } from '../../worker/lib/jobs';
import { testMailer } from '../../worker/lib/mailer';
import { addWorkdays, madridDate } from '../../worker/lib/workdays';
import { quoteCardView, type QuoteItem } from '../../src/lib/orderView';
import { DEFAULT_SETTINGS as DS } from '../../src/lib/settings';

const DAY = 86_400_000;
const today = () => madridDate(Date.now());
const inDays = (n: number) => madridDate(Date.now() + n * DAY);

let viesCalls = 0;
let viesDown = false;
beforeEach(() => {
  viesDown = false;
  useFakes();
  openBus();
  testMailer.reset();
  viesCalls = 0;
  const fakes = env.OUTBOUND.fetch;
  env.OUTBOUND = {
    ...NO_NETWORK,
    fetch: async (input, init) => {
      if (String(input).endsWith('/check-vat-number')) {
        viesCalls += 1;
        if (viesDown) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        return new Response(JSON.stringify({ valid: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return fakes(input, init);
    },
  };
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const asAdmin = async (method: string, path: string, body?: unknown) => call(method, path, body, (await admin()).cookie);
const sql = <T = Body>(q: string, ...args: unknown[]) => env.DB.prepare(q).bind(...args).all<T>().then((r) => r.results);
const one = <T = Body>(q: string, ...args: unknown[]) => env.DB.prepare(q).bind(...args).first<T>();

const QUOTE = { workflows: 14, aiNodes: 61, amountMinor: 450000, currency: 'USD', deliveryDays: 15, title: 'Support stack, 14 workflows' };
/** POST /api/admin/quotes for `email`; validUntil defaults to 14 days out. */
const makeQuote = (email: string, o: Body = {}) => asAdmin('POST', '/api/admin/quotes', { email, ...QUOTE, validUntil: inDays(14), ...o });
async function quoteFor(email: string, o: Body = {}): Promise<string> {
  const res = await makeQuote(email, o);
  expect(res.status).toBe(201);
  return ((await res.json()) as { quoteId: string }).quoteId;
}
const accept = (cookie: string | undefined, id: string, body: Body = { acceptTerms: true }) => call('POST', `/api/quotes/${id}/accept`, body, cookie);

/** Streams events of one user (and the admin's) while `fn` runs. */
async function listen(userId: string, fn: () => Promise<void>) {
  const own: LiveEvent[] = [];
  const adm: LiveEvent[] = [];
  const off = [
    subscribe({ userId, sessionHash: 'u', isAdmin: false }, (e) => own.push(e)),
    subscribe({ userId: 'admin-user', sessionHash: 'a', isAdmin: true }, (e) => adm.push(e)),
  ];
  try {
    await fn();
  } finally {
    off.forEach((f) => f());
  }
  return { own, admin: adm };
}

describe('POST /api/admin/quotes', () => {
  it('is 404 for anyone but an admin', async () => {
    expect((await call('POST', '/api/admin/quotes', { email: 'x@acme.io', ...QUOTE, validUntil: inDays(3) })).status).toBe(404);
    const a = await account();
    expect((await call('POST', '/api/admin/quotes', { email: 'x@acme.io', ...QUOTE, validUntil: inDays(3) }, a.cookie)).status).toBe(404);
    expect(await count('quotes')).toBe(0);
  });

  it('creates the quote and the account (no session), queues email 9 once, and tells the user: ids only', async () => {
    const email = 'new-client@acme.io';
    expect(await one('select id from users where email = ?', email)).toBeNull();
    let id = '';
    const res = await makeQuote(email);
    expect(res.status).toBe(201);
    id = ((await res.json()) as { quoteId: string }).quoteId;
    const u = await one<{ id: string }>('select id from users where email = ?', email);
    expect(u).not.toBeNull();
    expect(await count('sessions where user_id = ?', u!.id)).toBe(0);
    expect(await one('select * from quotes where id = ?', id)).toMatchObject({
      user_id: u!.id, title: QUOTE.title, workflows: 14, ai_nodes: 61, amount_minor: 450000, currency: 'USD', delivery_days: 15,
      valid_until: inDays(14), accepted_order_id: null,
    });
    const jobs = await sql("select payload, dedupe_key as k from jobs where kind = 'email' and dedupe_key = ?", `email:quote:${id}`);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.payload).toMatchObject({ template: 'custom-quote', quoteId: id });
  });

  it('publishes { type: quotes, change: created } to the user only, after commit', async () => {
    const a = await account();
    const got = await listen(a.userId, async () => {
      await quoteFor(a.email);
    });
    expect(got.own).toEqual([{ type: 'quotes', change: 'created' }]);
    expect(got.admin).toEqual([]);
  });

  it('refuses what the ruling lists with 400 and writes nothing', async () => {
    const quotesBefore = await count('quotes');
    const mailsBefore = await count("jobs where kind = 'email' and payload->>'template' = 'custom-quote'");
    const bad: [string, Body][] = [
      ['email', { email: 'nope' }], ['email missing', { email: undefined }], ['email type', { email: 5 }],
      ['title empty', { title: ' ' }], ['title 121', { title: 'x'.repeat(121) }], ['title type', { title: 3 }],
      ['workflows 0', { workflows: 0 }], ['workflows 1.5', { workflows: 1.5 }], ['workflows string', { workflows: '14' }],
      ['aiNodes 0', { aiNodes: 0 }], ['aiNodes -1', { aiNodes: -1 }], ['aiNodes 2.2', { aiNodes: 2.2 }],
      ['amount 0', { amountMinor: 0 }], ['amount negative', { amountMinor: -5 }], ['amount fraction', { amountMinor: 100.5 }], ['amount string', { amountMinor: '450000' }],
      ['currency', { currency: 'JPY' }], ['currency lower', { currency: 'usd' }],
      ['days 0', { deliveryDays: 0 }], ['days 91', { deliveryDays: 91 }], ['days fraction', { deliveryDays: 5.5 }],
      ['date past', { validUntil: inDays(-1) }], ['date not real', { validUntil: '2027-02-30' }], ['date format', { validUntil: '20270101' }], ['date type', { validUntil: 20270101 }],
    ];
    for (const [label, patch] of bad) {
      const res = await makeQuote('ok-client@acme.io', patch);
      expect(res.status, label).toBe(400);
    }
    expect(await count('quotes')).toBe(quotesBefore);
    expect(await count("jobs where kind = 'email' and payload->>'template' = 'custom-quote'")).toBe(mailsBefore);
    // The edges that are fine: today (Madrid), 90 days, 120 characters, one workflow.
    expect((await makeQuote('ok-client@acme.io', { validUntil: today(), deliveryDays: 90, title: 'x'.repeat(120), workflows: 1, aiNodes: 1 })).status).toBe(201);
  });
});

describe('email 9', () => {
  it('fills [$ amount] (formatMinor), [n] and [date] from the quote; the button goes to the quote on the Orders page', async () => {
    const a = await account();
    const id = await quoteFor(a.email, { amountMinor: 450050, currency: 'EUR', deliveryDays: 15, validUntil: '2099-01-20' });
    await runDueJobs(env);
    const m = testMailer.sent.filter((x) => x.to === a.email);
    expect(m).toHaveLength(1);
    expect(m[0]!.subject).toBe('Your quote for a custom size');
    for (const part of [m[0]!.text, m[0]!.html]) {
      expect(part).toContain('Thanks for sending the files. We scanned all 14 workflows. Here is the quote:');
      expect(part).toContain('14 workflows, 61 AI nodes');
      expect(part).toContain('€4,500.50 ex. VAT');
      expect(part).not.toContain('For you');
      expect(part).toContain('15 working days');
      expect(part).toContain('20 Jan 2099');
      // QA39: a custom line carries no guarantee; the rest of the board's sentence stays (final fix 9).
      expect(part).toContain('It includes the same as a standard size: tested on your past inputs, cost checked on your invoice.');
      expect(part).not.toMatch(/guarantee/i);
      expect(part).toContain('Accept and pay');
      expect(part).not.toMatch(/\[\$ amount\]|\[n\]|\[date\]/);
    }
    expect(m[0]!.text).toContain(`https://datonum.com/account/orders#quote-${id}`);
    expect(m[0]!.cc).toEqual(['ap@acme.example']);
  });

  it('QB16: an individual\'s email 9 adds "For you, incl. 21% VAT: {gross}" under the amount ex. VAT', async () => {
    const a = await account('ES', { private: 'Ana López' });
    await quoteFor(a.email, { amountMinor: 450050, currency: 'EUR' });
    await runDueJobs(env);
    const [m] = testMailer.sent.filter((x) => x.to === a.email);
    expect(m!.text).toContain('14 workflows, 61 AI nodes: €4,500.50 ex. VAT\nFor you, incl. 21% VAT: €5,445.61\nDelivery: 15 working days');
    expect(m!.html).toContain('For you, incl. 21% VAT');
    expect(m!.html).toContain('€5,445.61');
  });

  it('is copied to the billing email when there is one and it differs from the account email', async () => {
    const a = await account(); // billing_email ap@acme.example
    await quoteFor(a.email);
    await runDueJobs(env);
    expect(testMailer.sent.filter((x) => x.to === a.email).map((x) => x.cc)).toEqual([['ap@acme.example']]);
    testMailer.reset();
    await env.DB.prepare('update billing set billing_email = ? where user_id = ?').bind(a.email.toUpperCase(), a.userId).run();
    await quoteFor(a.email);
    await runDueJobs(env);
    expect(testMailer.sent.filter((x) => x.to === a.email).map((x) => x.cc ?? [])).toEqual([[]]);
  });

  it('a client with no billing row gets it with no copy', async () => {
    const email = 'nobilling@acme.io';
    await quoteFor(email);
    await runDueJobs(env);
    expect(testMailer.sent.filter((x) => x.to === email).map((x) => x.cc ?? [])).toEqual([[]]);
  });
});

describe('POST /api/quotes/:id/accept', () => {
  it('signed out: 401; another account, a quote with no owner, an unknown id: 404, and the quote stays open', async () => {
    const owner = await account();
    const other = await account();
    const id = await quoteFor(owner.email);
    expect((await accept(undefined, id)).status).toBe(401);
    expect((await accept(other.cookie, id)).status).toBe(404);
    expect((await accept(owner.cookie, 'nope')).status).toBe(404);
    await env.DB.prepare("insert into quotes (id, user_id, title, amount_minor, currency, valid_until, created_at) values ('orphan', null, 't', 1000, 'USD', ?, 1)").bind(inDays(5)).run();
    expect((await accept(owner.cookie, 'orphan')).status).toBe(404);
    expect(await count('orders where quote_id is not null')).toBe(0);
    expect((await one('select accepted_order_id as a from quotes where id = ?', id))!.a).toBeNull();
  });

  it('expired: 410 from the day after valid_until (Madrid); valid through the whole of valid_until', async () => {
    const a = await account();
    const id = await quoteFor(a.email);
    await env.DB.prepare('update quotes set valid_until = ? where id = ?').bind(inDays(-1), id).run();
    const res = await accept(a.cookie, id);
    expect(res.status).toBe(410);
    expect(await count('orders where user_id = ?', a.userId)).toBe(0);
    // Last day: 21:30 UTC is 22:30 or 23:30 in Madrid (still that day, winter or summer); 23:30 UTC is already the next day there.
    const day = today();
    await env.DB.prepare('update quotes set valid_until = ? where id = ?').bind(day, id).run();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(`${day}T23:30:00Z`) });
    expect((await accept(a.cookie, id)).status).toBe(410);
    vi.setSystemTime(Date.parse(`${day}T21:30:00Z`));
    expect((await accept(a.cookie, id)).status).toBe(201);
  });

  it('quote accept needs terms: no acceptTerms is 400 terms_required, no order, the quote stays open', async () => {
    const a = await account();
    const id = await quoteFor(a.email);
    for (const body of [{}, { acceptTerms: false }, { acceptTerms: 'true' }]) {
      const res = await accept(a.cookie, id, body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'terms_required' });
    }
    // No body at all, or one that is not JSON.
    const bare = await call('POST', `/api/quotes/${id}/accept`, undefined, a.cookie);
    const notJson = await raw(`/api/quotes/${id}/accept`, { method: 'POST', headers: { Origin: ORIGIN, 'content-type': 'application/json', cookie: a.cookie! }, body: 'nope' });
    for (const res of [bare, notJson]) {
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'terms_required' });
    }
    expect(await count('orders where quote_id = ?', id)).toBe(0);
    expect((await one('select accepted_order_id as a from quotes where id = ?', id))!.a).toBeNull();
    const res = await accept(a.cookie, id);
    expect(res.status).toBe(201);
    expect((await one('select accepted_terms_at as t from orders where quote_id = ?', id))!.t).toEqual(expect.any(Number));
  });

  it('quote accept needs consent: a private person with acceptTerms only is 400 withdrawal_consent_required; with it, 201 and the consent recorded', async () => {
    const a = await account('ES', { private: 'Ana López' });
    const id = await quoteFor(a.email, { currency: 'EUR' });
    for (const body of [{ acceptTerms: true }, { acceptTerms: true, withdrawalConsent: '2026-01-01' }]) {
      const res = await accept(a.cookie, id, body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'withdrawal_consent_required' });
    }
    expect(await count('orders where quote_id = ?', id)).toBe(0);
    const before = Date.now();
    expect((await accept(a.cookie, id, { acceptTerms: true, withdrawalConsent: '2026-12-13' })).status).toBe(201);
    const o = (await one('select * from orders where quote_id = ?', id))!;
    expect(o.withdrawal_consent_at).toBeGreaterThanOrEqual(before);
    expect(o.withdrawal_consent_version).toBe('2026-12-13');
    expect(o.billing_snapshot).toMatchObject({ kind: 'private', fullName: 'Ana López', vatId: null, tax: { kind: 'spanish-vat', ratePct: 21 } });
    expect(o).toMatchObject({ tax_kind: 'spanish-vat', net_minor: 450000, tax_minor: 94500, total_minor: 544500 });
  });

  it('a business accepting with a consent field: ignored, nothing recorded', async () => {
    const a = await account();
    const id = await quoteFor(a.email);
    expect((await accept(a.cookie, id, { acceptTerms: true, withdrawalConsent: '2026-12-13' })).status).toBe(201);
    expect(await one('select withdrawal_consent_at as at, withdrawal_consent_version as v from orders where quote_id = ?', id)).toEqual({ at: null, v: null });
  });

  it('no billing row: 409 billing_required, the quote stays open', async () => {
    const s = await signIn();
    const id = await quoteFor(s.email);
    const res = await accept(s.cookie, id);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'billing_required' });
    expect(await count('orders where quote_id = ?', id)).toBe(0);
  });

  it('creates one pending order priced exactly at the quote, in the quote currency, with one custom line and no guarantee', async () => {
    const a = await account('US', { currency: 'USD' });
    const id = await quoteFor(a.email, { amountMinor: 450050, currency: 'EUR' });
    const got = await listen(a.userId, async () => {
      const res = await call('POST', `/api/quotes/${id}/accept`, { acceptTerms: true, amountMinor: 1, price: 1, currency: 'USD' }, a.cookie); // a price from the browser is ignored
      expect(res.status).toBe(201);
      const { orderId } = (await res.json()) as { orderId: string };
      expect(orderId).toEqual(expect.any(String));
    });
    const o = (await one('select * from orders where quote_id = ?', id))!;
    expect(o).toMatchObject({
      user_id: a.userId, status: 'pending_payment', currency: 'EUR', subtotal_minor: 450050, net_minor: 450050, tax_kind: 'not-subject',
      tax_rate_pct: 0, tax_minor: 0, total_minor: 450050, quote_id: id,
    });
    expect(o.billing_snapshot).toMatchObject({ companyName: 'Acme Ltd', country: 'US', billingEmail: 'ap@acme.example', tax: { kind: 'not-subject', ratePct: 0 } });
    const lines = await sql('select * from order_lines where order_id = ?', o.id);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      kind: 'custom', size: 'custom', name: QUOTE.title, workflow_id: null, unit_minor: 450050, amount_minor: 450050, tax_minor: 0,
      guarantee_offered: false, guarantee_min_minor: null, spend_basis: null, spend_monthly_minor: null,
    });
    expect((await one('select accepted_order_id as a from quotes where id = ?', id))!.a).toBe(o.id);
    expect(await sql('select actor, from_status as f, to_status as t from order_events where order_id = ?', o.id)).toEqual([{ actor: 'client', f: null, t: 'pending_payment' }]);
    const timer = await one("select payload, run_at as at from jobs where kind = 'order-timer' and dedupe_key = ?", `unpaid:${o.id}`);
    expect(timer!.payload).toMatchObject({ action: 'remove-unpaid', orderId: o.id });
    expect(Number(timer!.at)).toBeGreaterThan(Date.now() + 29 * DAY);
    // The event: ids, net, currency (the catalogue's props), inside the transaction.
    const ev = await sql('select kind, order_id as "orderId", props from funnel_events where kind = ? and order_id = ?', 'custom_quote_accepted', o.id);
    expect(ev).toEqual([{ kind: 'custom_quote_accepted', orderId: o.id, props: { quoteId: id, orderId: o.id, netMinor: 450050, currency: 'EUR' } }]);
    // Stream: the owner gets the order and the quote; the admin gets `quote_accepted`; ids and statuses only.
    expect(got.own).toEqual(expect.arrayContaining([
      { type: 'order', orderId: o.id, status: 'pending_payment', change: 'status' },
      { type: 'quotes', change: 'accepted' },
    ]));
    expect(got.admin).toEqual([{ type: 'admin', change: 'quote_accepted', orderId: o.id }]);
    expect(JSON.stringify([...got.own, ...got.admin])).not.toMatch(/4500|Support|acme/i);
  });

  it('tax is per line from the billing treatment: Spain 21%, EU reverse charge and outside the EU none', async () => {
    const es = await account('ES');
    const idEs = await quoteFor(es.email, { amountMinor: 333333 });
    expect((await accept(es.cookie, idEs)).status).toBe(201);
    expect(await one('select net_minor as n, tax_kind as k, tax_rate_pct as r, tax_minor as t, total_minor as total from orders where quote_id = ?', idEs))
      .toEqual({ n: 333333, k: 'spanish-vat', r: 21, t: 70000, total: 403333 });
    expect((await one('select tax_minor as t from order_lines where order_id = (select id from orders where quote_id = ?)', idEs))!.t).toBe(70000);

    const de = await account('DE', { vat: 'DE123456789' }); // VIES-valid
    const idDe = await quoteFor(de.email);
    expect((await accept(de.cookie, idDe)).status).toBe(201);
    expect(await one('select tax_kind as k, tax_minor as t, total_minor as total from orders where quote_id = ?', idDe)).toEqual({ k: 'reverse-charge', t: 0, total: 450000 });
    expect(viesCalls).toBe(0); // already answered: not asked again
  });

  it('an EU account whose VAT number VIES has not answered for is checked once before the order, like createOrder', async () => {
    const a = await account('DE');
    await env.DB.prepare("update billing set vat_id = 'DE123456789', vies_valid = null where user_id = ?").bind(a.userId).run();
    const id = await quoteFor(a.email);
    expect((await accept(a.cookie, id)).status).toBe(201);
    expect(viesCalls).toBe(1);
    expect(await one('select vies_valid as v from billing where user_id = ?', a.userId)).toEqual({ v: true });
    expect(await one('select tax_kind as k, billing_snapshot->>\'viesValid\' as v from orders where quote_id = ?', id)).toEqual({ k: 'reverse-charge', v: 'true' });
    // Spain and non-EU never call it.
    const es = await account('ES');
    await env.DB.prepare("update billing set vat_id = 'ESB12345678' where user_id = ?").bind(es.userId).run();
    expect((await accept(es.cookie, await quoteFor(es.email))).status).toBe(201);
    expect(viesCalls).toBe(1);
  });

  it('QA44: VIES unreachable on accept for an EU business with a VAT number: 503 vies_unavailable, no order, the quote still open', async () => {
    const a = await account('DE');
    await env.DB.prepare("update billing set vat_id = 'DE123456789', vies_valid = null where user_id = ?").bind(a.userId).run();
    const id = await quoteFor(a.email);
    viesDown = true;
    const jobs = await count('jobs');
    const res = await accept(a.cookie, id);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'vies_unavailable' });
    expect(await count('orders where quote_id = ?', id)).toBe(0);
    expect(await count('jobs')).toBe(jobs);
    expect(await one('select accepted_order_id as o from quotes where id = ?', id)).toEqual({ o: null });
    expect(stripe.requests).toHaveLength(0);
    viesDown = false;
    expect((await accept(a.cookie, id)).status).toBe(201);
    expect(await one('select tax_kind as k from orders where quote_id = ?', id)).toEqual({ k: 'reverse-charge' });
  });

  it('already accepted: 409 quote_accepted, and still one order', async () => {
    const a = await account();
    const id = await quoteFor(a.email);
    expect((await accept(a.cookie, id)).status).toBe(201);
    const again = await accept(a.cookie, id);
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: 'quote_accepted' });
    expect(await count('orders where quote_id = ?', id)).toBe(1);
  });

  it('two accepts at once: one order and one 409', async () => {
    const a = await account();
    const id = await quoteFor(a.email);
    const res = await Promise.all([accept(a.cookie, id), accept(a.cookie, id)]);
    expect(res.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await count('orders where quote_id = ?', id)).toBe(1);
    expect(await count("funnel_events where kind = 'custom_quote_accepted' and props->>'quoteId' = ?", id)).toBe(1);
    expect(await count("jobs where kind = 'order-timer' and dedupe_key like 'unpaid:%' and payload->>'orderId' in (select id from orders where quote_id = ?)", id)).toBe(1);
  });

  it('an account that objected to analytics gets no event; the order is made all the same', async () => {
    const a = await account();
    await env.DB.prepare('update users set analytics_objected = true where id = ?').bind(a.userId).run();
    const id = await quoteFor(a.email);
    expect((await accept(a.cookie, id)).status).toBe(201);
    expect(await count("funnel_events where kind = 'custom_quote_accepted' and props->>'quoteId' = ?", id)).toBe(0);
  });

  it('then the normal checkout: the Stripe session charges the quote plus tax, and the payment runs the usual order flow', async () => {
    const a = await account('ES');
    const id = await quoteFor(a.email, { amountMinor: 100000 });
    const { orderId } = (await (await accept(a.cookie, id)).json()) as { orderId: string };
    const res = await call('POST', `/api/orders/${orderId}/checkout`, {}, a.cookie);
    expect(res.status).toBe(200);
    const sid = ((await res.json()) as { url: string }).url.split('/').at(-1)!;
    const session = stripe.sessions.get(sid)!;
    expect(session.amount_total).toBe(121000);
    expect(session.currency).toBe('usd');
  });

  it('the custom order is due in the quote\'s delivery days after the first input', async () => {
    const a = await account('US');
    const id = await quoteFor(a.email, { deliveryDays: 15 });
    const { orderId } = (await (await accept(a.cookie, id)).json()) as { orderId: string };
    const sid = ((await (await call('POST', `/api/orders/${orderId}/checkout`, {}, a.cookie)).json()) as { url: string }).url.split('/').at(-1)!;
    stripe.pay(sid);
    const { markPaid } = await import('../../worker/lib/orders');
    expect(await markPaid(env, { orderId, sessionId: sid, paymentIntent: 'pi_q', via: 'webhook' })).toBe('paid');
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 11, 10, 0) }); // Friday 11 Dec
    const file = JSON.stringify(Array.from({ length: 12 }, (_, i) => ({ message: `hello ${i}` })));
    const up = await postMultipart(`/api/orders/${orderId}/inputs`, a.cookie, [
      { name: 'file', filename: 'inputs.json', type: 'application/json', data: file }, { name: 'confirmNoPersonalData', data: 'true' },
    ]);
    expect(up.status).toBe(200);
    vi.useRealTimers();
    expect((await one('select due_date as d from orders where id = ?', orderId))!.d).toBe(addWorkdays('2026-12-11', 15));
  });
});

describe('the quotes on the Orders page', () => {
  it('GET /api/orders lists the account\'s open quotes (own only), newest first; an accepted one is an order, not a quote', async () => {
    const a = await account();
    const b = await account();
    const first = await quoteFor(a.email, { title: 'First' });
    await new Promise((r) => setTimeout(r, 5));
    const second = await quoteFor(a.email, { title: 'Second', validUntil: inDays(30) });
    await quoteFor(b.email, { title: 'Theirs' });
    const res = await call('GET', '/api/orders', undefined, a.cookie);
    const body = (await res.json()) as { orders: unknown[]; quotes: Body[] };
    expect(body.orders).toEqual([]);
    expect(body.quotes.map((q) => q.id)).toEqual([second, first]);
    expect(body.quotes[0]).toEqual({
      id: second, title: 'Second', workflows: 14, aiNodes: 61, amountMinor: 450000, currency: 'USD', deliveryDays: 15, validUntil: inDays(30), expired: false,
      grossMinor: 450000, vatPct: 0,
    });
    expect((await accept(a.cookie, first)).status).toBe(201);
    const after = (await (await call('GET', '/api/orders', undefined, a.cookie)).json()) as { orders: Body[]; quotes: Body[] };
    expect(after.quotes.map((q) => q.id)).toEqual([second]);
    expect(after.orders).toHaveLength(1);
    // Past valid_until: still listed, flagged expired (no action on the page).
    await env.DB.prepare('update quotes set valid_until = ? where id = ?').bind(inDays(-2), second).run();
    const late = (await (await call('GET', '/api/orders', undefined, a.cookie)).json()) as { quotes: Body[] };
    expect(late.quotes[0]).toMatchObject({ id: second, expired: true });
  });

  it('QB16: each quote carries what the billing row now pays (taxTreatment + taxForLines): 21% for an individual, null without a billing row', async () => {
    const p = await account('ES', { private: 'Ana López' });
    await quoteFor(p.email, { amountMinor: 450050, currency: 'EUR' });
    const mine = (await (await call('GET', '/api/orders', undefined, p.cookie)).json()) as { quotes: Body[] };
    // 450050 × 21% = 94510.5, rounded per line to 94511.
    expect(mine.quotes[0]).toMatchObject({ amountMinor: 450050, grossMinor: 544561, vatPct: 21 });
    const es = await account('ES', { company: 'Acme SL' });
    await quoteFor(es.email, { amountMinor: 100000, currency: 'EUR' });
    expect(((await (await call('GET', '/api/orders', undefined, es.cookie)).json()) as { quotes: Body[] }).quotes[0]).toMatchObject({ grossMinor: 121000, vatPct: 21 });
    const bare = await signIn();
    await quoteFor(bare.email);
    expect(((await (await call('GET', '/api/orders', undefined, bare.cookie)).json()) as { quotes: Body[] }).quotes[0]).toMatchObject({ grossMinor: null, vatPct: null });
  });

  const item = (o: Partial<QuoteItem> = {}): QuoteItem => ({
    id: 'q1', title: 'Support stack', workflows: 14, aiNodes: 61, amountMinor: 450000, currency: 'USD', deliveryDays: 15, validUntil: '2027-01-20', expired: false,
    grossMinor: 544500, vatPct: 21, ...o,
  });
  it('QB16: an individual sees "{gross} incl. {rate}% VAT" under the price; a business, a 0% treatment and no billing row see nothing', () => {
    expect(quoteCardView(item(), 'private').privateGross).toBe('$5,445 incl. 21% VAT');
    expect(quoteCardView(item({ grossMinor: 450000, vatPct: 0 }), 'private').privateGross).toBeNull();
    expect(quoteCardView(item(), 'business').privateGross).toBeNull();
    expect(quoteCardView(item({ grossMinor: null, vatPct: null }), null).privateGross).toBeNull();
  });
  it('the row reads "Quote · valid until {date}" with one action, "Accept and pay"; an expired one says so and has none', () => {
    const open = quoteCardView(item());
    expect(open).toMatchObject({ anchor: 'quote-q1', head: 'Quote · valid until 20 Jan 2027', title: 'Support stack', price: '$4,500', action: { label: 'Accept and pay' }, expired: false });
    expect(open.scope).toBe('14 workflows, 61 AI nodes');
    expect(open.delivery).toBe('15 working days');
    const gone = quoteCardView(item({ expired: true }));
    expect(gone.head).toBe('Quote · expired 20 Jan 2027');
    expect(gone.action).toBeNull();
    expect(quoteCardView(item({ workflows: 1, aiNodes: 1, deliveryDays: 1, amountMinor: 450050, currency: 'GBP' }))).toMatchObject({ scope: '1 workflow, 1 AI node', delivery: '1 working day', price: '£4,500.50' });
  });
});

describe('custom orders elsewhere', () => {
  it('an order that came from a quote shows its line without "Size custom"', async () => {
    const a = await account();
    const id = await quoteFor(a.email, { title: 'Support stack, 14 workflows' });
    const { orderId } = (await (await accept(a.cookie, id)).json()) as { orderId: string };
    const d = (await (await call('GET', `/api/orders/${orderId}`, undefined, a.cookie)).json()) as Body;
    expect(d.lines).toMatchObject([{ kind: 'custom', size: 'custom', name: 'Support stack, 14 workflows', amountMinor: 450000, guarantee: { offered: false } }]);
    const { orderCardView } = await import('../../src/lib/orderView');
    const card = orderCardView(d as never, { settings: DS, n8n: true });
    expect(card.title).toBe('Support stack, 14 workflows · $4,500');
    expect(card.title).not.toMatch(/Size custom/);
  });

  it('the raw route stays behind the admin gate for a session with a lookalike address', async () => {
    const s = await signIn('hello@datonum.com.evil.io');
    expect((await raw('/api/admin/quotes', { method: 'POST', headers: { Origin: 'https://datonum.com', 'content-type': 'application/json', cookie: s.cookie }, body: '{}' })).status).toBe(404);
  });
});
