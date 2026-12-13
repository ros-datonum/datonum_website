// Plan 3, Task 7: the Holded client (worker/lib/holded.ts), the idempotent `holded-invoice` job (P8/PF3, marker path: Holded's
// API has no reference filter, see the commit message) and email 3 with the invoice PDF attached and never stored (R16).
// Holded and Stripe are the fakes from tests/portal/stubs.mjs; the job runner is the real one.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from './env';
import { completed, count, deliver, holded, orderRow, paidOrder, useFakes, withOrder, type AccountOpts, type Body } from './orderSetup';
import { openBus, subscribe, type LiveEvent } from '../../worker/lib/bus';
import { runEmailJob } from '../../worker/lib/emailJob';
import { amountCreditLines, CreditNoteTotalError, creditTotalMinor, holdedFor, HoldedError, lineTax } from '../../worker/lib/holded';
import { HttpError } from '../../worker/lib/http';
import { runHoldedInvoice } from '../../worker/lib/invoiceJob';
import { BACKOFF_MIN, enqueue, registerJob, runDueJobs, startJobRunner } from '../../worker/lib/jobs';
import { testMailer } from '../../worker/lib/mailer';
import { loadOwnOrder, markPaid, orderLines } from '../../worker/lib/orders';
import { NOT_SUBJECT_NOTE, REVERSE_CHARGE_NOTE } from '../../worker/lib/tax';
import { formatMinor } from '../../src/lib/quoteView';

const T0 = Date.UTC(2026, 11, 14, 9, 0, 0);
const MIN = 60_000;

beforeEach(async () => {
  useFakes();
  openBus();
  testMailer.reset();
  await env.DB.exec('delete from jobs');
  registerJob('holded-invoice', runHoldedInvoice);
  registerJob('email', runEmailJob);
});

const runners: { stop(): Promise<void> }[] = [];
afterEach(async () => {
  for (const r of runners.splice(0)) await r.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function settle(cond: () => boolean | Promise<boolean> = () => false, rounds = 2000): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    if (await cond()) return;
    await new Promise((r) => setImmediate(r));
  }
}

