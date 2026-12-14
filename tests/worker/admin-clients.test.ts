// Plan 4, Task 13: the Clients list and the client page (worker/routes/adminClients.ts): totals per currency without failed
// refunds, one Holded link per contact (W6), a deleted workflow's order still listed, search (wildcards literal), the note, the
// two Holded PDF routes, and 404 to everyone but an admin.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from './env';
import { call, signIn } from './helpers';
import { admin, paidOrder, useFakes, withOrder, type Body } from './orderSetup';
import { openBus, subscribe, type LiveEvent } from '../../worker/lib/bus';
import { runHoldedInvoice } from '../../worker/lib/invoiceJob';
import { registerJob, runDueJobs } from '../../worker/lib/jobs';
import { holdedFor } from '../../worker/lib/holded';
import { markPaid } from '../../worker/lib/orders';

useFakes();
beforeEach(() => {
  env.FEATURES = { orders: true, billing: true, n8n: false };
  openBus();
});

const get = async (path: string) => call('GET', `/api/admin${path}`, undefined, (await admin()).cookie);
const list = async (qs = '') => {
  const res = await get(`/clients${qs}`);
  expect(res.status).toBe(200);
  return (await res.json()) as { rows: Body[]; next: string | null };
};
const detail = async (id: string) => {
  const res = await get(`/clients/${id}`);
  expect(res.status).toBe(200);
  return (await res.json()) as Body;
};
const sql = (q: string, ...a: unknown[]) => env.DB.prepare(q).bind(...a).run();
/** Marks the pending order paid in the database (no Stripe) in `currency` for `total` minor units. */
const pay = (orderId: string, total: number, currency = 'USD', contact: string | null = null) =>
  sql("update orders set status = 'paid', paid_at = ?, total_minor = ?, currency = ?, holded_contact_id = ? where id = ?", Date.now(), total, currency, contact, orderId);
let rid = 0;
const refund = (orderId: string, amount: number, steps: object = {}, extra: { cn?: string; number?: string } = {}) =>
  sql(
    'insert into refunds (id, order_id, amount_minor, reason, note, steps, holded_credit_note_id, created_at) values (?, ?, ?, ?, null, ?::jsonb, ?, ?)',
    `rf-${++rid}`, orderId, amount, 'other', JSON.stringify(extra.number ? { ...steps, creditNote: { number: extra.number } } : steps), extra.cn ?? null, Date.now(),
  ).then(() => `rf-${rid}`);

describe('access', () => {
  it('404 for a client and a signed-out caller, on every route', async () => {
    const u = await signIn();
    for (const [m, p, b] of [['GET', '/clients'], ['GET', '/clients/x'], ['PATCH', '/clients/x', { note: 'a' }], ['POST', '/clients/x/opt-out', {}], ['GET', '/invoices/x.pdf'], ['GET', '/credit-notes/x.pdf']] as const) {
      expect((await call(m, `/api/admin${p}`, b, u.cookie)).status, `${m} ${p}`).toBe(404);
      expect((await call(m, `/api/admin${p}`, b)).status, `${m} ${p}`).toBe(404);
    }
  });
  it('works with the orders feature off', async () => {
    env.FEATURES = { orders: false, billing: false, n8n: false };
    expect((await get('/clients?filter=all')).status).toBe(200);
  });
});

