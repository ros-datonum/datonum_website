// Plan 3, Task 11: the guarantee claim (terms §9, P29), cancelling before inputs (terms §10, P14), the admin refund (P30) and
// the refund runner (worker/lib/refund.ts). Stripe and Holded are the in-memory fakes of tests/portal/stubs.mjs.
// Money: never refunded twice (Stripe idempotency key `refund:{refundId}`, the steps recorded before the next one), never
// more than the order's total (checked under the order lock), a credit note never created twice (the marker), and a partial
// refund leaves the status where it was.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from './env';
import { call, signIn } from './helpers';
import { admin, count, deliver, paidOrder, postMultipart, putSettings, resetSettings, stripe, holded, stripeEvent, useFakes, type Body } from './orderSetup';
import { openBus, subscribe, type LiveEvent } from '../../worker/lib/bus';
import { runDueJobs } from '../../worker/lib/jobs';
import { testMailer } from '../../worker/lib/mailer';
import { requeueSql } from '../../worker/lib/emails';
import { markPaid } from '../../worker/lib/orders';
import { refundedSoFar, refundRest } from '../../worker/lib/refund';
import { REFUND_DAYS } from '../../src/config/refunds';

const DAY = 86_400_000;
const MIN = 60_000;

beforeEach(async () => {
  useFakes();
  openBus();
  testMailer.reset();
  // The database is per file: a job an earlier test left queued must not run against this test's fresh fakes.
  await env.DB.prepare("update jobs set status = 'cancelled' where status = 'queued'").run();
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await resetSettings();
});

const one = <T = Body>(q: string, ...args: unknown[]) => env.DB.prepare(q).bind(...args).first<T>();
const rows = <T = Body>(q: string, ...args: unknown[]) => env.DB.prepare(q).bind(...args).all<T>().then((r) => r.results);
const asAdmin = async (method: string, path: string, body?: unknown) => call(method, path, body, (await admin()).cookie);
const refundsOf = (orderId: string) => rows('select * from refunds where order_id = ? order by created_at, id', orderId);
/** Stripe refund calls, of one refund when given (the database is per file: an earlier test's queued job may run too). */
const stripeRefundCalls = (refundId?: string) => stripe.requests.filter((r) => r.kind === 'refund' && (!refundId || r.idempotencyKey === `refund:${refundId}`));
/** Every job due now and the retries that come due within `minutes` (the runner's backoff is 1, 5, 30, 120 minutes). */
const runJobs = async (minutes = 0) => runDueJobs(env, () => Date.now() + minutes * MIN);

/** A paid order (data_requested) with its Holded invoice and email 3 done, as the webhook and the invoice job leave it. */
async function requested(country = 'US', n = 1, o: { vat?: string; private?: string } = {}) {
  const p = await paidOrder(country, n, o);
  const pi = stripe.sessions.get(p.sid).payment_intent as string;
  expect(await markPaid(env, { orderId: p.orderId, sessionId: p.sid, paymentIntent: pi, via: 'webhook' })).toBe('paid');
  await runJobs();
  const order = (await one('select * from orders where id = ?', p.orderId))!;
  expect(order.holded_invoice_number).toBeTruthy();
  testMailer.reset();
  return { ...p, pi, total: Number(order.total_minor), net: Number(order.net_minor), number: Number(order.number) };
}

/**
 * A done order on day `day` after going live, as the admin leaves it: the M line carries the guarantee, the spend proof is
 * checked at `monthly` (minor units), and the measurement saved `saved` over the weeks (one week, 100 runs each side).
 */
async function doneOrder(o: { day?: number; monthly?: number | null; checked?: boolean | null; saved?: number; offered?: boolean; country?: string; void?: string | null; lines?: number; weeks?: number } = {}) {
  const r = await requested(o.country ?? 'US', o.lines ?? 1);
  const now = Date.now();
  const liveAt = now - (o.day ?? 91) * DAY;
  await env.DB.prepare('update order_lines set guarantee_offered = ? where order_id = ?').bind(o.offered ?? true, r.orderId).run();
  await env.DB.prepare(
    `update orders set status = 'done', inputs_received_at = ?, delivered_at = ?, live_at = ?, measure_until = ?, done_at = ?, guarantee_void = ?,
       spend_proof_checked = ?, spend_proof_monthly_minor = ? where id = ?`,
  ).bind(liveAt - 5 * DAY, liveAt - DAY, liveAt, liveAt + 7 * DAY, liveAt + 8 * DAY, o.void ?? null, o.checked === undefined ? true : o.checked,
    o.monthly === undefined ? 100_000 : o.monthly, r.orderId).run();
  const saved = o.saved ?? 14_280;
  // Week 1 costs `saved` less than the week before, at the same runs; any later week costs the same: the §9 sum is `saved`.
  const weeks = Array.from({ length: o.weeks ?? 1 }, (_, i) => ({ costMinor: i === 0 ? 1_000_000 - saved : 1_000_000, runs: 100 }));
  await env.DB.prepare('insert into measurements (order_id, week_before_minor, runs_before, weeks, entered_at) values (?, ?, ?, ?::jsonb, ?)')
    .bind(r.orderId, 1_000_000, 100, JSON.stringify(weeks), now).run();
  return r;
}

async function listen(userId: string, fn: () => Promise<void>) {
  const own: LiveEvent[] = [];
  const admins: LiveEvent[] = [];
  const offs = [
    subscribe({ userId, sessionHash: 's', isAdmin: false }, (e) => own.push(e)),
    subscribe({ userId: 'admin', sessionHash: 'a', isAdmin: true }, (e) => admins.push(e)),
  ];
  try {
    await fn();
  } finally {
    offs.forEach((off) => off());
  }
  return { own, admins };
}

/** Nothing a stream event carries may be a name, an email address or an amount. */
function idsOnly(events: LiveEvent[]) {
  for (const e of events) {
    const keys = Object.keys(e).sort();
    expect(keys.every((k) => ['type', 'orderId', 'status', 'change', 'jobId'].includes(k)), JSON.stringify(e)).toBe(true);
  }
}

/* ---------- the guarantee claim ---------- */

describe('POST /api/orders/:id/claim (terms §9, P29)', () => {
  it('eligible: the claim row, the admin email, the admin `claim_filed` event, the funnel event and the outcome; ids only on the stream', async () => {
    const o = await doneOrder();
    let res!: Response;
    const ev = await listen(o.userId, async () => {
      res = await call('POST', `/api/orders/${o.orderId}/claim`, { message: 'Volume went up in week 6.' }, o.cookie);
    });
    expect(res.status).toBe(200);
    const { claimId } = (await res.json()) as { claimId: string };
    const claim = (await one('select * from claims where id = ?', claimId))!;
    expect(claim).toMatchObject({ order_id: o.orderId, status: 'open', message: 'Volume went up in week 6.' });
    expect(ev.own).toEqual([{ type: 'order', orderId: o.orderId, status: 'done', change: 'claim' }]);
    expect(ev.admins).toContainEqual({ type: 'admin', change: 'claim_filed', orderId: o.orderId });
    idsOnly([...ev.own, ...ev.admins]);
    expect(await count("funnel_events where kind = 'claim_filed' and order_id = ?", o.orderId)).toBe(1);
    const fe = (await one<{ props: Body }>("select props from funnel_events where kind = 'claim_filed' and order_id = ?", o.orderId))!;
    expect(Object.keys(fe.props).sort()).toEqual(['currency', 'guaranteeOffered', 'l', 'lines', 'm', 'netMinor', 'orderId', 's']);
    expect((await one('select claimed from order_outcomes where order_id = ?', o.orderId))!.claimed).toBe(true);
    await runJobs();
    const mail = testMailer.sent.find((m) => m.to === 'hello@datonum.com' && /claim/i.test(m.subject))!;
    expect(mail.subject).toBe(`Guarantee claim: order #${o.number}`);
    expect(mail.text).toContain('Volume went up in week 6.');
    expect(mail.text).toContain(o.orderId);
    expect(mail.text).not.toContain('Mixed order');
    // One week entered: the email never claims the saving was checked (QA36) and names the default refund exactly.
    expect(mail.text).toContain('(sizes, spend proof, go-live, the 90 to 120 day window).');
    expect(mail.text).toContain('The weeks entered don’t cover the 90 days, so the site didn’t check the saving: check the 90 days of provider invoices.');
    expect(mail.text).toContain('without amountMinor that refunds $690, VAT included (the covered fixes)');
    // The order shows the open claim.
    const detail = (await (await call('GET', `/api/orders/${o.orderId}`, undefined, o.cookie)).json()) as Body;
    expect(detail.claim).toMatchObject({ status: 'open' });
    expect(detail).toMatchObject({ guaranteeVoid: null, spendProofChecked: true, spendProofMonthlyMinor: 100_000, savedMinor: 14_280, refundedMinor: 0 });
  });

  it('a second claim while one is open: 409 claim_open, no second row, no second email', async () => {
    const o = await doneOrder();
    expect((await call('POST', `/api/orders/${o.orderId}/claim`, {}, o.cookie)).status).toBe(200);
    const again = await call('POST', `/api/orders/${o.orderId}/claim`, { message: 'again' }, o.cookie);
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: 'claim_open' });
    expect(await count('claims where order_id = ?', o.orderId)).toBe(1);
    expect(await count("jobs where kind = 'email' and payload->>'template' = 'claim-filed'")).toBeGreaterThanOrEqual(1);
    expect(await count("jobs where kind = 'email' and payload->>'template' = 'claim-filed' and payload->>'orderId' = ?", o.orderId)).toBe(1);
  });

  it.each([
    ['too-early', { day: 89 }],
    ['window-closed', { day: 121 }],
    ['spend-unchecked', { checked: null }],
    ['spend-below', { monthly: 99_900 }],
    ['not-offered', { offered: false }],
    ['late-go-live', { void: 'late_go_live' }],
    ['saved-enough', { saved: 69_000, weeks: 13 }],
  ] as const)('ineligible (%s): 409 not_eligible with the reasons, nothing written', async (reason, setup) => {
    const o = await doneOrder(setup);
    const res = await call('POST', `/api/orders/${o.orderId}/claim`, {}, o.cookie);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'not_eligible', reasons: [reason] });
    expect(await count('claims where order_id = ?', o.orderId)).toBe(0);
    expect(await count("jobs where kind = 'email' and payload->>'template' = 'claim-filed' and payload->>'orderId' = ?", o.orderId)).toBe(0);
  });

  it('plan 4: the window is the order\'s own period: a 90-day order stays too early on day 89 after a Save to 60; a 120-day order opens on day 120 and its email says so', async () => {
    const ninety = await doneOrder({ day: 89 });
    await putSettings((s) => (s.guarantee.days = 60));
    const early = await call('POST', `/api/orders/${ninety.orderId}/claim`, {}, ninety.cookie);
    expect(early.status).toBe(409);
    expect(await early.json()).toEqual({ error: 'not_eligible', reasons: ['too-early'] });

    const long = await doneOrder({ day: 119 });
    await env.DB.prepare('update orders set guarantee_days = 120 where id = ?').bind(long.orderId).run();
    expect(await (await call('POST', `/api/orders/${long.orderId}/claim`, {}, long.cookie)).json()).toEqual({ error: 'not_eligible', reasons: ['too-early'] });
    await env.DB.prepare('update orders set live_at = live_at - 2 * 86400000 where id = ?').bind(long.orderId).run();
    expect((await call('POST', `/api/orders/${long.orderId}/claim`, {}, long.cookie)).status).toBe(200);
    await runJobs();
    const mail = testMailer.sent.find((m) => m.to === 'hello@datonum.com' && m.subject === `Guarantee claim: order #${long.number}`)!;
    expect(mail.text).toContain('(sizes, spend proof, go-live, the 120 to 150 day window).');
    expect(mail.text).toContain('The weeks entered don’t cover the 120 days, so the site didn’t check the saving: check the 120 days of provider invoices.');
  });

  it('QA34: an order of several lines is never refused on the saving (more saved than the covered price); the admin email says to check it per fix', async () => {
    const o = await doneOrder({ lines: 2, saved: 200_000 });
    expect(o.net).toBe(138_000);
    const res = await call('POST', `/api/orders/${o.orderId}/claim`, {}, o.cookie);
    expect(res.status).toBe(200);
    await runJobs();
    const mail = testMailer.sent.find((m) => m.to === 'hello@datonum.com' && m.subject === `Guarantee claim: order #${o.number}`)!;
    expect(mail.text).toContain('Mixed order: check the saving per fix.');
  });

  it('the server re-checks: an order still in data_requested is never-live; another user\'s order is 404; a long message is 400', async () => {
    const r = await requested();
    const res = await call('POST', `/api/orders/${r.orderId}/claim`, {}, r.cookie);
    expect(res.status).toBe(409);
    expect(((await res.json()) as Body).reasons).toContain('never-live');
    const o = await doneOrder();
    const other = await signIn();
    expect((await call('POST', `/api/orders/${o.orderId}/claim`, {}, other.cookie)).status).toBe(404);
    expect((await call('POST', `/api/orders/${o.orderId}/claim`, { message: 'x'.repeat(2001) }, o.cookie)).status).toBe(400);
    expect((await call('POST', `/api/orders/${o.orderId}/claim`, { message: 'x'.repeat(2000) }, o.cookie)).status).toBe(200);
  });

  it('an objected account files the claim (service data) but gets no funnel event and no outcome row', async () => {
    const o = await doneOrder();
    await env.DB.prepare('update users set analytics_objected = true where id = ?').bind(o.userId).run();
    expect((await call('POST', `/api/orders/${o.orderId}/claim`, {}, o.cookie)).status).toBe(200);
    expect(await count('claims where order_id = ?', o.orderId)).toBe(1);
    expect(await count("funnel_events where kind = 'claim_filed' and order_id = ?", o.orderId)).toBe(0);
    expect(await count('order_outcomes where order_id = ?', o.orderId)).toBe(0);
  });
});