const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);
const confirmed = (email: string) => testMailer.sent.filter((m) => m.to === email && /^Order #\d+ confirmed$/.test(m.subject));
const adminMail = () => testMailer.sent.filter((m) => m.to === 'hello@datonum.com');
const invoiceJob = (orderId: string) => env.DB.prepare("select * from jobs where kind = 'holded-invoice' and payload->>'orderId' = ?").bind(orderId).first<Body>();
const creates = () => holded.requests.filter((r: Body) => r.kind === 'invoice-create');

/** Pays the order through markPaid (as the webhook does) and returns it. */
async function paid(country = 'US', n = 1, o: AccountOpts = {}) {
  const order = await paidOrder(country, n, o);
  expect(await markPaid(env, { orderId: order.orderId, sessionId: order.sid, paymentIntent: 'pi_1', via: 'webhook' })).toBe('paid');
  return order;
}

describe('holdedFor', () => {
  it('503 unavailable while HOLDED_API_KEY, HOLDED_SERIES_ID or HOLDED_TREASURY_ID is missing', () => {
    for (const name of ['HOLDED_API_KEY', 'HOLDED_SERIES_ID', 'HOLDED_TREASURY_ID'] as const) {
      const e = { ...env, [name]: '' };
      let err: unknown;
      try {
        holdedFor(e);
      } catch (x) {
        err = x;
      }
      expect(err).toBeInstanceOf(HttpError);
      expect(err).toMatchObject({ status: 503, code: 'unavailable' });
    }
  });

  it('pdf(docType, docId) returns the bytes of an invoice or a credit note; a Holded error is a HoldedError with status and op only', async () => {
    const h = holdedFor(env);
    const contact = await h.upsertContact({
      kind: 'business', companyName: 'Acme Ltd', fullName: null, vatId: null, viesValid: null, viesCheckedAt: null, viesRequestId: null, billingEmail: 'ap@acme.example', country: 'US',
      addressLine1: '1 Street', addressLine2: null, city: 'Town', postcode: '1000', region: null, tax: { kind: 'not-subject', ratePct: 0, note: NOT_SUBJECT_NOTE },
    });
    const post = (path: string, body: object) => env.OUTBOUND.fetch(`https://api.holded.com/api/v2/${path}`, {
      method: 'POST', headers: { authorization: 'Bearer k', 'content-type': 'application/json' }, body: JSON.stringify(body),
    }).then((r) => r.json() as Promise<{ id: string }>);
    const cn = await post('credit-notes', { contact_id: contact, items: [{ name: 'x', price: '1.00', units: 1 }] });
    await env.OUTBOUND.fetch(`https://api.holded.com/api/v2/credit-notes/${cn.id}/approve`, { method: 'POST', headers: { authorization: 'Bearer k' } });
    const bytes = await h.pdf('creditnote', cn.id);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe('%PDF-');
    let err: unknown;
    try {
      await h.pdf('invoice', 'ffffffffffffffffffffffff');
    } catch (x) {
      err = x;
    }
    expect(err).toBeInstanceOf(HoldedError);
    expect(err).toMatchObject({ status: 404, op: 'invoice-pdf' });
  });
});

describe('creditNote (used by Task 11)', () => {
  it('one approved credit note to the order\'s contact with the lines given; taxed lines carry the tax key, the rounding line none', async () => {
    const o = await paid('ES', 1);
    await runDueJobs(env);
    const order = (await loadOwnOrder(env, o.userId, o.orderId))!;
    const lines = [{ name: 'Workflow fix · Size M', netMinor: order.netMinor, taxed: true }, { name: 'Rounding', netMinor: 1, taxed: false }];
    const cn = await holdedFor(env).creditNote(order, { at: Date.now(), lines });
    expect(cn.number).toMatch(/^R26\d{4}$/);
    const [doc] = holded.list('creditnote');
    expect(doc).toMatchObject({ id: cn.docId, contactId: order.holdedContactId, draft: false, total: order.totalMinor + 1, currency: 'EUR' });
    expect(doc!.raw.items).toEqual([
      { name: 'Workflow fix · Size M', description: null, units: 1, price: (order.netMinor / 100).toFixed(2), taxes: ['s_iva_21'] },
      { name: 'Rounding', description: null, units: 1, price: '0.01', taxes: [] },
    ]);
    expect(doc!.description).toBe(`Refund, order #${order.number}, invoice ${order.holdedInvoiceNumber}`);
    expect(doc!.notes).toBe(`Corrects invoice ${order.holdedInvoiceNumber}.`);
  });

  it('final fix 1: a draft whose total differs from the lines (net + per-line tax) is never approved: CreditNoteTotalError with its id', async () => {
    const o = await paid('ES', 1);
    await runDueJobs(env);
    const order = (await loadOwnOrder(env, o.userId, o.orderId))!;
    const lines = [{ name: 'Workflow fix · Size M', netMinor: order.netMinor, taxed: true }, { name: 'Rounding', netMinor: 1, taxed: false }];
    expect(creditTotalMinor(order, lines)).toBe(order.netMinor + lineTax(order.netMinor, 21) + 1);
    holded.tamper('creditnote-get', (j: Body) => ({ ...j, total: Math.round(j.total * 100 + 1) / 100 }));
    let err: unknown;
    try {
      await holdedFor(env).creditNote(order, { at: Date.now(), lines });
    } catch (x) {
      err = x;
    }
    expect(err).toBeInstanceOf(CreditNoteTotalError);
    const [doc] = holded.list('creditnote');
    expect(err).toMatchObject({ docId: doc!.id, expectedMinor: order.totalMinor + 1, holdedMinor: order.totalMinor + 2 });
    expect(doc!.draft).toBe(true);
    expect(holded.requests.filter((r) => r.kind === 'creditnote-approve')).toHaveLength(0);
    // finishCreditNote checks the same total before approving.
    await expect(holdedFor(env).finishCreditNote(doc!.id, order.totalMinor + 1)).rejects.toBeInstanceOf(CreditNoteTotalError);
    holded.tamper('creditnote-get', null);
    expect((await holdedFor(env).finishCreditNote(doc!.id, order.totalMinor + 1)).number).toMatch(/^R26\d{4}$/);
  });

  it('QA34: HOLDED_CREDIT_SERIES_ID numbers it in that series when set; empty sends no series (Holded\'s default)', async () => {
    const o = await paid('US', 1);
    await runDueJobs(env);
    const order = (await loadOwnOrder(env, o.userId, o.orderId))!;
    const lines = amountCreditLines('Refund', 10_000, 0);
    await holdedFor({ ...env, HOLDED_CREDIT_SERIES_ID: '' }).creditNote(order, { at: Date.now(), lines });
    await holdedFor({ ...env, HOLDED_CREDIT_SERIES_ID: 'cn_series' }).creditNote(order, { at: Date.now(), lines });
    const [plain, numbered] = holded.list('creditnote');
    expect('number_line_id' in plain!.raw).toBe(false);
    expect(plain!.series).toBeNull();
    expect(numbered!.raw.number_line_id).toBe('cn_series');
    // Both keep the invoice reference.
    for (const d of [plain!, numbered!]) expect(d.notes).toBe(`Corrects invoice ${order.holdedInvoiceNumber}.`);
  });

  it('QA35: amountCreditLines: the net whose total reaches the refund, else the one a cent short plus a 0.01 Rounding line', () => {
    expect(amountCreditLines('R', 24_079, 21)).toEqual([{ name: 'R', netMinor: 19_900, taxed: true }]);
    expect(amountCreditLines('R', 69_000, 0)).toEqual([{ name: 'R', netMinor: 69_000, taxed: true }]);
    // 10,000 at 21%: 8,264 gives 9,999 and 8,265 gives 10,001.
    expect(amountCreditLines('R', 10_000, 21)).toEqual([{ name: 'R', netMinor: 8_264, taxed: true }, { name: 'Rounding', netMinor: 1, taxed: false }]);
    // The exact net can lie one above floor(a × 100 / 121), where the tax rounds down: 10,083 + 2,117 = 12,200.
    expect(amountCreditLines('R', 12_200, 21)).toEqual([{ name: 'R', netMinor: 10_083, taxed: true }]);
    expect(amountCreditLines('R', 122, 21)).toEqual([{ name: 'R', netMinor: 101, taxed: true }]);
    // Every amount up to 3,000.00 comes out exact, the rounding never more than 0.01, and only when no net reaches it.
    const total = (n: number) => n + lineTax(n, 21);
    for (let a = 1; a <= 300_000; a += 7) {
      const ls = amountCreditLines('R', a, 21);
      expect(ls.reduce((t, l) => t + l.netMinor + (l.taxed ? lineTax(l.netMinor, 21) : 0), 0)).toBe(a);
      const base = Math.floor((a * 100) / 121);
      const reachable = [base - 1, base, base + 1, base + 2].some((n) => n >= 0 && total(n) === a);
      expect(ls.length, String(a)).toBe(reachable ? 1 : 2);
      if (ls.length === 2) expect(ls[1]!.netMinor).toBe(1);
    }
  });
});

describe('holded-invoice job', () => {
  it('the invoice job runs from the commit notification with no timer: invoice, payment, email 3', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: T0 });
    const o = await paidOrder();
    const r = startJobRunner(env);
    runners.push(r);
    await settle();
    expect((await deliver(completed(o.sid))).status).toBe(200);
    await settle(() => confirmed(o.email).length === 1);
    expect(confirmed(o.email)).toHaveLength(1);
    expect((await orderRow(o.orderId))!.holded_invoice_number).toBe('F260001');
    expect(await invoiceJob(o.orderId)).toMatchObject({ status: 'done', attempts: 1 });
    // The fake clock never moved: no timer can have fired.
    expect(Date.now()).toBe(T0);
  });

  const cases = [
    { label: 'not-subject (US)', country: 'US', n: 1, vat: undefined, note: NOT_SUBJECT_NOTE, taxes: [] as string[] },
    { label: 'reverse-charge (DE, VIES-valid)', country: 'DE', n: 2, vat: 'DE123456789', note: REVERSE_CHARGE_NOTE, taxes: [] as string[] },
    { label: 'spanish-vat (ES, 3 lines)', country: 'ES', n: 3, vat: undefined, note: null, taxes: ['s_iva_21'] },
  ];
  for (const c of cases) {
    it(`${c.label}: invoice lines and per-line tax match the order, the note matches the treatment, the invoice is marked paid`, async () => {
      const o = await paid(c.country, c.n, { vat: c.vat });
      await runDueJobs(env);
      const row = (await orderRow(o.orderId))!;
      const lines = await orderLines(env.DB, o.orderId);
      expect(holded.list('invoice')).toHaveLength(1);
      const inv = holded.list('invoice')[0]!;
      expect(row).toMatchObject({ holded_invoice_id: inv.id, holded_invoice_number: inv.number, holded_contact_id: inv.contactId });
      expect(row.holded_invoice_started_at).toEqual(expect.any(Number));
      expect(inv.series).toBe('series_test');
      expect(inv.currency).toBe(row.currency);
      expect(inv.draft).toBe(false);
      expect(inv.body).toBe(c.note);
      expect(inv.description).toBe(`Order #${row.number}`);
      expect(inv.raw.items).toEqual(lines.map((l) => ({
        name: 'Workflow fix · Size M',
        description: null,
        units: 1,
        price: (l.amountMinor / 100).toFixed(2),
        taxes: c.taxes,
      })));
      // Holded's own per-line tax equals each line's frozen tax_minor (P7), and its total the order's.
      expect(inv.lines.map((l: Body) => l.taxAmountMinor)).toEqual(lines.map((l) => l.taxMinor));
      expect(inv.total).toBe(row.total_minor);
      expect(inv.tax).toBe(row.tax_minor);
      // Paid in full into the treasury account, on the payment date, in the order's currency.
      expect(inv.payments).toEqual([{ amountMinor: row.total_minor, currency: row.currency, treasuryId: 'treasury_test', date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) }]);
      const contact = holded.contacts.get(inv.contactId)!;
      expect(contact).toMatchObject({ name: 'Acme Ltd', email: 'ap@acme.example', type: 'client', is_person: false });
      expect(contact.bill_address).toMatchObject({ address: '1 Street', city: 'Town', postal_code: '1000', country_code: c.country });
      if (c.vat) expect(contact.vat_number).toBe(c.vat);
      expect(confirmed(o.email)).toHaveLength(1);
    });
  }

  it('private contact is a person (plan 3b): full name, no code, no VAT number; the invoice and the credit note name the person', async () => {
    const o = await paid('ES', 1, { private: 'Ana López' });
    await runDueJobs(env);
    const [create] = holded.requests.filter((r: Body) => r.kind === 'contact-create');
    expect(create!.body).toMatchObject({ name: 'Ana López', code: null, vat_number: null, is_person: true, email: 'ap@acme.example', type: 'client' });
    const inv = holded.list('invoice')[0]!;
    expect(inv.raw.contact_name).toBe('Ana López');
    expect(inv.raw.items[0].taxes).toEqual(['s_iva_21']);
    expect(holded.contacts.get(inv.contactId)).toMatchObject({ name: 'Ana López', is_person: true, code: null, vat_number: null });
    const order = (await loadOwnOrder(env, o.userId, o.orderId))!;
    await holdedFor(env).creditNote(order, { at: Date.now(), lines: amountCreditLines('Refund', order.totalMinor, 21) });
    const [cn] = holded.list('creditnote');
    expect(cn).toMatchObject({ contactId: inv.contactId });
    expect(cn!.raw.contact_name).toBe('Ana López');
  });

  it('a business contact keeps its VAT number as the code and is not a person; the credit note names the company', async () => {
    const o = await paid('DE', 1, { vat: 'DE123456789' });
    await runDueJobs(env);
    const [create] = holded.requests.filter((r: Body) => r.kind === 'contact-create');
    expect(create!.body).toMatchObject({ name: 'Acme Ltd', code: 'DE123456789', vat_number: 'DE123456789', is_person: false });
    const order = (await loadOwnOrder(env, o.userId, o.orderId))!;
    await holdedFor(env).creditNote(order, { at: Date.now(), lines: [{ name: 'Refund', netMinor: order.netMinor, taxed: true }] });
    expect(holded.list('creditnote')[0]!.raw.contact_name).toBe('Acme Ltd');
  });

  it('Holded 500 before creation → retried at +1 min by the runner\'s timer; email 3 waits and goes once with the PDF attached', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: T0 });
    quiet();
    const o = await paidOrder();
    holded.failNext('contact-create');
    const r = startJobRunner(env);
    runners.push(r);
    await settle();
    expect(await markPaid(env, { orderId: o.orderId, sessionId: o.sid, paymentIntent: null, via: 'webhook' })).toBe('paid');
    await settle(async () => (await invoiceJob(o.orderId))?.last_error === 'HoldedError');
    expect(await invoiceJob(o.orderId)).toMatchObject({ status: 'queued', attempts: 1, run_at: T0 + BACKOFF_MIN[0] * MIN });
    expect(holded.list('invoice')).toHaveLength(0);
    expect((await orderRow(o.orderId))!.holded_invoice_started_at).toBeNull();
    expect(confirmed(o.email)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(MIN - 1);
    expect(await invoiceJob(o.orderId)).toMatchObject({ attempts: 1 });
    await vi.advanceTimersByTimeAsync(1);
    await settle(() => confirmed(o.email).length === 1);
    expect(await invoiceJob(o.orderId)).toMatchObject({ status: 'done', attempts: 2 });
    expect(holded.list('invoice')).toHaveLength(1);
    const [mail] = confirmed(o.email);
    expect(mail!.attachments).toHaveLength(1);
    expect(mail!.attachments![0]!.name).toBe('invoice-F260001.pdf');
    expect(Buffer.from(mail!.attachments![0]!.contentBase64, 'base64').toString('latin1')).toMatch(/^%PDF-1\.4\n% fake invoice F260001/);
    await settle();
    expect(confirmed(o.email)).toHaveLength(1);
  });

  it('the invoice PDF unavailable when email 3 is sent: the email job is retried and email 3 goes once, with the PDF', async () => {
    quiet();
    const o = await paid();
    holded.failNext('invoice-pdf');
    await runDueJobs(env);
    expect(confirmed(o.email)).toHaveLength(0);
    const job = await env.DB.prepare("select * from jobs where kind = 'email' and dedupe_key = ?").bind(`email:order-confirmed:${o.orderId}`).first<Body>();
    expect(job).toMatchObject({ status: 'queued', attempts: 1, last_error: 'HoldedError' });
    await runDueJobs(env, Date.now() + MIN);
    await runDueJobs(env, Date.now() + 2 * MIN);
    expect(confirmed(o.email)).toHaveLength(1);
    expect(confirmed(o.email)[0]!.attachments![0]!.name).toBe('invoice-F260001.pdf');
  });

  it('no PDF is written to the volume (R16)', async () => {
    const o = await paid();
    const put = vi.spyOn(env.FILES, 'put');
    await runDueJobs(env);
    expect(confirmed(o.email)).toHaveLength(1);
    expect(put).not.toHaveBeenCalled();
  });

  it('publishes { change: invoice } to the owner after the email is queued (ids and status only)', async () => {
    const o = await paid();
    const got: LiveEvent[] = [];
    const off = subscribe({ userId: o.userId, sessionHash: 'u', isAdmin: false }, (e) => got.push(e));
    try {
      await runDueJobs(env);
    } finally {
      off();
    }
    expect(got).toEqual([{ type: 'order', orderId: o.orderId, status: 'data_requested', change: 'invoice' }]);
  });

  it('a second order of the same account reuses its Holded contact (updated, not duplicated)', async () => {
    const o = await paid();
    await runDueJobs(env);
    const contactId = (await orderRow(o.orderId))!.holded_contact_id;
    const second = await withOrder('US', 1);
    // Same account: move the new order to the first one's user.
    await env.DB.prepare('update orders set user_id = ? where id = ?').bind(o.userId, second.orderId).run();
    await env.DB.prepare("update orders set status = 'data_requested', paid_at = ? where id = ?").bind(Date.now(), second.orderId).run();
    await runHoldedInvoice(env, { orderId: second.orderId });
    expect((await orderRow(second.orderId))!.holded_contact_id).toBe(contactId);
    expect(holded.contacts.size).toBe(1);
    expect(holded.requests.filter((r: Body) => r.kind === 'contact-update')).toHaveLength(1);
  });

  /** A second order of `first`'s account, for `opts`'s buyer, paid and invoiced. */
  async function secondOrder(first: { userId: string }, opts: AccountOpts) {
    const second = await withOrder('ES', 1, opts);
    await env.DB.prepare('update orders set user_id = ? where id = ?').bind(first.userId, second.orderId).run();
    await env.DB.prepare("update orders set status = 'data_requested', paid_at = ? where id = ?").bind(Date.now(), second.orderId).run();
    await runHoldedInvoice(env, { orderId: second.orderId });
    return (await orderRow(second.orderId))!.holded_contact_id as string;
  }

  for (const c of [
    { label: 'a business, then a private person', first: {} as AccountOpts, then: { private: 'Ana López' } as AccountOpts },
    { label: 'a private person, then a business', first: { private: 'Ana López' } as AccountOpts, then: {} as AccountOpts },
    { label: 'a business, then another business name', first: {} as AccountOpts, then: { company: 'Other SL' } as AccountOpts },
    { label: 'a business, then the same company with a VAT number', first: {} as AccountOpts, then: { vat: 'ESB12345678' } as AccountOpts },
    { label: 'a private person, then another full name', first: { private: 'Ana López' } as AccountOpts, then: { private: 'Ana María López' } as AccountOpts },
  ]) {
    it(`a contact is reused only for the same buyer: ${c.label} → two contacts, the first unchanged`, async () => {
      const o = await paid('ES', 1, c.first);
      await runDueJobs(env);
      const firstId = (await orderRow(o.orderId))!.holded_contact_id as string;
      const before = structuredClone(holded.contacts.get(firstId));
      const secondId = await secondOrder(o, c.then);
      expect(secondId).not.toBe(firstId);
      expect(holded.contacts.size).toBe(2);
      expect(holded.contacts.get(firstId)).toEqual(before);
      expect(holded.requests.filter((r: Body) => r.kind === 'contact-update')).toHaveLength(0);
    });
  }

  it('the same private person twice: one contact, updated; a business in between does not break the match', async () => {
    const o = await paid('ES', 1, { private: 'Ana López' });
    await runDueJobs(env);
    const personId = (await orderRow(o.orderId))!.holded_contact_id as string;
    const companyId = await secondOrder(o, {});
    expect(companyId).not.toBe(personId);
    expect(await secondOrder(o, { private: 'Ana López' })).toBe(personId);
    expect(holded.contacts.size).toBe(2);
    expect(holded.contacts.get(personId)).toMatchObject({ name: 'Ana López', is_person: true });
    expect(holded.contacts.get(companyId)).toMatchObject({ name: 'Acme Ltd', is_person: false });
  });

  it('without the Holded settings the job fails and is retried (503); nothing is sent anywhere', async () => {
    quiet();
    const o = await paid();
    env.HOLDED_API_KEY = '';
    await runDueJobs(env);
    expect(await invoiceJob(o.orderId)).toMatchObject({ status: 'queued', attempts: 1, last_error: 'HttpError' });
    expect(holded.requests).toHaveLength(0);
    expect(confirmed(o.email)).toHaveLength(0);
  });
});