describe('GET /api/admin/clients', () => {
  it('Clients lists accounts with a paid order, All lists every account; totals per currency', async () => {
    const a = await withOrder('US', 1);
    const b = await signIn();
    await pay(a.orderId, 19900);
    const order2 = await withOrder('US', 1);
    await sql('update orders set user_id = ? where id = ?', a.userId, order2.orderId);
    await pay(order2.orderId, 5000, 'EUR');
    const clients = (await list()).rows;
    const row = clients.find((r) => r.userId === a.userId)!;
    expect(row).toMatchObject({ email: a.email, paidOrders: 2, paidTotals: { USD: 19900, EUR: 5000 }, marketing: 'client' });
    expect(clients.some((r) => r.email === b.email)).toBe(false);
    const all = (await list('?filter=all')).rows;
    expect(all.find((r) => r.email === b.email)).toMatchObject({ paidOrders: 0, paidTotals: {}, marketing: 'none' });
    expect((await get('/clients?filter=nope')).status).toBe(400);
    expect((await get('/clients?before=x')).status).toBe(400);
  });

  it('search: email, company, billing name; case-insensitive; % and _ are literal', async () => {
    const a = await withOrder('US', 1, { company: 'Zebra Robotics GmbH' });
    await sql('update users set company = ? where id = ?', 'Quokka_Labs 100%', a.userId);
    const p = await withOrder('US', 1, { private: 'Marlene Quux' });
    for (const o of [a, p]) await pay(o.orderId, 100);
    const find = async (q: string) => (await list(`?q=${encodeURIComponent(q)}`)).rows.map((r) => r.userId);
    expect(await find('zebra robotics')).toEqual([a.userId]);
    expect(await find(a.email.toUpperCase())).toEqual([a.userId]);
    expect(await find('marlene QUUX')).toEqual([p.userId]);
    expect(await find('quokka_labs 100%')).toEqual([a.userId]);
    expect(await find('%')).toEqual([a.userId]);
    expect(await find('quokka%labs')).toEqual([]);
    expect(await find('quokka-labs')).toEqual([]);
    expect(await find("x' or '1'='1")).toEqual([]);
  });

  it('pages by a cursor, 50 at a time, newest first, with no repeat at the edge', async () => {
    const t = 1_900_000_000_000;
    const ids: string[] = [];
    for (let i = 0; i < 52; i++) {
      const id = `cl-${String(i).padStart(3, '0')}`;
      ids.push(id);
      await sql('insert into users (id, email, created_at) values (?, ?, ?)', id, `bulk${i}@page.test`, t + (i < 4 ? 0 : i));
    }
    const first = await list('?filter=all&q=%40page.test'.replace('%40', '@'));
    expect(first.rows).toHaveLength(50);
    expect(first.next).toBeTruthy();
    const second = await list(`?filter=all&q=@page.test&before=${first.next}`);
    const seen = [...first.rows, ...second.rows].map((r) => r.userId);
    expect(new Set(seen).size).toBe(52);
    expect(second.next).toBeNull();
    expect(seen).toEqual([...ids].sort((x, y) => { const cx = Number(x.slice(3)), cy = Number(y.slice(3)); const tx = cx < 4 ? 0 : cx, ty = cy < 4 ? 0 : cy; return ty - tx || (y < x ? -1 : 1); }));
  });
});