describe('POST /api/admin/orders/:id/claim/close (QA34)', () => {
  const close = (orderId: string, body: Body) => asAdmin('POST', `/api/admin/orders/${orderId}/claim/close`, body);

  it('closes the open claim with the reason and an order_events note, no client email, the admin event; the client may file again', async () => {
    const o = await doneOrder();
    expect((await call('POST', `/api/orders/${o.orderId}/claim`, {}, o.cookie)).status).toBe(200);
    await runJobs();
    testMailer.reset();
    let res!: Response;
    const ev = await listen(o.userId, async () => {
      res = await close(o.orderId, { note: 'The prompts were changed in week 4.' });
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'rejected' });
    expect(await one('select status, close_note from claims where order_id = ?', o.orderId)).toEqual({ status: 'rejected', close_note: 'The prompts were changed in week 4.' });
    expect(await rows('select actor, from_status, to_status, note from order_events where order_id = ? and note like ?', o.orderId, 'Guarantee claim closed%'))
      .toEqual([{ actor: 'admin', from_status: 'done', to_status: 'done', note: 'Guarantee claim closed: The prompts were changed in week 4.' }]);
    expect(ev.admins).toContainEqual({ type: 'admin', change: 'order', orderId: o.orderId });
    expect(ev.own).toEqual([{ type: 'order', orderId: o.orderId, status: 'done', change: 'claim' }]);
    idsOnly([...ev.own, ...ev.admins]);
    await runJobs();
    expect(testMailer.sent.filter((m) => m.to === o.email)).toHaveLength(0);
    // The page no longer shows the request; a new claim is accepted while still eligible.
    const detail = (await (await call('GET', `/api/orders/${o.orderId}`, undefined, o.cookie)).json()) as Body;
    expect(detail.claim).toMatchObject({ status: 'rejected' });
    expect(JSON.stringify(detail)).not.toContain('prompts were changed');
    expect((await call('POST', `/api/orders/${o.orderId}/claim`, {}, o.cookie)).status).toBe(200);
    expect(await count("claims where order_id = ? and status = 'open'", o.orderId)).toBe(1);
  });

  it('no open claim: 409 no_open_claim; the note is required and at most 2,000 characters; a client gets 404', async () => {
    const o = await doneOrder();
    const none = await close(o.orderId, { note: 'x' });
    expect(none.status).toBe(409);
    expect(await none.json()).toEqual({ error: 'no_open_claim' });
    expect((await call('POST', `/api/orders/${o.orderId}/claim`, {}, o.cookie)).status).toBe(200);
    expect((await close(o.orderId, {})).status).toBe(400);
    expect((await close(o.orderId, { note: '   ' })).status).toBe(400);
    expect((await close(o.orderId, { note: 'x'.repeat(2001) })).status).toBe(400);
    expect((await call('POST', `/api/admin/orders/${o.orderId}/claim/close`, { note: 'x' }, o.cookie)).status).toBe(404);
    expect((await one('select status from claims where order_id = ?', o.orderId))!.status).toBe('open');
    expect((await close(o.orderId, { note: 'x'.repeat(2000) })).status).toBe(200);
  });
});

/* ---------- cancelling before inputs ---------- */

describe('POST /api/orders/:id/cancel (terms §10, P14)', () => {
  it('before inputs: cancelled at once, the refund row and job in the same transaction; the refund ends without changing the status', async () => {
    const o = await requested();
    let res!: Response;
    const ev = await listen(o.userId, async () => {
      res = await call('POST', `/api/orders/${o.orderId}/cancel`, {}, o.cookie);
    });
    expect(res.status).toBe(200);
    const { refundId } = (await res.json()) as { refundId: string; status: string };
    expect((await one('select status, cancelled_at from orders where id = ?', o.orderId))!.status).toBe('cancelled');
    expect(await refundsOf(o.orderId)).toMatchObject([{ id: refundId, amount_minor: o.total, reason: 'cancelled', finished_at: null }]);
    expect(await count("jobs where kind = 'refund' and payload->>'refundId' = ? and status = 'queued'", refundId)).toBe(1);
    expect(await count("order_events where order_id = ? and to_status = 'cancelled' and actor = 'client'", o.orderId)).toBe(1);
    // The inputs reminder and day-60 notice no longer apply.
    expect(await count("jobs where dedupe_key like ? and status = 'queued'", `inputs:${o.orderId}:%`)).toBe(0);
    expect(ev.own).toEqual([{ type: 'order', orderId: o.orderId, status: 'cancelled', change: 'status' }]);

    const after = await listen(o.userId, async () => {
      await runJobs();
    });
    const refund = (await one('select * from refunds where id = ?', refundId))!;
    expect(refund.stripe_refund_id).toMatch(/^re_test_/);
    expect(refund.holded_credit_note_id).toBeTruthy();
    expect(refund.finished_at).not.toBeNull();
    expect(Object.keys(refund.steps).sort()).toEqual(expect.arrayContaining(['stripe', 'creditNote', 'status', 'email']));
    expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('cancelled');
    expect(await count("order_events where order_id = ? and to_status = 'refunded'", o.orderId)).toBe(0);
    expect(stripeRefundCalls()).toHaveLength(1);
    expect(stripeRefundCalls()[0]!.idempotencyKey).toBe(`refund:${refundId}`);
    expect(stripeRefundCalls()[0]!.params).toMatchObject({ payment_intent: o.pi, amount: String(o.total) });
    expect(after.own).toContainEqual({ type: 'order', orderId: o.orderId, status: 'cancelled', change: 'refund' });
    idsOnly([...ev.own, ...after.own, ...after.admins]);
    // Email 8: the cancel copy, the credit note attached, the billing address copied.
    const mail = testMailer.sent.find((m) => m.to === o.email)!;
    expect(mail.subject).toBe(`Refund for order #${o.number} sent`);
    expect(mail.text).toContain('We’ve refunded $690 to the card you paid with. Banks usually show it within 5–10 working days.');
    expect(mail.text).toContain('You canceled the order before sending inputs, so we refunded it in full.');
    expect(mail.text).not.toContain('guarantee applied');
    expect(mail.cc).toEqual(['ap@acme.example']);
    expect(mail.attachments).toHaveLength(1);
    expect(mail.attachments![0]!.name).toMatch(/^credit-note-R26\d{4}\.pdf$/);
    expect(Buffer.from(mail.attachments![0]!.contentBase64, 'base64').toString()).toContain('fake creditnote');
    // The funnel event: the refunded amount, currency and reason only.
    const fe = (await one<{ props: Body }>("select props from funnel_events where kind = 'refunded' and order_id = ?", o.orderId))!;
    expect(fe.props).toEqual({ orderId: o.orderId, amountMinor: o.total, currency: 'USD', reason: 'cancelled' });
    expect((await one('select refunded from order_outcomes where order_id = ?', o.orderId))!.refunded).toBe(true);
  });

  it('after inputs: 409 inputs_received, nothing changes', async () => {
    const o = await requested();
    const up = await postMultipart(`/api/orders/${o.orderId}/inputs`, o.cookie, [
      { name: 'confirmNoPersonalData', data: 'true' }, { name: 'file', filename: 'in.json', data: '[{"a":1},{"a":2}]' },
    ]);
    expect(up.status).toBe(200);
    const res = await call('POST', `/api/orders/${o.orderId}/cancel`, {}, o.cookie);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'inputs_received' });
    expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('data_requested');
    expect(await refundsOf(o.orderId)).toEqual([]);
  });

  it('an upload after the cancel: 409 not_accepting_inputs (Task 8 refuses a cancelled order)', async () => {
    const o = await requested();
    expect((await call('POST', `/api/orders/${o.orderId}/cancel`, {}, o.cookie)).status).toBe(200);
    const up = await postMultipart(`/api/orders/${o.orderId}/inputs`, o.cookie, [
      { name: 'confirmNoPersonalData', data: 'true' }, { name: 'file', filename: 'in.json', data: '[{"a":1}]' },
    ]);
    expect(up.status).toBe(409);
    expect(await up.json()).toEqual({ error: 'not_accepting_inputs' });
  });

  it('not paid, already cancelled or past inputs: 409 not_cancellable; another user\'s order: 404', async () => {
    const r = await paidOrder();
    expect((await call('POST', `/api/orders/${r.orderId}/cancel`, {}, r.cookie)).status).toBe(409);
    const o = await requested();
    expect((await call('POST', `/api/orders/${o.orderId}/cancel`, {}, o.cookie)).status).toBe(200);
    const again = await call('POST', `/api/orders/${o.orderId}/cancel`, {}, o.cookie);
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: 'not_cancellable' });
    expect(await refundsOf(o.orderId)).toHaveLength(1);
    const p = await requested();
    const other = await signIn();
    expect((await call('POST', `/api/orders/${p.orderId}/cancel`, {}, other.cookie)).status).toBe(404);
  });
});