describe('no duplicate invoice', () => {
  it('created in Holded but the answer lost: the retry finds the marker, fails at once with one invoice-needs-attention email and no second createInvoice', async () => {
    quiet();
    const o = await paid();
    holded.failNext('invoice-create', { after: true });
    await runDueJobs(env);
    expect(holded.list('invoice')).toHaveLength(1); // it exists in Holded…
    const row = (await orderRow(o.orderId))!;
    expect(row.holded_invoice_id).toBeNull(); // …but we never learnt its id
    expect(row.holded_invoice_started_at).toEqual(expect.any(Number));
    expect(await invoiceJob(o.orderId)).toMatchObject({ status: 'queued', attempts: 1 });

    const admin: LiveEvent[] = [];
    const off = subscribe({ userId: 'a', sessionHash: 'a', isAdmin: true }, (e) => admin.push(e));
    try {
      await runDueJobs(env, Date.now() + MIN);
    } finally {
      off();
    }
    const job = (await invoiceJob(o.orderId))!;
    expect(job).toMatchObject({ status: 'failed', attempts: 2, last_error: 'InvoiceNeedsAttention' });
    expect(creates()).toHaveLength(1);
    expect(holded.list('invoice')).toHaveLength(1);
    const mails = adminMail();
    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toBe(`Invoice needs attention: order #${row.number}`);
    expect(mails[0]!.text).toContain(o.orderId);
    expect(mails[0]!.text).not.toContain('ap@acme');
    expect(testMailer.sent.filter((m) => m.subject.startsWith('Job failed'))).toHaveLength(0);
    expect(admin).toEqual([{ type: 'admin', change: 'job_failed', jobId: job.id }]);
    expect(confirmed(o.email)).toHaveLength(0);
    // Nothing runs it again by itself.
    await runDueJobs(env, Date.now() + 24 * 60 * MIN);
    expect(creates()).toHaveLength(1);
    expect(adminMail()).toHaveLength(1);
  });

  it('Holded refused the invoice (422): nothing was created, so the marker is cleared and the retry creates it', async () => {
    quiet();
    const o = await paid();
    holded.failNext('invoice-create', { status: 422 });
    await runDueJobs(env);
    expect((await orderRow(o.orderId))!.holded_invoice_started_at).toBeNull();
    await runDueJobs(env, Date.now() + MIN);
    expect(holded.list('invoice')).toHaveLength(1);
    expect(creates()).toHaveLength(2);
    expect(confirmed(o.email)).toHaveLength(1);
    expect(adminMail()).toHaveLength(0);
  });

  it('created, then approving fails: the id is saved at once, the retry approves it without a second create', async () => {
    quiet();
    const o = await paid();
    holded.failNext('invoice-approve');
    await runDueJobs(env);
    const row = (await orderRow(o.orderId))!;
    expect(row.holded_invoice_id).toBe(holded.list('invoice')[0]!.id);
    expect(row.holded_invoice_number).toBeNull();
    await runDueJobs(env, Date.now() + MIN);
    expect(creates()).toHaveLength(1);
    expect((await orderRow(o.orderId))!.holded_invoice_number).toBe('F260001');
    expect(confirmed(o.email)).toHaveLength(1);
  });

  it('the payment recorded in Holded but its answer lost: the retry sees it paid and does not pay twice; one email 3', async () => {
    quiet();
    const o = await paid();
    holded.failNext('invoice-pay', { after: true });
    await runDueJobs(env);
    await runDueJobs(env, Date.now() + MIN);
    expect(holded.list('invoice')[0]!.payments).toHaveLength(1);
    expect(holded.requests.filter((r: Body) => r.kind === 'invoice-pay')).toHaveLength(1);
    expect(confirmed(o.email)).toHaveLength(1);
  });

  it('the job run again after it finished (at-least-once): no new invoice, no payment, no second email 3', async () => {
    const o = await paid();
    await runDueJobs(env);
    await runHoldedInvoice(env, { orderId: o.orderId });
    await runDueJobs(env);
    expect(creates()).toHaveLength(1);
    expect(holded.requests.filter((r: Body) => r.kind === 'invoice-pay')).toHaveLength(1);
    expect(confirmed(o.email)).toHaveLength(1);
    expect(await count('jobs where dedupe_key = ?', `email:order-confirmed:${o.orderId}`)).toBe(1);
  });
});