describe('GET /api/admin/clients/:userId', () => {
  it('404 for an unknown account', async () => {
    expect((await get('/clients/nobody')).status).toBe(404);
  });

  it('totals per currency: refunded leaves out a failed refund and counts one under way and a completed one', async () => {
    const o = await withOrder('US', 1);
    await pay(o.orderId, 69000);
    await refund(o.orderId, 1000, {});
    await refund(o.orderId, 2000, { stripe: { id: 're_1' } });
    await refund(o.orderId, 4000, { failed: { why: 'x' } });
    const o2 = await withOrder('US', 1);
    await sql('update orders set user_id = ? where id = ?', o.userId, o2.orderId);
    await pay(o2.orderId, 3000, 'GBP');
    await refund(o2.orderId, 500);
    const d = await detail(o.userId);
    expect(d.totals).toEqual({ paid: { USD: 69000, GBP: 3000 }, refunded: { USD: 3000, GBP: 500 } });
  });

  it('two Holded contacts are both listed; none when the account has none', async () => {
    const o = await withOrder('US', 1);
    const o2 = await withOrder('US', 1);
    const o3 = await withOrder('US', 1);
    await sql('update orders set user_id = ? where id in (?, ?)', o.userId, o2.orderId, o3.orderId);
    expect((await detail(o.userId)).holdedContacts).toEqual([]);
    await pay(o.orderId, 100, 'USD', 'contact-b');
    await pay(o2.orderId, 100, 'USD', 'contact-a');
    await pay(o3.orderId, 100, 'USD', 'contact-a');
    expect((await detail(o.userId)).holdedContacts).toEqual(['contact-a', 'contact-b']);
  });

  it('a deleted workflow\'s order is still listed, with the workflow name from the order line', async () => {
    const o = await withOrder('US', 1);
    await pay(o.orderId, 69000);
    await sql('delete from workflows where user_id = ?', o.userId);
    const d = await detail(o.userId);
    expect(d.workflows).toEqual([]);
    expect(d.orders).toMatchObject([{ id: o.orderId, status: 'paid', currency: 'USD', totalMinor: 69000, names: ['flow-0.json'] }]);
  });

  it('contact, sign-in, billing, n8n, spend proof, marketing, scans, invoices, credit notes and quotes', async () => {
    const o = await withOrder('GB', 1, { vat: 'GB123456789' });
    await sql("insert into identities (provider, subject, user_id, email) values ('google', 'g-1', ?, ?)", o.userId, o.email);
    await sql("update users set name = 'Ros Example', company = 'Acme Automation', admin_note = 'hello' where id = ?", o.userId);
    await sql("insert into n8n_connections (user_id, base_url, key_sealed, connected_at, last_sync_at) values (?, 'https://n8n.acme.io', 'x', 10, 20)", o.userId);
    await pay(o.orderId, 69000, 'GBP');
    await sql("update orders set spend_proof_checked = true, spend_proof_monthly_minor = 30000, spend_provider = 'openai', holded_invoice_number = 'F260001', holded_invoice_id = 'h1' where id = ?", o.orderId);
    await refund(o.orderId, 100, {}, { cn: 'cn1', number: 'R260001' });
    await sql("insert into quotes (id, user_id, title, workflows, ai_nodes, amount_minor, currency, delivery_days, valid_until, created_at) values ('q1', ?, 'Big job', 3, 30, 90000, 'GBP', 20, '2027-01-10', 5)", o.userId);
    const wf = await env.DB.prepare('select id from workflows where user_id = ?').bind(o.userId).first<{ id: string }>();
    await sql("insert into funnel_events (at, user_id, workflow_id, kind) values (1, ?, ?, 'report_opened')", o.userId, wf!.id);
    const d = await detail(o.userId);
    expect(d.user).toMatchObject({ id: o.userId, email: o.email, name: 'Ros Example', company: 'Acme Automation', adminNote: 'hello' });
    expect(d.signIn).toEqual({ providers: ['google'], emailCode: expect.any(Boolean) });
    expect(d.billing).toMatchObject({ kind: 'business', companyName: 'Acme Ltd', vatId: 'GB123456789', viesValid: true, city: 'Town', country: 'GB' });
    expect(d.n8n).toEqual({ baseUrl: 'https://n8n.acme.io', connectedAt: 10, lastSyncAt: 20 });
    expect(d.n8n).not.toHaveProperty('keySealed');
    expect(d.spend).toMatchObject({ monthlyMinor: 30000, provider: 'openai', currency: 'GBP' });
    expect(d.marketing).toMatchObject({ state: 'client', canEmail: true, consentAt: null, optedOutAt: null, lastSentAt: null });
    expect(d.workflows).toMatchObject([{ name: expect.any(String), source: 'upload', reportOpened: true, orderNumber: expect.any(Number) }]);
    expect(d.invoices).toMatchObject([{ number: 'F260001', status: 'paid', totalMinor: 69000, currency: 'GBP', orderId: o.orderId, date: expect.stringMatching(/^\d{4}-\d\d-\d\d$/) }]);
    expect(d.creditNotes).toMatchObject([{ number: 'R260001', refundId: 'rf-' + rid, amountMinor: 100, currency: 'GBP' }]);
    expect(d.quotes).toMatchObject([{ id: 'q1', title: 'Big job', amountMinor: 90000, currency: 'GBP' }]);
  });

  it('a client with an email-code sign-in shows it; an unconsented lead is not emailable', async () => {
    const u = await signIn();
    const id = (await env.DB.prepare('select id from users where email = ?').bind(u.email).first<{ id: string }>())!.id;
    const d = await detail(id);
    expect(d.signIn).toMatchObject({ emailCode: true, providers: [] });
    expect(d.marketing).toMatchObject({ state: 'none', canEmail: false });
  });
});

describe('PATCH /api/admin/clients/:userId', () => {
  it('saves the note, publishes `client`, accepts 2000 characters and refuses 2001, a non-string and an unknown account', async () => {
    const u = await signIn();
    const id = (await env.DB.prepare('select id from users where email = ?').bind(u.email).first<{ id: string }>())!.id;
    const a = await admin();
    const events: LiveEvent[] = [];
    const off = subscribe({ userId: 'adm', sessionHash: 'a', isAdmin: true }, (e) => events.push(e));
    const patch = (userId: string, body: unknown) => call('PATCH', `/api/admin/clients/${userId}`, body, a.cookie);
    expect((await patch(id, { note: 'Agency with 6 instances.' })).status).toBe(200);
    expect(events).toEqual([{ type: 'admin', change: 'client', userId: id }]);
    off();
    expect((await detail(id)).user).toMatchObject({ adminNote: 'Agency with 6 instances.' });
    expect((await patch(id, { note: 'x'.repeat(2000) })).status).toBe(200);
    expect((await patch(id, { note: 'x'.repeat(2001) })).status).toBe(400);
    expect((await patch(id, { note: 5 })).status).toBe(400);
    expect((await patch(id, {})).status).toBe(400);
    expect((await patch('nobody', { note: 'a' })).status).toBe(404);
    expect((await patch(id, { note: '' })).status).toBe(200);
    expect((await detail(id)).user.adminNote).toBe('');
  });

  it('a client cannot write a note', async () => {
    const u = await signIn();
    const id = (await env.DB.prepare('select id from users where email = ?').bind(u.email).first<{ id: string }>())!.id;
    expect((await call('PATCH', `/api/admin/clients/${id}`, { note: 'a' }, u.cookie)).status).toBe(404);
    expect((await env.DB.prepare('select admin_note from users where id = ?').bind(id).first<{ admin_note: string | null }>())!.admin_note).toBeNull();
  });
});