/* ---------- the admin refund ---------- */

describe('POST /api/admin/orders/:id/refund (P30)', () => {
  const refund = (orderId: string, body: Body) => asAdmin('POST', `/api/admin/orders/${orderId}/refund`, body);

  it('the default amount is what is left to refund, VAT included (Spanish IVA)', async () => {
    const o = await requested('ES');
    expect(o.total).toBe(Math.round(o.net * 1.21));
    const res = await refund(o.orderId, { reason: 'other', note: 'Goodwill' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ amountMinor: o.total });
    expect(await refundsOf(o.orderId)).toMatchObject([{ amount_minor: o.total, reason: 'other', note: 'Goodwill' }]);
    await runJobs();
    // The admin read lists it with its steps.
    const read = (await (await asAdmin('GET', `/api/admin/orders/${o.orderId}`)).json()) as Body;
    expect(read.refunds).toMatchObject([{ amountMinor: o.total, reason: 'other', note: 'Goodwill', finishedAt: expect.any(Number) }]);
    expect(read.claims).toEqual([]);
    expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('refunded');
    // The credit note: the net at the order's rate, Holded adds the 21% per line; series and the invoice it corrects named.
    const cn = holded.list('creditnote');
    expect(cn).toHaveLength(1);
    expect(cn[0]!.total).toBe(o.total);
    expect(cn[0]!.description).toContain(`order #${o.number}`);
    expect(cn[0]!.notes).toMatch(/invoice F26\d{4}/);
  });

  it('a partial refund leaves the status and writes an order_events note; amounts beyond what is left are refused; the last one refunds the order', async () => {
    const o = await requested();
    const first = await refund(o.orderId, { amountMinor: 10_000, reason: 'partial' });
    expect(first.status).toBe(200);
    await runJobs();
    expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('data_requested');
    const notes = await rows("select from_status, to_status, note, actor from order_events where order_id = ? and note like 'Partial refund%'", o.orderId);
    expect(notes).toEqual([{ from_status: 'data_requested', to_status: 'data_requested', note: 'Partial refund of $100', actor: 'system' }]);
    const mail = testMailer.sent.find((m) => m.to === o.email)!;
    expect(mail.text).toContain('We’ve refunded $100 to the card you paid with.');

    for (const amountMinor of [0, -5, 1.5, o.total - 10_000 + 1]) {
      const bad = await refund(o.orderId, { amountMinor, reason: 'partial' });
      expect(bad.status, String(amountMinor)).toBe(amountMinor > 0 && Number.isInteger(amountMinor) ? 409 : 400);
    }
    expect(await refundsOf(o.orderId)).toHaveLength(1);
    const rest = await refund(o.orderId, { reason: 'partial' });
    expect(await rest.json()).toMatchObject({ amountMinor: o.total - 10_000 });
    await runJobs();
    expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('refunded');
    expect([...stripe.refunds.values()].reduce((a, r) => a + r.amount, 0)).toBe(o.total);
    const none = await refund(o.orderId, { reason: 'other' });
    expect(none.status).toBe(409);
    expect(await none.json()).toEqual({ error: 'nothing_to_refund' });
  });

  it('a guarantee refund closes the open claim and email 8 says the guarantee applied', async () => {
    const o = await doneOrder();
    expect((await call('POST', `/api/orders/${o.orderId}/claim`, {}, o.cookie)).status).toBe(200);
    await runJobs();
    testMailer.reset();
    expect((await refund(o.orderId, { reason: 'guarantee' })).status).toBe(200);
    await runJobs();
    expect((await one('select status from claims where order_id = ?', o.orderId))!.status).toBe('refunded');
    expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('refunded');
    const mail = testMailer.sent.find((m) => m.to === o.email)!;
    expect(mail.text).toContain('The fix saved less than its price within 90 days, so the guarantee applied. You keep the fixed workflow. The corrective invoice is attached.');
    expect(mail.text).toContain('If you tell us what changed in how the workflow runs, it helps us get the next estimate closer.');
    expect(await one('select claimed, refunded from order_outcomes where order_id = ?', o.orderId)).toEqual({ claimed: true, refunded: true });
  });

  it('plan 4: email 8 for a guarantee refund names the order\'s own period', async () => {
    const o = await doneOrder({ day: 121 });
    await env.DB.prepare('update orders set guarantee_days = 120 where id = ?').bind(o.orderId).run();
    testMailer.reset();
    expect((await refund(o.orderId, { reason: 'guarantee' })).status).toBe(200);
    await runJobs();
    expect(testMailer.sent.find((m) => m.to === o.email)!.text).toContain('The fix saved less than its price within 120 days, so the guarantee applied.');
  });

  it('unpaid order: 409 not_paid; a bad reason or note: 400; a client: 404', async () => {
    const p = await paidOrder();
    expect((await refund(p.orderId, { reason: 'other' })).status).toBe(409);
    const o = await requested();
    expect((await refund(o.orderId, { reason: 'because' })).status).toBe(400);
    expect((await refund(o.orderId, { reason: 'other', note: 'x'.repeat(501) })).status).toBe(400);
    expect((await call('POST', `/api/admin/orders/${o.orderId}/refund`, { reason: 'other' }, o.cookie)).status).toBe(404);
    expect(await refundsOf(o.orderId)).toEqual([]);
  });
});

/* ---------- the runner: resuming, never twice ---------- */