describe('email 3 (board Emails #3)', () => {
  it('copy from the board: lines and total ex. VAT through formatMinor, the inputs ask, the invoice number; no guarantee line without a guaranteed line', async () => {
    const o = await paid('ES', 3);
    await runDueJobs(env);
    const row = (await orderRow(o.orderId))!;
    const lines = await orderLines(env.DB, o.orderId);
    const [mail] = confirmed(o.email);
    expect(mail!.subject).toBe(`Order #${row.number} confirmed`);
    const amounts = lines.map((l) => formatMinor(l.amountMinor, 'EUR'));
    expect(amounts[0]).toBe('€639');
    const net = formatMinor(row.net_minor, 'EUR');
    expect(mail!.text).toBe(`Datonum

Thanks for the order. Here’s what you bought:

flow-0 · Size M  ${amounts[0]}
flow-1 · Size M  ${amounts[1]}
flow-2 · Size M  ${amounts[2]}
Total, ex. VAT  ${net}

One thing we need from you: 10–20 past inputs for each workflow, so we can test the fixed copies. Pick them from n8n or upload files in your account.

Send past inputs: https://datonum.com/account/orders#order-${o.orderId}

Your invoice F260001 is attached.
`);
    expect(mail!.html).toContain('Next: send 10–20 past inputs for each workflow.');
    expect(mail!.html).toContain('Thanks for the order. Here’s what you bought:');
    expect(mail!.html).toContain('flow-0 · Size M');
    expect(mail!.html).toContain(`>${net}<`);
    expect(mail!.html).toContain('<b>One thing we need from you:</b>');
    expect(mail!.html).toContain(`href="https://datonum.com/account/orders#order-${o.orderId}"`);
    expect(mail!.html).toContain('>Send past inputs<');
    expect(mail!.html).not.toContain('payback guarantee');
    expect(mail!.tags).toEqual(['order-confirmed']);
  });

  it('private (plan 3b): the total incl. VAT and the withdrawal block, dated 14 days after payment (Madrid)', async () => {
    const o = await paid('ES', 1, { private: 'Ana López' });
    // Paid at 10:00 in Madrid on 14 Dec 2026.
    await env.DB.prepare('update orders set paid_at = ? where id = ?').bind(T0, o.orderId).run();
    await runDueJobs(env);
    const row = (await orderRow(o.orderId))!;
    const [mail] = confirmed(o.email);
    // QB5: lines + VAT row = total incl. VAT.
    expect(row.net_minor + row.tax_minor).toBe(row.total_minor);
    expect(mail!.text).toContain(`${formatMinor(row.net_minor, 'EUR')}\nVAT 21%  ${formatMinor(row.tax_minor, 'EUR')}\nTotal, incl. VAT  ${formatMinor(row.total_minor, 'EUR')}`);
    expect(mail!.text).not.toContain('ex. VAT');
    expect(mail!.text).toContain('You can withdraw from this order until 28 Dec 2026.');
    expect(mail!.html).toContain('until 28 Dec 2026');
  });

  it('final fix 4: an order canceled or refunded before email 3 is queued gets the invoice with neutral copy and no call to action', async () => {
    for (const status of ['cancelled', 'refunded'] as const) {
      testMailer.reset();
      const o = await paid();
      // The client canceled (or the admin refunded) before the invoice job ran.
      await env.DB.prepare('update orders set status = ? where id = ?').bind(status, o.orderId).run();
      await runDueJobs(env);
      const row = (await orderRow(o.orderId))!;
      const mails = testMailer.sent.filter((m) => m.to === o.email);
      expect(mails).toHaveLength(1);
      const mail = mails[0]!;
      expect(mail.subject).toBe(`Your invoice for order #${row.number}`);
      const body = status === 'cancelled'
        ? `Here’s the invoice for order #${row.number}. The order was canceled, so you don’t need to do anything else.`
        : `Here’s the invoice for order #${row.number}. The order was refunded, and the credit note comes in a separate email. You don’t need to do anything else.`;
      expect(mail.text).toBe(`Datonum\n\n${body}\n`);
      expect(mail.html).toContain(body);
      expect(mail.html).not.toContain('Send past inputs');
      expect(mail.html).not.toContain('/account/orders');
      expect(mail.attachments!.map((a) => a.name)).toEqual([`invoice-${row.holded_invoice_number}.pdf`]);
      expect(mail.cc).toEqual(['ap@acme.example']);
    }
  });

  it('with a guaranteed line: "90-day payback guarantee: see the Terms." linking to /terms', async () => {
    const o = await paid();
    await env.DB.prepare('update order_lines set guarantee_offered = true where order_id = ?').bind(o.orderId).run();
    await runDueJobs(env);
    const [mail] = confirmed(o.email);
    expect(mail!.text).toContain('Your invoice F260001 is attached. 90-day payback guarantee: see the Terms (https://datonum.com/terms).');
    expect(mail!.html).toContain('90-day payback guarantee: see the <a href="https://datonum.com/terms"');
  });

  it('the billing email differs from the account email: one email 3, to the account, cc the billing address (QA26)', async () => {
    const o = await paid();
    await runDueJobs(env);
    const [mail] = confirmed(o.email);
    expect(testMailer.sent.filter((m) => /confirmed$/.test(m.subject))).toHaveLength(1);
    expect(mail!.cc).toEqual(['ap@acme.example']);
    expect(mail!.attachments).toHaveLength(1);
  });

  it('the billing email is the account email (any case): one email 3, no cc (QA26)', async () => {
    const o = await withOrder();
    await env.DB.prepare('update orders set billing_snapshot = jsonb_set(billing_snapshot, \'{billingEmail}\', to_jsonb(?::text)) where id = ?')
      .bind(o.email.toUpperCase(), o.orderId).run();
    const sid = (await import('./orderSetup')).startCheckout;
    const s = await sid(o.cookie, o.orderId);
    (await import('./orderSetup')).stripe.pay(s);
    expect(await markPaid(env, { orderId: o.orderId, sessionId: s, paymentIntent: null, via: 'webhook' })).toBe('paid');
    await runDueJobs(env);
    const sent = testMailer.sent.filter((m) => /confirmed$/.test(m.subject));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe(o.email);
    expect(sent[0]!.cc).toBeUndefined();
  });

  it('a whole amount has no decimals ($690), as formatMinor gives it', async () => {
    const o = await paid('US', 2);
    await runDueJobs(env);
    const [mail] = confirmed(o.email);
    expect(mail!.text).toContain('flow-0 · Size M  $690\n');
    expect(mail!.text).toContain('Total, ex. VAT  $1,380\n');
  });
});