describe('POST /api/admin/clients/:userId/opt-out', () => {
  it('records the unsubscribe, publishes `client`, is idempotent, 404 for an unknown account and for a client', async () => {
    const o = await withOrder('US', 1);
    await pay(o.orderId, 19900);
    expect((await detail(o.userId)).marketing).toMatchObject({ state: 'client', canEmail: true });
    const a = await admin();
    const events: LiveEvent[] = [];
    const off = subscribe({ userId: 'adm', sessionHash: 'a', isAdmin: true }, (e) => events.push(e));
    const post = (id: string, cookie = a.cookie) => call('POST', `/api/admin/clients/${id}/opt-out`, {}, cookie);
    const r = await post(o.userId);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ changed: true });
    expect(events).toEqual([{ type: 'admin', change: 'client', userId: o.userId }]);
    off();
    expect((await detail(o.userId)).marketing).toMatchObject({ state: 'opted_out', canEmail: false });
    const first = (await detail(o.userId)).marketing.optedOutAt;
    expect(await (await post(o.userId)).json()).toEqual({ changed: false });
    expect((await detail(o.userId)).marketing.optedOutAt).toBe(first);
    expect((await post('nobody')).status).toBe(404);
    const u = await signIn();
    expect((await post(o.userId, u.cookie)).status).toBe(404);
  });
});

describe('Holded PDFs', () => {
  it('the invoice PDF of an order that has one; 404 for one without, for an unknown id and for a name without .pdf', async () => {
    registerJob('holded-invoice', runHoldedInvoice);
    const o = await paidOrder('US', 1);
    expect(await markPaid(env, { orderId: o.orderId, sessionId: o.sid, paymentIntent: 'pi_1', via: 'webhook' })).toBe('paid');
    await runDueJobs(env);
    const number = (await env.DB.prepare('select holded_invoice_number as n from orders where id = ?').bind(o.orderId).first<{ n: string }>())!.n;
    expect(number).toBeTruthy();
    const res = await get(`/invoices/${o.orderId}.pdf`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(res.headers.get('content-disposition')).toContain(`invoice-${number}.pdf`);
    expect(new TextDecoder().decode((await res.arrayBuffer()).slice(0, 5))).toBe('%PDF-');
    const bare = await withOrder('US', 1);
    expect((await get(`/invoices/${bare.orderId}.pdf`)).status).toBe(404);
    expect((await get('/invoices/nope.pdf')).status).toBe(404);
    expect((await get(`/invoices/${o.orderId}`)).status).toBe(404);
  });

  it('the credit note PDF of a refund that has one; 404 without', async () => {
    const o = await withOrder('US', 1);
    await pay(o.orderId, 100);
    const h = holdedFor(env);
    const contact = await h.upsertContact({
      kind: 'business', companyName: 'Acme Ltd', fullName: null, vatId: null, viesValid: null, viesCheckedAt: null, viesRequestId: null, billingEmail: 'ap@acme.example', country: 'US',
      addressLine1: '1 Street', addressLine2: null, city: 'Town', postcode: '1000', region: null, tax: { kind: 'not-subject', ratePct: 0, note: 'x' },
    });
    const post = (path: string, body?: object) => env.OUTBOUND.fetch(`https://api.holded.com/api/v2/${path}`, {
      method: 'POST', headers: { authorization: 'Bearer k', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
    });
    const cn = (await (await post('credit-notes', { contact_id: contact, items: [{ name: 'x', price: '1.00', units: 1 }] })).json()) as { id: string };
    await post(`credit-notes/${cn.id}/approve`);
    const withNote = await refund(o.orderId, 100, {}, { cn: cn.id, number: 'R260009' });
    const without = await refund(o.orderId, 100);
    const res = await get(`/credit-notes/${withNote}.pdf`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toContain('credit-note-R260009.pdf');
    expect(new TextDecoder().decode((await res.arrayBuffer()).slice(0, 5))).toBe('%PDF-');
    expect((await get(`/credit-notes/${without}.pdf`)).status).toBe(404);
  });

  it('Holded down: 503, no body of the upstream error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const o = await withOrder('US', 1);
    await pay(o.orderId, 100);
    await sql("update orders set holded_invoice_id = 'ffffffffffffffffffffffff', holded_invoice_number = 'F1' where id = ?", o.orderId);
    expect((await get(`/invoices/${o.orderId}.pdf`)).status).toBe(503);
  });
});