describe('runRefund resumes and never refunds or credits twice', () => {
  it('refund resumes: Holded fails after the Stripe refund → no second Stripe refund on retry, the credit note on retry, one email 8 with its PDF', async () => {
    const o = await requested();
    const { refundId } = (await (await call('POST', `/api/orders/${o.orderId}/cancel`, {}, o.cookie)).json()) as { refundId: string };
    holded.failNext('invoice-get', { status: 503 });
    await runJobs();
    let row = (await one('select * from refunds where id = ?', refundId))!;
    expect(row.stripe_refund_id).toMatch(/^re_/);
    expect(row.holded_credit_note_id).toBeNull();
    expect(row.finished_at).toBeNull();
    expect(stripe.refunds.size).toBe(1);
    expect(holded.list('creditnote')).toHaveLength(0);
    await runJobs(2);
    row = (await one('select * from refunds where id = ?', refundId))!;
    expect(row.finished_at).not.toBeNull();
    expect(stripeRefundCalls()).toHaveLength(1);
    expect(stripe.refunds.size).toBe(1);
    expect(holded.list('creditnote')).toHaveLength(1);
    await runJobs(10);
    const mails = testMailer.sent.filter((m) => m.to === o.email && m.subject.startsWith('Refund for order'));
    expect(mails).toHaveLength(1);
    expect(mails[0]!.attachments!.map((a) => a.name)).toEqual([`credit-note-${holded.list('creditnote')[0]!.number}.pdf`]);
  });

  it('a lost Stripe answer: the retry finds the refund by its metadata and adopts it (one refund, no second create)', async () => {
    const o = await requested();
    const { refundId } = (await (await call('POST', `/api/orders/${o.orderId}/cancel`, {}, o.cookie)).json()) as { refundId: string };
    stripe.loseNext('refund');
    await runJobs();
    expect((await one('select stripe_refund_id from refunds where id = ?', refundId))!.stripe_refund_id).toBeNull();
    expect(stripe.refunds.size).toBe(1);
    expect([...stripe.refunds.values()][0]!.metadata).toMatchObject({ refundId, orderId: o.orderId });
    await runJobs(2);
    expect(stripeRefundCalls(refundId)).toHaveLength(1);
    expect(stripe.refunds.size).toBe(1);
    const row = (await one('select stripe_refund_id, finished_at from refunds where id = ?', refundId))!;
    expect(row.stripe_refund_id).toBe([...stripe.refunds.keys()][0]);
    expect(row.finished_at).not.toBeNull();
  });

  it('a refund of ours Stripe already has (its key long expired): adopted by metadata.refundId, never created again', async () => {
    const o = await requested();
    const { refundId } = (await (await call('POST', `/api/orders/${o.orderId}/cancel`, {}, o.cookie)).json()) as { refundId: string };
    // Another refund on the charge with someone else's metadata is not ours.
    const theirs = await stripe.refundOutside(o.pi, 100, { refundId: 'someone-else' });
    const earlier = await stripe.refundOutside(o.pi, o.total - 100, { refundId, orderId: o.orderId });
    await env.DB.prepare('update refunds set amount_minor = ? where id = ?').bind(o.total - 100, refundId).run();
    await runJobs();
    expect(stripeRefundCalls(refundId)).toHaveLength(0);
    expect(stripe.requests.filter((r) => r.kind === 'refund-list')).toHaveLength(1);
    expect((await one('select stripe_refund_id from refunds where id = ?', refundId))!.stripe_refund_id).toBe(earlier.id);
    expect(earlier.id).not.toBe(theirs.id);
    expect(stripe.refunds.size).toBe(2);
  });

  it('a credit note posted whose answer was lost: the marker stops the job at once with the attention email; never a second credit note', async () => {
    const o = await requested();
    const { refundId } = (await (await call('POST', `/api/orders/${o.orderId}/cancel`, {}, o.cookie)).json()) as { refundId: string };
    holded.failNext('creditnote-create', { status: 500, after: true });
    await runJobs();
    expect(holded.list('creditnote')).toHaveLength(1);
    await runJobs(2);
    expect(holded.list('creditnote')).toHaveLength(1);
    const job = (await one("select status, last_error from jobs where kind = 'refund' and payload->>'refundId' = ?", refundId))!;
    expect(job).toEqual({ status: 'failed', last_error: 'RefundNeedsAttention' });
    await runJobs();
    const notice = testMailer.sent.filter((m) => m.to === 'hello@datonum.com' && m.subject === `Refund needs attention: order #${o.number}`);
    expect(notice).toHaveLength(1);
    expect(notice[0]!.text).toContain(refundId);
    // The money went back; the client gets no email 8 until a person finishes the credit note.
    expect(stripe.refunds.size).toBe(1);
    expect(testMailer.sent.filter((m) => m.to === o.email)).toHaveLength(0);
  });

  it('final fix 1: the credit-note draft\'s total is off by 0.01: never approved, the draft id kept, the admins told; a re-run posts no second draft', async () => {
    const o = await requested();
    const { refundId } = (await (await call('POST', `/api/orders/${o.orderId}/cancel`, {}, o.cookie)).json()) as { refundId: string };
    holded.tamper('creditnote-get', (j: Body) => ({ ...j, total: Math.round(j.total * 100 + 1) / 100 }));
    await runJobs();
    const [draft] = holded.list('creditnote');
    expect(holded.list('creditnote')).toHaveLength(1);
    expect(draft!.draft).toBe(true);
    expect(holded.requests.filter((r) => r.kind === 'creditnote-approve')).toHaveLength(0);
    let row = (await one('select * from refunds where id = ?', refundId))!;
    expect(row.holded_credit_note_id).toBe(draft!.id);
    expect(row.steps.creditNote).toBeUndefined();
    expect(row.finished_at).toBeNull();
    const job = (await one("select status, last_error from jobs where kind = 'refund' and payload->>'refundId' = ?", refundId))!;
    expect(job).toEqual({ status: 'failed', last_error: 'RefundNeedsAttention' });
    expect(await count("jobs where kind = 'email' and payload->>'template' = 'refund-attention' and payload->>'reason' = 'credit-total' and payload->>'refundId' = ?", refundId)).toBe(1);
    await runJobs();
    const notices = () => testMailer.sent.filter((m) => m.to === 'hello@datonum.com' && m.subject === `Refund needs attention: order #${o.number}`);
    expect(notices()).toHaveLength(1);
    expect(notices()[0]!.text).toContain('total');
    expect(notices()[0]!.text).toContain(refundId);
    expect(testMailer.sent.filter((m) => m.to === o.email)).toHaveLength(0);
    // A person re-queues it with the draft still wrong: no second draft, still not approved, told again.
    await new Promise((r) => setTimeout(r, 2));
    await env.DB.exec(requeueSql(`refund:${refundId}`));
    await runJobs();
    await runJobs();
    expect(holded.list('creditnote')).toHaveLength(1);
    expect(holded.requests.filter((r) => r.kind === 'creditnote-create')).toHaveLength(1);
    expect(holded.requests.filter((r) => r.kind === 'creditnote-approve')).toHaveLength(0);
    expect(notices()).toHaveLength(2);
    // Corrected in Holded: the re-run approves that same draft and finishes.
    holded.tamper('creditnote-get', null);
    await env.DB.exec(requeueSql(`refund:${refundId}`));
    await runJobs();
    row = (await one('select * from refunds where id = ?', refundId))!;
    expect(holded.list('creditnote')).toHaveLength(1);
    expect(holded.list('creditnote')[0]!.draft).toBe(false);
    expect(row.finished_at).not.toBeNull();
  });

  it('Holded refuses the credit note (4xx): nothing was created, the marker is cleared and the retry creates it', async () => {
    const o = await requested();
    const { refundId } = (await (await call('POST', `/api/orders/${o.orderId}/cancel`, {}, o.cookie)).json()) as { refundId: string };
    holded.failNext('creditnote-create', { status: 422 });
    await runJobs();
    await runJobs(2);
    expect(holded.list('creditnote')).toHaveLength(1);
    expect((await one('select finished_at from refunds where id = ?', refundId))!.finished_at).not.toBeNull();
  });

  it('approving the credit note fails: its id is kept and the retry approves the same one', async () => {
    const o = await requested();
    const { refundId } = (await (await call('POST', `/api/orders/${o.orderId}/cancel`, {}, o.cookie)).json()) as { refundId: string };
    holded.failNext('creditnote-approve', { status: 500 });
    await runJobs();
    expect((await one('select holded_credit_note_id from refunds where id = ?', refundId))!.holded_credit_note_id).toBeTruthy();
    await runJobs(2);
    expect(holded.list('creditnote')).toHaveLength(1);
    expect(holded.list('creditnote')[0]!.draft).toBe(false);
    expect((await one('select finished_at from refunds where id = ?', refundId))!.finished_at).not.toBeNull();
  });

  it('Stripe refuses the refund for good: the row is marked failed (not counted against the total) with the attention email; nothing else runs', async () => {
    const o = await requested();
    await stripe.refundOutside(o.pi, o.total);
    const { refundId } = (await (await asAdmin('POST', `/api/admin/orders/${o.orderId}/refund`, { reason: 'other' })).json()) as { refundId: string };
    await runJobs();
    const row = (await one('select * from refunds where id = ?', refundId))!;
    expect(row.steps.failed).toBeTruthy();
    expect(row.stripe_refund_id).toBeNull();
    expect(holded.list('creditnote')).toHaveLength(0);
    expect((await one("select status from jobs where kind = 'refund' and payload->>'refundId' = ?", refundId))!.status).toBe('failed');
    await runJobs();
    expect(testMailer.sent.some((m) => m.to === 'hello@datonum.com' && m.subject === `Refund needs attention: order #${o.number}`)).toBe(true);
    // A failed row frees its amount: a new refund for the remaining total is accepted.
    expect((await asAdmin('POST', `/api/admin/orders/${o.orderId}/refund`, { reason: 'other' })).status).toBe(200);
  });

  it('a refund job run twice (at-least-once delivery) changes nothing the second time', async () => {
    const o = await requested();
    const { refundId } = (await (await call('POST', `/api/orders/${o.orderId}/cancel`, {}, o.cookie)).json()) as { refundId: string };
    await runJobs();
    const { runRefund } = await import('../../worker/lib/refund');
    await runRefund(env, refundId);
    expect(stripeRefundCalls(refundId)).toHaveLength(1);
    expect(holded.list('creditnote')).toHaveLength(1);
    expect(await count("jobs where kind = 'email' and payload->>'template' = 'refund-sent' and payload->>'refundId' = ?", refundId)).toBe(1);
    expect(await count("funnel_events where kind = 'refunded' and order_id = ?", o.orderId)).toBe(1);
  });
});

/* ---------- fix round 1: one guarantee refund per order, guarantee amounts, credit-note lines (QA35, QA36) ---------- */

/** A done S+L order, paid $1,380 (the Stripe session's total): S line $199 with the guarantee, L line $1,181 without. */
async function sPlusL() {
  const o = await doneOrder({ lines: 2, monthly: 30_000 });
  const ids = (await rows<{ id: number }>('select id from order_lines where order_id = ? order by id', o.orderId)).map((l) => l.id);
  // The minimum spend frozen with each size at creation (plan 4, W3) changes with it.
  await env.DB.prepare("update order_lines set size = 'S', unit_minor = 19900, amount_minor = 19900, guarantee_offered = true, guarantee_min_minor = 30000 where id = ?").bind(ids[0]).run();
  await env.DB.prepare("update order_lines set size = 'L', unit_minor = 118100, amount_minor = 118100, guarantee_offered = false, guarantee_min_minor = null where id = ?").bind(ids[1]).run();
  return o;
}