describe('money checks before numbering and payment (Task 8 carry-overs from the Task 7 review)', () => {
  const kinds = (k: string) => holded.requests.filter((r: Body) => r.kind === k);
  const attentionMails = () => adminMail().filter((m) => m.subject.startsWith('Invoice needs attention'));

  it('Holded gives no payments_pending (or a malformed one) on the numbered invoice: an error that is retried, never "paid"; no payment skipped', async () => {
    quiet();
    const o = await paid();
    holded.tamper('invoice-get', (d: Body) => (d.draft ? d : { ...d, payments_pending: undefined, status: undefined }));
    await runDueJobs(env);
    let job = (await invoiceJob(o.orderId))!;
    expect(job).toMatchObject({ status: 'queued', attempts: 1, last_error: 'HoldedError' });
    expect(kinds('invoice-pay')).toHaveLength(0);
    expect(confirmed(o.email)).toHaveLength(0);
    holded.tamper('invoice-get', (d: Body) => (d.draft ? d : { ...d, payments_pending: 'n/a', status: 'pending' }));
    await runDueJobs(env, Date.now() + MIN);
    job = (await invoiceJob(o.orderId))!;
    expect(job).toMatchObject({ status: 'queued', attempts: 2, last_error: 'HoldedError' });
    expect(kinds('invoice-pay')).toHaveLength(0);
    // Holded answers properly again: the payment is recorded once, email 3 goes once.
    holded.tamper('invoice-get', null);
    await runDueJobs(env, Date.now() + 10 * MIN);
    expect((await invoiceJob(o.orderId))!.status).toBe('done');
    expect(holded.list('invoice')[0]!.payments).toHaveLength(1);
    expect(confirmed(o.email)).toHaveLength(1);
    expect(attentionMails()).toHaveLength(0);
  });

  it("the draft's total differs from the order: not approved (no number), no payment, no email 3; one attention email; the job fails at once", async () => {
    quiet();
    const o = await paid('ES', 2);
    const row = (await orderRow(o.orderId))!;
    // The order says one thing, Holded's draft another (a wrong tax key or line set-up would do this).
    await env.DB.prepare('update orders set total_minor = total_minor + 100 where id = ?').bind(o.orderId).run();
    await runDueJobs(env);
    const job = (await invoiceJob(o.orderId))!;
    expect(job).toMatchObject({ status: 'failed', attempts: 1, last_error: 'InvoiceNeedsAttention' });
    expect(kinds('invoice-create')).toHaveLength(1);
    expect(kinds('invoice-approve')).toHaveLength(0);
    expect(kinds('invoice-pay')).toHaveLength(0);
    const inv = holded.list('invoice')[0]!;
    expect(inv).toMatchObject({ draft: true, number: null, total: row.total_minor });
    expect((await orderRow(o.orderId))!).toMatchObject({ holded_invoice_id: inv.id, holded_invoice_number: null });
    await runDueJobs(env); // the attention email job
    expect(confirmed(o.email)).toHaveLength(0);
    const mails = attentionMails();
    expect(mails).toHaveLength(1);
    expect(mails[0]!.text).toContain(`The Holded draft for order #${row.number} has a different total from the order. We didn’t number it.`);
    expect(mails[0]!.text).toContain(`Order total: ${formatMinor(row.total_minor + 100, 'EUR')}. Holded total: ${formatMinor(row.total_minor, 'EUR')}.`);
    expect(mails[0]!.text).toContain('queue the job again');
    expect(mails[0]!.text).toContain('docs/launch.md, section 6, step 3');
    expect(mails[0]!.text).not.toContain('ap@acme');
    // Nothing runs it again by itself.
    await runDueJobs(env, Date.now() + 24 * 60 * MIN);
    expect(kinds('invoice-approve')).toHaveLength(0);

    // Queued again without a correction: the same stop, and a new attention email for this attempt (QA30).
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60 * MIN });
    await enqueue(env.DB, 'holded-invoice', { orderId: o.orderId }, { dedupeKey: `invoice:${o.orderId}` });
    await runDueJobs(env);
    await runDueJobs(env);
    expect(kinds('invoice-approve')).toHaveLength(0);
    expect(attentionMails()).toHaveLength(2);
    vi.useRealTimers();

    // Ros corrects it (here: the order figure) and queues the job again: numbered, paid, email 3, no further attention email.
    await env.DB.prepare('update orders set total_minor = ? where id = ?').bind(row.total_minor, o.orderId).run();
    await enqueue(env.DB, 'holded-invoice', { orderId: o.orderId }, { dedupeKey: `invoice:${o.orderId}` });
    await runDueJobs(env);
    await runDueJobs(env);
    expect((await orderRow(o.orderId))!.holded_invoice_number).toBe('F260001');
    expect(holded.list('invoice')[0]!.payments).toHaveLength(1);
    expect(confirmed(o.email)).toHaveLength(1);
    expect(kinds('invoice-create')).toHaveLength(1);
    expect(attentionMails()).toHaveLength(2);
  });

  it('backstop: an invoice already numbered with a different total stops the same way (no payment, no email 3)', async () => {
    quiet();
    const o = await paid();
    holded.failNext('invoice-pay');
    await runDueJobs(env); // numbered; the payment call failed
    expect((await orderRow(o.orderId))!.holded_invoice_number).toBe('F260001');
    await env.DB.prepare('update orders set total_minor = total_minor + 1 where id = ?').bind(o.orderId).run();
    await runDueJobs(env, Date.now() + MIN);
    expect((await invoiceJob(o.orderId))!).toMatchObject({ status: 'failed', last_error: 'InvoiceNeedsAttention' });
    expect(holded.list('invoice')[0]!.payments).toHaveLength(0);
    await runDueJobs(env, Date.now() + MIN);
    expect(confirmed(o.email)).toHaveLength(0);
    expect(attentionMails()).toHaveLength(1);
    expect(attentionMails()[0]!.text).toContain('The Holded invoice F260001 for order #');
  });

  it("'unknown' attention: once per marker; after Ros clears the marker and re-queues, a second hit emails again", async () => {
    quiet();
    const o = await paid();
    holded.failNext('invoice-create', { after: true });
    await runDueJobs(env);
    await runDueJobs(env, Date.now() + MIN); // hits the marker: fails, one email queued
    await runDueJobs(env, Date.now() + 2 * MIN);
    expect(attentionMails()).toHaveLength(1);
    // The same marker hit again (re-queued without clearing it): no second email.
    await enqueue(env.DB, 'holded-invoice', { orderId: o.orderId }, { dedupeKey: `invoice:${o.orderId}` });
    await runDueJobs(env, Date.now() + 3 * MIN);
    await runDueJobs(env, Date.now() + 4 * MIN);
    expect(attentionMails()).toHaveLength(1);
    // Ros finds nothing in Holded, clears the marker and re-queues; the answer is lost again and the next run hits the new marker.
    holded.reset();
    await env.DB.prepare('update orders set holded_invoice_started_at = null, holded_contact_id = null where id = ?').bind(o.orderId).run();
    holded.failNext('invoice-create', { after: true });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60 * MIN });
    await enqueue(env.DB, 'holded-invoice', { orderId: o.orderId }, { dedupeKey: `invoice:${o.orderId}` });
    await runDueJobs(env);
    await runDueJobs(env, Date.now() + MIN);
    await runDueJobs(env, Date.now() + 2 * MIN);
    expect(attentionMails()).toHaveLength(2);
    expect(await count("jobs where kind = 'email' and dedupe_key like ?", `email:invoice-attention:${o.orderId}:unknown:%`)).toBe(2);
  });
});