describe('QA36: one guarantee refund per order, and the guarantee amount', () => {
  it('S+L: the claim email names the S fix\'s amount; { reason: guarantee } refunds exactly that, credits the S line; the order stays done and no second claim is possible', async () => {
    const o = await sPlusL();
    expect((await call('POST', `/api/orders/${o.orderId}/claim`, {}, o.cookie)).status).toBe(200);
    await runJobs();
    const claimMail = testMailer.sent.find((m) => m.subject === `Guarantee claim: order #${o.number}`)!;
    expect(claimMail.text).toContain('without amountMinor that refunds $199, VAT included (the covered fixes)');
    expect(claimMail.text).toContain('Mixed order: check the saving per fix.');

    const res = await asAdmin('POST', `/api/admin/orders/${o.orderId}/refund`, { reason: 'guarantee' });
    expect(await res.json()).toMatchObject({ amountMinor: 19_900 });
    await runJobs();
    expect([...stripe.refunds.values()].map((r) => r.amount)).toEqual([19_900]);
    expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('done');
    const [cn] = holded.list('creditnote');
    expect(cn!.raw.items).toEqual([{ name: 'Workflow fix · Size S', description: null, units: 1, price: '199.00', taxes: [] }]);
    expect(cn!.total).toBe(19_900);

    // The card offers nothing again, and the server refuses a second claim.
    const detail = (await (await call('GET', `/api/orders/${o.orderId}`, undefined, o.cookie)).json()) as Body;
    expect(detail).toMatchObject({ guaranteeRefunded: true, claim: { status: 'refunded' } });
    const again = await call('POST', `/api/orders/${o.orderId}/claim`, {}, o.cookie);
    expect(again.status).toBe(409);
    expect(((await again.json()) as Body).reasons).toEqual(['already-refunded']);
  });

  it('a guarantee refund row under way (no claim) already counts; a failed one does not', async () => {
    const o = await doneOrder();
    const { refundId } = (await (await asAdmin('POST', `/api/admin/orders/${o.orderId}/refund`, { reason: 'guarantee', amountMinor: 100 })).json()) as { refundId: string };
    const res = await call('POST', `/api/orders/${o.orderId}/claim`, {}, o.cookie);
    expect(((await res.json()) as Body).reasons).toEqual(['already-refunded']);
    await env.DB.prepare(`update refunds set steps = '{"failed":{"at":1,"why":"stripe-refused"}}'::jsonb where id = ?`).bind(refundId).run();
    expect((await call('POST', `/api/orders/${o.orderId}/claim`, {}, o.cookie)).status).toBe(200);
  });

  it('a guarantee refund with no covered line needs the amount: 400 amount_required', async () => {
    const o = await doneOrder({ checked: null });
    const res = await asAdmin('POST', `/api/admin/orders/${o.orderId}/refund`, { reason: 'guarantee' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'amount_required' });
  });

  it('the saving counts the first 13 weeks only (§9\'s 90 days): a saving in week 14 does not refuse the claim', async () => {
    const o = await doneOrder({ weeks: 13, saved: 0 });
    const weeks = [...Array.from({ length: 13 }, () => ({ costMinor: 1_000_000, runs: 100 })), { costMinor: 0, runs: 100 }];
    await env.DB.prepare('update measurements set weeks = ?::jsonb where order_id = ?').bind(JSON.stringify(weeks), o.orderId).run();
    const detail = (await (await call('GET', `/api/orders/${o.orderId}`, undefined, o.cookie)).json()) as Body;
    expect(detail).toMatchObject({ savedMinor: 0, measuredWeeks: 14 });
    expect((await call('POST', `/api/orders/${o.orderId}/claim`, {}, o.cookie)).status).toBe(200);
  });

  it('the claim email never says $0: with no covered fix left (the proof changed since), no default amount, "Enter the amount by hand"', async () => {
    const o = await doneOrder();
    expect((await call('POST', `/api/orders/${o.orderId}/claim`, {}, o.cookie)).status).toBe(200);
    await env.DB.prepare('update orders set spend_proof_checked = null where id = ?').bind(o.orderId).run();
    await runJobs();
    const mail = testMailer.sent.find((m) => m.subject === `Guarantee claim: order #${o.number}`)!;
    expect(mail.text).toContain('Enter the amount by hand');
    expect(mail.text).not.toContain('without amountMinor that refunds');
    expect(mail.text).not.toMatch(/\$0(?![.\d])/);
  });

  it('13 weeks entered: the saving is checked, and the email says so (no invoices line)', async () => {
    const o = await doneOrder({ weeks: 13 });
    expect((await call('POST', `/api/orders/${o.orderId}/claim`, {}, o.cookie)).status).toBe(200);
    await runJobs();
    const mail = testMailer.sent.find((m) => m.subject === `Guarantee claim: order #${o.number}`)!;
    expect(mail.text).toContain('(sizes, spend proof, go-live, the 90 to 120 day window, the saving below the price).');
    expect(mail.text).toContain('over 13 weeks entered');
    expect(mail.text).not.toContain('don’t cover the 90 days');
  });

  it('an admin measurement entry tells the owner\'s page (the claim panel depends on it)', async () => {
    const o = await doneOrder();
    const ev = await listen(o.userId, async () => {
      expect((await asAdmin('POST', `/api/admin/orders/${o.orderId}/measurement`, { weekBeforeMinor: 8410, runsBefore: 100, weeks: [{ costMinor: 3160, runs: 100 }] })).status).toBe(200);
    });
    expect(ev.own).toEqual([{ type: 'order', orderId: o.orderId, status: 'done', change: 'measurement' }]);
  });
});

describe('QA35: the credit note\'s lines', () => {
  it('a full refund of a multi-line ES order mirrors the invoice: the same nets and per-line tax, the exact total', async () => {
    const o = await requested('ES', 2);
    expect((await call('POST', `/api/orders/${o.orderId}/cancel`, {}, o.cookie)).status).toBe(200);
    await runJobs();
    const [cn] = holded.list('creditnote');
    const [inv] = holded.list('invoice');
    expect(cn!.raw.items).toEqual(inv!.raw.items);
    expect(cn!.total).toBe(o.total);
    expect(cn!.total).toBe(inv!.total);
  });

  it('a partial refund no net reaches (ES, $100): the net below and a 0.01 Rounding line without tax; the total is the refund', async () => {
    const o = await requested('ES');
    expect((await asAdmin('POST', `/api/admin/orders/${o.orderId}/refund`, { reason: 'partial', amountMinor: 10_000 })).status).toBe(200);
    await runJobs();
    const [cn] = holded.list('creditnote');
    expect(cn!.raw.items).toEqual([
      { name: `Refund · order #${o.number}`, description: null, units: 1, price: '82.64', taxes: ['s_iva_21'] },
      { name: 'Rounding', description: null, units: 1, price: '0.01', taxes: [] },
    ]);
    expect(cn!.total).toBe(10_000);
    // The rest of the total after it: one line of the amount, the total again exact.
    expect((await asAdmin('POST', `/api/admin/orders/${o.orderId}/refund`, { reason: 'other' })).status).toBe(200);
    await runJobs();
    expect(holded.list('creditnote')[1]!.total).toBe(o.total - 10_000);
    expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('refunded');
  });
});

describe('plan 3b, Task 6: the withdrawal refund (reason `withdrawal`)', () => {
  /** A private person withdrew after sending inputs: the order is cancelled and nothing was refunded yet. */
  async function withdrawnAfterInputs() {
    const o = await requested('ES', 1, { private: 'Ana López' });
    const up = await postMultipart(`/api/orders/${o.orderId}/inputs`, o.cookie, [
      { name: 'confirmNoPersonalData', data: 'true' }, { name: 'file', filename: 'in.json', data: '[{"a":1},{"a":2}]' },
    ]);
    expect(up.status).toBe(200);
    expect((await asAdmin('POST', `/api/admin/orders/${o.orderId}/status`, { to: 'in_progress' })).status).toBe(200);
    expect((await call('POST', `/api/orders/${o.orderId}/withdraw`, undefined, o.cookie)).status).toBe(200);
    await runJobs();
    testMailer.reset();
    return o;
  }

  it('the admin must give the amount: no amount is 400 amount_required, nothing queued', async () => {
    const o = await withdrawnAfterInputs();
    const res = await asAdmin('POST', `/api/admin/orders/${o.orderId}/refund`, { reason: 'withdrawal' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'amount_required' });
    expect(await refundsOf(o.orderId)).toEqual([]);
  });

  it('with an amount: a partial credit note of that amount, the order stays cancelled, email 8 gives the withdrawal reason', async () => {
    const o = await withdrawnAfterInputs();
    const res = await asAdmin('POST', `/api/admin/orders/${o.orderId}/refund`, { reason: 'withdrawal', amountMinor: 30_000 });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ amountMinor: 30_000 });
    await runJobs();
    const [cn] = holded.list('creditnote');
    expect(cn!.total).toBe(30_000);
    expect(cn!.raw.items[0]).toMatchObject({ name: `Refund · order #${o.number}` });
    expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('cancelled');
    expect(await count("order_events where order_id = ? and note = 'Partial refund of €300'", o.orderId)).toBe(1);
    const mail = testMailer.sent.find((m) => m.to === o.email)!;
    expect(mail.text).toContain('We’ve refunded €300 to the card you paid with.');
    expect(mail.text).toContain('You withdrew from the order, so we refunded the amount above. The corrective invoice is attached.');
    const fe = (await one<{ props: Body }>("select props from funnel_events where kind = 'refunded' and order_id = ?", o.orderId))!;
    expect(fe.props).toMatchObject({ amountMinor: 30_000, reason: 'withdrawal' });
  });
});

describe('fix round 1: the minors', () => {
  it('the credit note waits for the invoice: on the last attempt the admins are told once (the money is back, how to re-queue)', async () => {
    const o = await requested();
    const { refundId } = (await (await call('POST', `/api/orders/${o.orderId}/cancel`, {}, o.cookie)).json()) as { refundId: string };
    await env.DB.prepare('update orders set holded_invoice_id = null, holded_invoice_number = null where id = ?').bind(o.orderId).run();
    for (const m of [0, 2, 8, 40, 170]) await runJobs(m);
    const job = (await one("select status, attempts, last_error from jobs where kind = 'refund' and payload->>'refundId' = ?", refundId))!;
    expect(job).toEqual({ status: 'failed', attempts: 5, last_error: 'RefundNeedsAttention' });
    await runJobs(171);
    const notices = () => testMailer.sent.filter((m) => m.to === 'hello@datonum.com' && m.subject === `Refund needs attention: order #${o.number}`);
    expect(notices()).toHaveLength(1);
    expect(notices()[0]!.text).toContain('went through Stripe, so the money is back with the client');
    expect(notices()[0]!.text).toContain(`dedupe_key = 'refund:${refundId}'`);
    // The re-queue it gives wakes the runner (no polling): the same query as docs/launch.md, section 6, step 3.
    expect(notices()[0]!.text).toContain("select pg_notify('jobs', id::text) from j;");
    expect(testMailer.sent.some((m) => /job/i.test(m.subject) && m.to === 'hello@datonum.com' && m !== notices()[0])).toBe(false);
    expect(stripe.refunds.size).toBe(1);
    // A person re-queues it while the invoice is still missing: it stops again, and says so again (one email per stop).
    await new Promise((r) => setTimeout(r, 2));
    await env.DB.prepare("update jobs set status = 'queued', run_at = ?, attempts = 5, locked_until = null where dedupe_key = ? and status = 'failed'").bind(Date.now(), `refund:${refundId}`).run();
    await runJobs(172);
    expect(notices()).toHaveLength(2);
  });

  it('the re-queue SQL in the attention emails (and docs/launch.md) puts the newest failed job back as queued, once', async () => {
    const key = `refund:requeue-${Date.now()}`;
    for (let i = 0; i < 2; i++) {
      await env.DB.prepare("insert into jobs (kind, payload, dedupe_key, status, run_at, attempts, last_error, created_at) values ('refund', '{}', ?, 'failed', 0, 5, 'RefundNeedsAttention', 0)").bind(key).run();
    }
    await env.DB.exec(requeueSql(key));
    expect(await env.DB.prepare('select status, attempts, last_error from jobs where dedupe_key = ? order by id').bind(key).all().then((r) => r.results)).toEqual([
      { status: 'failed', attempts: 5, last_error: 'RefundNeedsAttention' },
      { status: 'queued', attempts: 0, last_error: null },
    ]);
    // Run again while one is queued: nothing more is queued (no second live job under the key).
    await env.DB.exec(requeueSql(key));
    expect(await env.DB.prepare("select count(*) as n from jobs where dedupe_key = ? and status = 'queued'").bind(key).first<{ n: number }>()).toEqual({ n: 1 });
    await env.DB.prepare('delete from jobs where dedupe_key = ?').bind(key).run();
  });

  it('a dashboard refund while a refund of ours has no Stripe id yet: logged with ids only', async () => {
    const o = await requested();
    const { refundId } = (await (await asAdmin('POST', `/api/admin/orders/${o.orderId}/refund`, { reason: 'partial', amountMinor: 10_000 })).json()) as { refundId: string };
    await stripe.refundOutside(o.pi, 5_000);
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await deliver(stripeEvent('charge.refunded', stripe.charge(o.pi)))).status).toBe(200);
    expect(spy).toHaveBeenCalledWith(`stripe charge ch_${o.pi.slice(3)} refunded while refund ${refundId} of order ${o.orderId} has no Stripe refund id yet`);
  });
});

/* ---------- charge.refunded ---------- */

describe('charge.refunded (Stripe webhook)', () => {
  it('for a refund we started: a no-op (the event is recorded, no notice, nothing moves)', async () => {
    const o = await requested();
    expect((await call('POST', `/api/orders/${o.orderId}/cancel`, {}, o.cookie)).status).toBe(200);
    await runJobs();
    testMailer.reset();
    const ev = stripeEvent('charge.refunded', stripe.charge(o.pi));
    const res = await deliver(ev);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    expect(await count('stripe_events where id = ?', ev.id)).toBe(1);
    await runJobs();
    expect(testMailer.sent).toHaveLength(0);
    expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('cancelled');
    expect(await refundsOf(o.orderId)).toHaveLength(1);
  });

  it('a refund made in the Stripe dashboard: the admin event and an attention email naming it; the status is left to a person', async () => {
    const o = await requested();
    await stripe.refundOutside(o.pi, 5_000);
    const ev = stripeEvent('charge.refunded', stripe.charge(o.pi));
    let res!: Response;
    const seen = await listen(o.userId, async () => {
      res = await deliver(ev);
    });
    expect(res.status).toBe(200);
    expect(seen.admins).toContainEqual({ type: 'admin', change: 'order', orderId: o.orderId });
    expect(seen.own).toEqual([]);
    await runJobs();
    const mail = testMailer.sent.find((m) => m.to === 'hello@datonum.com')!;
    expect(mail.subject).toBe(`Refund made in Stripe: order #${o.number}`);
    expect(mail.text).toContain('$50');
    expect(mail.text).toContain(`ch_${o.pi.slice(3)}`);
    expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('data_requested');
    // Redelivery: the same event once.
    expect(await (await deliver(ev)).json()).toEqual({ duplicate: true });
    await runJobs();
    expect(testMailer.sent.filter((m) => m.to === 'hello@datonum.com')).toHaveLength(1);
  });
});

/* ---------- final fix 7: a refund Stripe accepted, then reports failed ---------- */

describe('refund.updated / charge.refund.updated with status failed (Stripe webhook)', () => {
  it('marks the refund row failed (it no longer counts), leaves the order status, emails the admins once; idempotent per event', async () => {
    const o = await requested();
    const { refundId } = (await (await asAdmin('POST', `/api/admin/orders/${o.orderId}/refund`, { reason: 'partial', amountMinor: 10_000 })).json()) as { refundId: string };
    await runJobs();
    const row = (await one('select * from refunds where id = ?', refundId))!;
    expect(row.finished_at).not.toBeNull();
    testMailer.reset();
    const re = { ...stripe.refunds.get(row.stripe_refund_id)!, status: 'failed', failure_reason: 'expired_or_canceled_card' };
    const ev = stripeEvent('refund.updated', re);
    let res!: Response;
    const seen = await listen(o.userId, async () => {
      res = await deliver(ev);
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    expect(await count('stripe_events where id = ?', ev.id)).toBe(1);
    expect((await one('select order_id from stripe_events where id = ?', ev.id))!.order_id).toBe(o.orderId);
    const after = (await one('select * from refunds where id = ?', refundId))!;
    expect(after.steps.failed).toMatchObject({ why: 'stripe-failed' });
    expect(after.stripe_refund_id).toBe(row.stripe_refund_id);
    expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('data_requested');
    expect(seen.admins).toContainEqual({ type: 'admin', change: 'order', orderId: o.orderId });
    idsOnly([...seen.own, ...seen.admins]);
    await runJobs();
    const notices = () => testMailer.sent.filter((m) => m.to === 'hello@datonum.com' && m.subject === `Refund needs attention: order #${o.number}`);
    expect(notices()).toHaveLength(1);
    expect(notices()[0]!.text).toContain('failed after it was accepted');
    expect(notices()[0]!.text).toContain(refundId);
    // The failed amount no longer counts against the order's total.
    expect(await refundedSoFar(env.DB, o.orderId)).toBe(0);
    // The same event again, and the same failure under the other event types: nothing more.
    expect(await (await deliver(ev)).json()).toEqual({ duplicate: true });
    for (const type of ['refund.failed', 'charge.refund.updated']) expect((await deliver(stripeEvent(type, re))).status).toBe(200);
    await runJobs();
    expect(notices()).toHaveLength(1);
  });

  it('a refund still under way when Stripe reports it failed: the job stops, no credit note; a pending or succeeded update changes nothing', async () => {
    const o = await requested();
    const { refundId } = (await (await call('POST', `/api/orders/${o.orderId}/cancel`, {}, o.cookie)).json()) as { refundId: string };
    holded.failNext('invoice-get', { status: 503 });
    await runJobs();
    const row = (await one('select * from refunds where id = ?', refundId))!;
    const re = stripe.refunds.get(row.stripe_refund_id)!;
    expect((await deliver(stripeEvent('refund.updated', { ...re, status: 'pending' }))).status).toBe(200);
    expect((await one('select steps from refunds where id = ?', refundId))!.steps.failed).toBeUndefined();
    expect((await deliver(stripeEvent('charge.refund.updated', { ...re, status: 'failed' }))).status).toBe(200);
    await runJobs(2);
    expect(holded.list('creditnote')).toHaveLength(0);
    expect((await one('select steps, finished_at from refunds where id = ?', refundId))).toMatchObject({ steps: { failed: { why: 'stripe-failed' } }, finished_at: null });
    // The client canceled: the order stays canceled.
    expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('cancelled');
    // A refund Stripe reports failed that is not ours (made in the dashboard): recorded, and the admins are told (plan 3b,
    // Task 9: C2); nothing else changes.
    re.status = 'failed';
    const theirs = await stripe.refundOutside(o.pi, 100);
    expect(theirs.id).toMatch(/^re_/);
    testMailer.reset();
    const ev = stripeEvent('refund.updated', { ...theirs, status: 'failed' });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await deliver(ev)).status).toBe(200);
    expect(await count('stripe_events where id = ?', ev.id)).toBe(1);
    await runJobs();
    expect(testMailer.sent.map((m) => m.subject)).toEqual([`Failed refund matches no refund of ours: ${theirs.id}`]);
    expect((await one('select steps from refunds where id = ?', refundId))!.steps.failed).toMatchObject({ why: 'stripe-failed' });
  });
});

/* ---------- plan 3b, Task 9: no second credit note after a failed refund (C1, C3) ---------- */

describe('plan 3b, Task 9: a refund Stripe fails after its credit note', () => {
  const refund = (orderId: string, body: Body) => asAdmin('POST', `/api/admin/orders/${orderId}/refund`, body);
  const retry = (refundId: string) => asAdmin('POST', `/api/admin/refunds/${refundId}/retry`, {});
  const creditPosts = () => holded.requests.filter((r) => r.kind === 'creditnote-create');
  const clientRefundMails = (email: string) => testMailer.sent.filter((m) => m.to === email && m.subject.startsWith('Refund for order'));

  /** Stripe reports the refund failed (the card closed): the fake stops counting it, and refund.updated is delivered. */
  async function stripeFails(refundId: string) {
    const id = (await one<{ stripe_refund_id: string }>('select stripe_refund_id from refunds where id = ?', refundId))!.stripe_refund_id;
    const re = stripe.refunds.get(id)!;
    re.status = 'failed';
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await deliver(stripeEvent('refund.updated', { ...re, failure_reason: 'expired_or_canceled_card' }))).status).toBe(200);
  }

  /** Runs `fn` once, right after the next Holded call of `kind` has answered: the runner is between two of its statements. */
  function afterHolded(kind: string, fn: () => Promise<void>) {
    const base = env.OUTBOUND.fetch;
    let done = false;
    env.OUTBOUND = {
      ...env.OUTBOUND,
      fetch: async (input, init) => {
        const res = await base(input, init);
        const url = String(input instanceof Request ? input.url : input);
        if (!done && url.startsWith('https://api.holded.com/') && holded.requests.at(-1)?.kind === kind) {
          done = true;
          await fn();
        }
        return res;
      },
    };
  }

  /** A full refund whose credit note was approved, then Stripe failed it before the status step (C3 stops the rest). */
  async function failedAfterCreditNote() {
    const o = await requested();
    const { refundId } = (await (await refund(o.orderId, { reason: 'other' })).json()) as { refundId: string };
    afterHolded('creditnote-approve', () => stripeFails(refundId));
    await runJobs();
    const row = (await one('select * from refunds where id = ?', refundId))!;
    expect(row.steps.creditNote).toBeTruthy();
    expect(row.steps.failed).toMatchObject({ why: 'stripe-failed' });
    return { ...o, refundId, creditNote: row.steps.creditNote as { id: string; number: string } };
  }

  it('no second credit note: POST /orders/:id/refund refuses while a failed refund holds a credit note; newCreditNote: true overrides', async () => {
    const o = await failedAfterCreditNote();
    const res = await refund(o.orderId, { reason: 'other' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'failed_refund_has_credit_note', refundId: o.refundId });
    expect((await refund(o.orderId, { reason: 'other', newCreditNote: 'yes' })).status).toBe(400);
    expect((await refund(o.orderId, { reason: 'other', newCreditNote: false })).status).toBe(400);
    expect(await refundsOf(o.orderId)).toHaveLength(1);
    const fresh = await refund(o.orderId, { reason: 'other', newCreditNote: true });
    expect(fresh.status).toBe(200);
    expect(await fresh.json()).toMatchObject({ amountMinor: o.total });
    expect(await refundsOf(o.orderId)).toHaveLength(2);
  });

  it('the attention email names the retry route and the credit note, never the order refund route', async () => {
    const o = await failedAfterCreditNote();
    await runJobs();
    const notices = testMailer.sent.filter((m) => m.to === 'hello@datonum.com' && m.subject === `Refund needs attention: order #${o.number}`);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.text).toContain(`A credit note ${o.creditNote.number} was already issued for this refund.`);
    expect(notices[0]!.text).toContain(`POST /api/admin/refunds/${o.refundId}/retry`);
    expect(notices[0]!.text).not.toContain('refund again from the admin API');
  });

  it('retry reuses the credit note: a new Stripe refund, no second credit note, email 8 with the same one, the order refunded; once only', async () => {
    const o = await failedAfterCreditNote();
    expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('data_requested');
    expect(clientRefundMails(o.email)).toHaveLength(0);
    const res = await retry(o.refundId);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { refundId: string; amountMinor: number };
    expect(body).toEqual({ refundId: expect.any(String), amountMinor: o.total });
    expect(body.refundId).not.toBe(o.refundId);
    const [first, second] = await refundsOf(o.orderId);
    expect(first!.steps.retriedBy).toBe(body.refundId);
    expect(second).toMatchObject({
      id: body.refundId, amount_minor: o.total, reason: 'other', note: `Retry of ${o.refundId}`, holded_credit_note_id: first!.holded_credit_note_id,
      steps: { creditNote: o.creditNote, creditReusedFrom: o.refundId },
    });
    await runJobs();
    await runJobs();
    expect(stripeRefundCalls(body.refundId)).toHaveLength(1);
    expect(stripeRefundCalls(body.refundId)[0]!.idempotencyKey).toBe(`refund:${body.refundId}`);
    expect(creditPosts()).toHaveLength(1);
    expect(holded.list('creditnote')).toHaveLength(1);
    const after = (await one('select * from refunds where id = ?', body.refundId))!;
    expect(after.stripe_refund_id).toMatch(/^re_/);
    expect(after.finished_at).not.toBeNull();
    const mails = clientRefundMails(o.email);
    expect(mails).toHaveLength(1);
    expect(mails[0]!.attachments!.map((a) => a.name)).toEqual([`credit-note-${o.creditNote.number}.pdf`]);
    expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('refunded');
    expect(await refundedSoFar(env.DB, o.orderId)).toBe(o.total);
    // QB11: the failed row never reached step 4, so the retry is the client's only email 8 and the only `refunded` event.
    expect(await count("funnel_events where kind = 'refunded' and order_id = ?", o.orderId)).toBe(1);
    // Once only; the new row is not failed; an unknown id is 404.
    const again = await retry(o.refundId);
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: 'already_retried' });
    const live = await retry(body.refundId);
    expect(live.status).toBe(409);
    expect(await live.json()).toEqual({ error: 'not_failed' });
    expect((await retry('nope')).status).toBe(404);
    // A retried failure no longer blocks a new refund (nothing is left, so that one is refused on the amount).
    expect(await (await refund(o.orderId, { reason: 'other' })).json()).toEqual({ error: 'nothing_to_refund' });
  });

  it('QB11: a retry of a refund whose email 8 already went out sends no second email 8 and no second `refunded` event', async () => {
    const o = await requested();
    const { refundId } = (await (await refund(o.orderId, { reason: 'other' })).json()) as { refundId: string };
    await runJobs();
    await runJobs();
    expect(clientRefundMails(o.email)).toHaveLength(1);
    expect(await count("funnel_events where kind = 'refunded' and order_id = ?", o.orderId)).toBe(1);
    await stripeFails(refundId);
    const { refundId: next } = (await (await retry(refundId)).json()) as { refundId: string };
    expect((await one('select steps from refunds where id = ?', next))!.steps.emailedBy).toBe(refundId);
    await runJobs();
    await runJobs();
    const done = (await one('select * from refunds where id = ?', next))!;
    expect(done.stripe_refund_id).toMatch(/^re_/);
    expect(done.finished_at).not.toBeNull();
    expect(stripeRefundCalls(next)).toHaveLength(1);
    expect(creditPosts()).toHaveLength(1);
    expect(clientRefundMails(o.email)).toHaveLength(1);
    expect(await count("jobs where kind = 'email' and payload->>'template' = 'refund-sent' and payload->>'refundId' = ?", next)).toBe(0);
    expect(await count("funnel_events where kind = 'refunded' and order_id = ?", o.orderId)).toBe(1);
    expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('refunded');
    // The retry fails too and is retried again: the chain still remembers the email that went out.
    await stripeFails(next);
    const { refundId: third } = (await (await retry(next)).json()) as { refundId: string };
    expect((await one('select steps from refunds where id = ?', third))!.steps.emailedBy).toBe(refundId);
  });

  it('a retry that would pass the total is refused: 409 exceeds_remaining, nothing written', async () => {
    const o = await failedAfterCreditNote();
    expect((await refund(o.orderId, { reason: 'partial', amountMinor: 10_000, newCreditNote: true })).status).toBe(200);
    const res = await retry(o.refundId);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'exceeds_remaining' });
    expect(await refundsOf(o.orderId)).toHaveLength(2);
    expect((await one('select steps from refunds where id = ?', o.refundId))!.steps.retriedBy).toBeUndefined();
  });

  it('retry of a draft-only failure approves the draft (never posts a second one)', async () => {
    const o = await requested();
    const { refundId } = (await (await refund(o.orderId, { reason: 'other' })).json()) as { refundId: string };
    holded.failNext('creditnote-approve', { status: 500 });
    await runJobs();
    const row = (await one('select * from refunds where id = ?', refundId))!;
    expect(row.holded_credit_note_id).toBeTruthy();
    expect(row.steps.creditNote).toBeUndefined();
    await stripeFails(refundId);
    // The job's retry finds the row failed and stops; the draft stays a draft.
    await runJobs(2);
    expect(holded.list('creditnote')[0]!.draft).toBe(true);
    expect((await refund(o.orderId, { reason: 'other' })).status).toBe(409);
    const res = await retry(refundId);
    expect(res.status).toBe(200);
    const { refundId: next } = (await res.json()) as { refundId: string };
    const copied = (await one('select * from refunds where id = ?', next))!;
    expect(copied.holded_credit_note_id).toBe(row.holded_credit_note_id);
    expect(copied.steps).toEqual({ creditReusedFrom: refundId });
    await runJobs();
    await runJobs();
    expect(creditPosts()).toHaveLength(1);
    expect(holded.list('creditnote')).toHaveLength(1);
    expect(holded.list('creditnote')[0]!.draft).toBe(false);
    const done = (await one('select * from refunds where id = ?', next))!;
    expect(done.steps.creditNote).toMatchObject({ id: row.holded_credit_note_id, number: holded.list('creditnote')[0]!.number });
    expect(done.finished_at).not.toBeNull();
    expect(clientRefundMails(o.email)).toHaveLength(1);
    expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('refunded');
  });

  it('a failure whose credit note may exist (posted, no id saved): the retry keeps the marker and stops for a person, never posts again', async () => {
    const o = await requested();
    const { refundId } = (await (await refund(o.orderId, { reason: 'other' })).json()) as { refundId: string };
    holded.failNext('creditnote-create', { status: 500, after: true });
    await runJobs();
    const row = (await one('select * from refunds where id = ?', refundId))!;
    expect(row.holded_credit_note_id).toBeNull();
    expect(row.steps.creditStartedAt).toEqual(expect.any(Number));
    await stripeFails(refundId);
    // QB10: the credit note may exist, so the order refund route refuses as for one that does, and the email says so.
    const refused = await refund(o.orderId, { reason: 'other' });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'failed_refund_has_credit_note', refundId });
    await runJobs();
    const notice = testMailer.sent.find((m) => m.to === 'hello@datonum.com' && m.text.includes('failed after it was accepted'))!;
    expect(notice.text).toContain('A credit note may already exist in Holded for this refund');
    expect(notice.text).toContain(`POST /api/admin/refunds/${refundId}/retry, which never posts a second credit note.`);
    const { refundId: next } = (await (await retry(refundId)).json()) as { refundId: string };
    expect((await one('select steps from refunds where id = ?', next))!.steps).toEqual({ creditStartedAt: row.steps.creditStartedAt, creditReusedFrom: refundId });
    await runJobs();
    await runJobs();
    expect(creditPosts()).toHaveLength(1);
    expect(stripeRefundCalls(next)).toHaveLength(1);
    expect(await count("jobs where kind = 'email' and payload->>'template' = 'refund-attention' and payload->>'reason' = 'credit-note' and payload->>'refundId' = ?", next)).toBe(1);
  });

  it('C3: failed after the credit note: the status and email steps do nothing (no transition, no note, no funnel event, no email 8)', async () => {
    const o = await failedAfterCreditNote();
    await runJobs(2);
    const row = (await one('select * from refunds where id = ?', o.refundId))!;
    expect(row.steps.status).toBeUndefined();
    expect(row.steps.email).toBeUndefined();
    expect(row.finished_at).toBeNull();
    expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('data_requested');
    expect(await count("order_events where order_id = ? and note like 'Partial refund%'", o.orderId)).toBe(0);
    expect(await count("funnel_events where kind = 'refunded' and order_id = ?", o.orderId)).toBe(0);
    expect(await count("jobs where kind = 'email' and payload->>'template' = 'refund-sent' and payload->>'refundId' = ?", o.refundId)).toBe(0);
    expect(clientRefundMails(o.email)).toHaveLength(0);
    // The job ended (a person was told by the webhook's email), it is not retried.
    expect((await one("select status from jobs where kind = 'refund' and payload->>'refundId' = ?", o.refundId))!.status).toBe('done');
  });

  it('C3: failed once the credit-note step has started, before the post: the marker is cleared and nothing is posted', async () => {
    const o = await requested();
    const { refundId } = (await (await refund(o.orderId, { reason: 'other' })).json()) as { refundId: string };
    // The failure lands after the invoice is read, before the marker is checked again and the credit note posted.
    afterHolded('invoice-get', () => stripeFails(refundId));
    await runJobs();
    await runJobs(2);
    expect(creditPosts()).toHaveLength(0);
    expect(holded.list('creditnote')).toHaveLength(0);
    const row = (await one('select * from refunds where id = ?', refundId))!;
    expect(row.steps.failed).toMatchObject({ why: 'stripe-failed' });
    expect(row.steps.creditStartedAt).toBeUndefined();
    expect(row.holded_credit_note_id).toBeNull();
    expect(row.finished_at).toBeNull();
    // Nothing holds a credit note: a new refund is accepted without newCreditNote.
    expect((await refund(o.orderId, { reason: 'other' })).status).toBe(200);
  });
});

/* ---------- plan 3b final fix wave, QB15: cancel and withdrawal after a failed refund that holds a credit note ---------- */

describe('QB15: the client\'s cancel or withdrawal after a failed refund with a credit note', () => {
  const refund = (orderId: string, body: Body) => asAdmin('POST', `/api/admin/orders/${orderId}/refund`, body);
  const creditPosts = () => holded.requests.filter((r) => r.kind === 'creditnote-create');

  async function stripeFails(refundId: string) {
    const id = (await one<{ stripe_refund_id: string }>('select stripe_refund_id from refunds where id = ?', refundId))!.stripe_refund_id;
    const re = stripe.refunds.get(id)!;
    re.status = 'failed';
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await deliver(stripeEvent('refund.updated', { ...re, failure_reason: 'expired_or_canceled_card' }))).status).toBe(200);
  }

  /** Sum of the order's refunds that went through Stripe and did not fail, and of its credit notes in Holded. */
  async function money(orderId: string) {
    const r = await one<{ n: string | number }>("select coalesce(sum(amount_minor), 0) as n from refunds where order_id = ? and stripe_refund_id is not null and steps->'failed' is null", orderId);
    const credited = holded.list('creditnote').reduce((t: number, c: Body) => t + Number(c.total), 0);
    return { refunded: Number(r!.n), credited };
  }

  for (const via of ['cancel', 'withdraw'] as const) {
    it(`${via}: the failed partial refund is retried with its credit note, the rest gets one new credit note; refunded and credited = total`, async () => {
      const o = await requested('ES', 1, { private: 'Ana López' });
      const { refundId } = (await (await refund(o.orderId, { reason: 'partial', amountMinor: 10_000 })).json()) as { refundId: string };
      await runJobs();
      await runJobs();
      const first = (await one('select * from refunds where id = ?', refundId))!;
      expect(first.steps.creditNote).toBeTruthy();
      await stripeFails(refundId);
      await runJobs();
      expect(creditPosts()).toHaveLength(1);

      const res = await call('POST', `/api/orders/${o.orderId}/${via}`, via === 'cancel' ? {} : undefined, o.cookie);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { status: string; refundId: string };
      expect(body.status).toBe('cancelled');
      const all = await refundsOf(o.orderId);
      expect(all).toHaveLength(3);
      expect(all[0]!.steps.retriedBy).toBe(all[1]!.id);
      expect(all[1]).toMatchObject({ amount_minor: 10_000, reason: 'partial', note: `Retry of ${refundId}`, holded_credit_note_id: first.holded_credit_note_id });
      expect(all[2]).toMatchObject({ id: body.refundId, amount_minor: o.total - 10_000, reason: via === 'cancel' ? 'cancelled' : 'withdrawal' });

      await runJobs();
      await runJobs();
      // Exactly one credit note posted after the failure: the rest's, with amount lines.
      expect(creditPosts()).toHaveLength(2);
      expect(holded.list('creditnote')).toHaveLength(2);
      expect(holded.list('creditnote')[1]!.total).toBe(o.total - 10_000);
      expect(await money(o.orderId)).toEqual({ refunded: o.total, credited: o.total });
      expect(await refundedSoFar(env.DB, o.orderId)).toBe(o.total);
      for (const r of all.slice(1)) expect((await one('select finished_at from refunds where id = ?', r.id))!.finished_at).not.toBeNull();
      expect((await one('select status from orders where id = ?', o.orderId))!.status).toBe('cancelled');
      if (via === 'withdraw') {
        // The failed refund gave nothing back: the acknowledgement says the full amount.
        const ack = testMailer.sent.find((m) => m.subject === `We received your withdrawal from order #${o.number}`)!;
        expect(ack.text).toContain('are refunding the full amount');
      }
    });
  }

  // D1 (plan 3b rulings): a held failed refund larger than what is left no longer stops the loop.
  it('D1: refundRest skips a held failed refund that is larger than what is left, retries a later smaller one, and ends', { timeout: 2_000 }, async () => {
    const o = await requested();
    const at = Date.now() - 10_000;
    const insert = (kind: string, amount: number, n: number, steps: Body, cn: string | null) => env.DB.prepare(
      'insert into refunds (id, order_id, amount_minor, reason, note, steps, holded_credit_note_id, stripe_refund_id, created_at) values (?, ?, ?, ?, ?, ?::jsonb, ?, ?, ?)',
    ).bind(`d1-${kind}`, o.orderId, amount, 'partial', null, JSON.stringify(steps), cn, `re_d1_${kind}`, at + n).run();
    const failed = { failed: { at, why: 'stripe-failed' } };
    await insert('big', 8_000, 1, failed, 'cn-big');
    await insert('small', 3_000, 2, failed, 'cn-small');
    await insert('paid', o.total - 5_000, 3, {}, null);
    const order = (await one('select id, total_minor from orders where id = ?', o.orderId))!;
    const res = await env.DB.tx((db) => refundRest(db, { id: order.id, totalMinor: Number(order.total_minor) }, 'cancelled'));
    expect(res).toMatchObject({ earlierMinor: o.total - 5_000, leftMinor: 5_000 });
    const all = await refundsOf(o.orderId);
    expect(all).toHaveLength(5);
    // The oversized one is left for a person; the small one was refunded again with its credit note.
    expect(all.find((r) => r.id === 'd1-big')!.steps.retriedBy).toBeUndefined();
    const retry = all.find((r) => r.note === 'Retry of d1-small')!;
    expect(retry).toMatchObject({ amount_minor: 3_000, holded_credit_note_id: 'cn-small' });
    expect(all.find((r) => r.id === 'd1-small')!.steps.retriedBy).toBe(retry.id);
    // The remainder (5,000 - 3,000) is one new refund.
    const rest = all.find((r) => r.id === res.refundId)!;
    expect(rest).toMatchObject({ amount_minor: 2_000, reason: 'cancelled' });
  });

  it('cancel after a failure whose credit note may exist (marker, no id): the retry keeps the marker and stops for a person; the rest is credited once', async () => {
    const o = await requested();
    const { refundId } = (await (await refund(o.orderId, { reason: 'partial', amountMinor: 10_000 })).json()) as { refundId: string };
    holded.failNext('creditnote-create', { status: 500, after: true });
    await runJobs();
    const row = (await one('select * from refunds where id = ?', refundId))!;
    expect(row.holded_credit_note_id).toBeNull();
    expect(row.steps.creditStartedAt).toEqual(expect.any(Number));
    await stripeFails(refundId);
    await runJobs();
    const posted = creditPosts().length;
    expect((await call('POST', `/api/orders/${o.orderId}/cancel`, {}, o.cookie)).status).toBe(200);
    const all = await refundsOf(o.orderId);
    expect(all).toHaveLength(3);
    expect(all[1]!.steps).toEqual({ creditStartedAt: row.steps.creditStartedAt, creditReusedFrom: refundId });
    expect(all[2]).toMatchObject({ amount_minor: o.total - 10_000, reason: 'cancelled' });
    await runJobs();
    await runJobs();
    expect(creditPosts()).toHaveLength(posted + 1);
    expect(await count("jobs where kind = 'email' and payload->>'template' = 'refund-attention' and payload->>'reason' = 'credit-note' and payload->>'refundId' = ?", all[1]!.id)).toBe(1);
  });
});

/* ---------- the return page on a cancelled or refunded order (Task 6 carry-over) ---------- */

describe('confirm-payment on an order that was cancelled or refunded', () => {
  it('answers the real state, never "paid"', async () => {
    const o = await requested();
    expect((await call('POST', `/api/orders/${o.orderId}/cancel`, {}, o.cookie)).status).toBe(200);
    const res = await call('POST', `/api/orders/${o.orderId}/confirm-payment`, { sessionId: o.sid }, o.cookie);
    expect(await res.json()).toEqual({ status: 'cancelled' });
    const r = await requested();
    expect((await asAdmin('POST', `/api/admin/orders/${r.orderId}/refund`, { reason: 'other' })).status).toBe(200);
    await runJobs();
    const res2 = await call('POST', `/api/orders/${r.orderId}/confirm-payment`, { sessionId: r.sid }, r.cookie);
    expect(await res2.json()).toEqual({ status: 'refunded' });
  });
});

it('REFUND_DAYS is the board’s "[5] working days"', () => {
  expect(REFUND_DAYS).toBe(5);
});
