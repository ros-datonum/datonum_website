// Plan 3, Task 7: POST /api/stripe/webhook. Signature-checked on the raw body, mounted before loadUser and exempt from the
// Origin check only; the stripe_events row is written in the transaction of its effect (P3); a paid session that is not
// the order's current one alerts the admin (P4). Stripe and Holded are the fakes from tests/portal/stubs.mjs.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from './env';
import { call } from './helpers';
import {
  account, completed, count, deliver, holded, orderRow, paidOrder, startCheckout, stripe, stripeEvent, useFakes, withOrder, type Body,
} from './orderSetup';
import { openBus, subscribe, type LiveEvent } from '../../worker/lib/bus';
import { registerJob, runDueJobs } from '../../worker/lib/jobs';
import { markPaid } from '../../worker/lib/orders';
import { testMailer } from '../../worker/lib/mailer';
import '../../worker/lib/invoiceJob';
import '../../worker/lib/orderEmails';
import { runEmailJob } from '../../worker/lib/emailJob';
import { runHoldedInvoice } from '../../worker/lib/invoiceJob';
import { signStripePayload } from '../portal/stubs.mjs';

beforeEach(async () => {
  useFakes();
  openBus();
  testMailer.reset();
  // Jobs queued by earlier tests would run here too.
  await env.DB.exec('delete from jobs');
  // Other test files replace these handlers; this one runs the real ones.
  registerJob('holded-invoice', runHoldedInvoice);
  registerJob('email', runEmailJob);
});
afterEach(() => vi.restoreAllMocks());

const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);
const stripeEvents = (id: string) => count('stripe_events where id = ?', id);
const paidTransitions = (orderId: string) => count("order_events where order_id = ? and to_status = 'paid'", orderId);
const invoiceJobs = (orderId: string) => count("jobs where kind = 'holded-invoice' and payload->>'orderId' = ?", orderId);
const confirmed = (email: string) => testMailer.sent.filter((m) => m.to === email && /^Order #\d+ confirmed$/.test(m.subject));
const adminMail = () => testMailer.sent.filter((m) => m.to === 'hello@datonum.com');

/** Listens as the order's owner and as an admin while `fn` runs. */
async function listen(userId: string, fn: () => Promise<void>): Promise<{ user: LiveEvent[]; admin: LiveEvent[] }> {
  const user: LiveEvent[] = [];
  const admin: LiveEvent[] = [];
  const offU = subscribe({ userId, sessionHash: 'u', isAdmin: false }, (e) => user.push(e));
  const offA = subscribe({ userId: 'admin-user', sessionHash: 'a', isAdmin: true }, (e) => admin.push(e));
  try {
    await fn();
  } finally {
    offU();
    offA();
  }
  return { user, admin };
}

describe('webhook raw body', () => {
  it('a valid signature on the exact bytes is accepted; the same event re-serialized with other whitespace fails it (400, nothing written)', async () => {
    const o = await paidOrder();
    const ev = completed(o.sid);
    const pretty = JSON.stringify(ev, null, 2);
    const res = await deliver(ev, { body: pretty });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'bad_signature' });
    expect(await stripeEvents(ev.id)).toBe(0);
    expect((await orderRow(o.orderId))!.status).toBe('pending_payment');
    // Signed over the pretty bytes themselves, the same event is fine: the check is on the raw body, not re-parsed JSON.
    const ok = await deliver(ev, { body: pretty, signature: signStripePayload(pretty, env.STRIPE_WEBHOOK_SECRET) });
    expect(ok.status).toBe(200);
    expect((await orderRow(o.orderId))!.status).toBe('data_requested');
  });

  it('a bad signature, another secret, an old timestamp or no signature: 400 and no stripe_events row', async () => {
    const o = await paidOrder();
    const ev = completed(o.sid);
    const payload = JSON.stringify(ev);
    const cases = [
      { signature: 't=1,v1=deadbeef' },
      { secret: 'whsec_other' },
      { signature: signStripePayload(payload, env.STRIPE_WEBHOOK_SECRET, Math.floor(Date.now() / 1000) - 301) },
      { signature: null },
    ];
    for (const c of cases) {
      const res = await deliver(ev, c);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'bad_signature' });
    }
    expect(await stripeEvents(ev.id)).toBe(0);
    expect(await count('stripe_events where order_id = ?', o.orderId)).toBe(0);
    expect((await orderRow(o.orderId))!.status).toBe('pending_payment');
  });

  it('503 unavailable while STRIPE_WEBHOOK_SECRET or STRIPE_SECRET_KEY is missing; nothing is written', async () => {
    const o = await paidOrder();
    const ev = completed(o.sid);
    env.STRIPE_WEBHOOK_SECRET = '';
    expect((await deliver(ev, { secret: 'whsec_x' })).status).toBe(503);
    env.STRIPE_WEBHOOK_SECRET = 'whsec_test_webhook';
    env.STRIPE_SECRET_KEY = '';
    expect((await deliver(ev)).status).toBe(503);
    expect(await stripeEvents(ev.id)).toBe(0);
  });
});

describe('Origin check and session', () => {
  it('no Origin header (and a cross-site one) reaches the signature check, not 403; a cross-site POST to /api/orders is still 403', async () => {
    const ev = stripeEvent('checkout.session.expired', { id: 'cs_x' });
    const none = await deliver(ev, { signature: 't=1,v1=00' });
    expect(none.status).toBe(400);
    expect(await none.json()).toEqual({ error: 'bad_signature' });
    const cross = await deliver(ev, { signature: 't=1,v1=00', headers: { origin: 'https://evil.example' } });
    expect(cross.status).toBe(400);
    const a = await account();
    const orders = await fetchCross('/api/orders', a.cookie);
    expect(orders.status).toBe(403);
    expect(await orders.json()).toEqual({ error: 'forbidden_origin' });
    // Only the exact webhook path is exempt.
    expect((await fetchCross('/api/stripe/webhooks', a.cookie)).status).toBe(403);
    expect((await fetchCross('/api/stripe/webhook/x', a.cookie)).status).toBe(403);
  });

  it('a session cookie is ignored: the webhook never loads a user (mounted before loadUser)', async () => {
    const o = await paidOrder();
    const ev = completed(o.sid);
    const payload = JSON.stringify(ev);
    const { call: raw } = await import('./env');
    const res = await raw('/api/stripe/webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stripe-signature': signStripePayload(payload, env.STRIPE_WEBHOOK_SECRET), cookie: 'sid=garbage' },
      body: payload,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toBeNull();
  });
});

async function fetchCross(path: string, cookie: string) {
  const { call: raw } = await import('./env');
  return raw(path, { method: 'POST', headers: { origin: 'https://evil.example', cookie, 'content-type': 'application/json' }, body: '{}' });
}

describe('webhook is idempotent', () => {
  it('checkout.session.completed marks the order paid and goes straight to data_requested; the same event again is { duplicate: true }', async () => {
    const o = await paidOrder();
    const ev = completed(o.sid);
    const seen = await listen(o.userId, async () => {
      const res = await deliver(ev);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ received: true });
      const again = await deliver(ev);
      expect(again.status).toBe(200);
      expect(await again.json()).toEqual({ duplicate: true });
    });
    const row = (await orderRow(o.orderId))!;
    expect(row).toMatchObject({ status: 'data_requested', stripe_payment_intent: `pi_${o.sid.slice(3)}` });
    const events = await env.DB.prepare('select from_status as f, to_status as t, actor from order_events where order_id = ? order by at, id').bind(o.orderId).all<Body>();
    expect(events.results.map((e) => `${e.f}>${e.t}:${e.actor}`)).toEqual(['null>pending_payment:client', 'pending_payment>paid:stripe', 'paid>data_requested:system']);
    expect(await env.DB.prepare('select type, order_id as o from stripe_events where id = ?').bind(ev.id).first<Body>()).toEqual({ type: 'checkout.session.completed', o: o.orderId });
    expect(await paidTransitions(o.orderId)).toBe(1);
    expect(await invoiceJobs(o.orderId)).toBe(1);
    expect(await env.DB.prepare('select via from paid_sessions where session_id = ?').bind(o.sid).first('via')).toBe('webhook');
    expect(seen.user).toEqual([{ type: 'order', orderId: o.orderId, status: 'data_requested', change: 'status' }]);
    expect(seen.admin).toEqual([{ type: 'admin', change: 'order_paid', orderId: o.orderId }]);

    // The invoice job and email 3, once.
    await runDueJobs(env);
    expect(confirmed(o.email)).toHaveLength(1);
    expect(holded.list('invoice')).toHaveLength(1);
    await deliver(ev);
    await deliver(completed(o.sid)); // a new event id for the same session (Stripe re-sending as a new event)
    await runDueJobs(env);
    expect(confirmed(o.email)).toHaveLength(1);
    expect(holded.list('invoice')).toHaveLength(1);
    expect(await paidTransitions(o.orderId)).toBe(1);
    expect(await invoiceJobs(o.orderId)).toBe(1);
    expect(adminMail()).toHaveLength(0);
  });

  it('the completed event after the return page already confirmed: 200, no second transition, no alert; one invoice job, one email 3', async () => {
    const o = await paidOrder();
    const res = await call('POST', `/api/orders/${o.orderId}/confirm-payment`, { sessionId: o.sid }, o.cookie);
    expect(await res.json()).toEqual({ status: 'paid' });
    const ev = completed(o.sid);
    const seen = await listen(o.userId, async () => {
      const w = await deliver(ev);
      expect(w.status).toBe(200);
      expect(await w.json()).toEqual({ received: true });
    });
    expect(seen.admin).toEqual([]);
    expect(seen.user).toEqual([]);
    expect(await stripeEvents(ev.id)).toBe(1);
    expect(await paidTransitions(o.orderId)).toBe(1);
    expect(await invoiceJobs(o.orderId)).toBe(1);
    await runDueJobs(env);
    expect(confirmed(o.email)).toHaveLength(1);
    expect(adminMail()).toHaveLength(0);
  });
});

describe('order received for a private person (plan 3b, QB4: art. 8(7)(b))', () => {
  const receivedJobs = (orderId: string) => count("jobs where kind = 'email' and dedupe_key = ?", `email:order-received:${orderId}`);
  const received = (email: string) => testMailer.sent.filter((m) => m.to === email && /^We received your order #\d+$/.test(m.subject));

  it('queued in markPaid\'s transaction (its failure rolls the payment back) and sent with Holded down; a redelivery or a new event id adds none', async () => {
    const o = await paidOrder('ES', 1, { private: 'Ana López' });
    const ev = completed(o.sid);
    // The email's job insert fails: the whole payment rolls back with it (one transaction), and Stripe would redeliver.
    await env.DB.exec(`create or replace function fail_received() returns trigger language plpgsql as $$
      begin if new.payload->>'template' = 'order-received' then raise exception 'boom'; end if; return new; end $$;
      create trigger fail_received before insert on jobs for each row execute function fail_received();`);
    quiet();
    try {
      expect((await deliver(ev)).status).toBe(500);
    } finally {
      await env.DB.exec('drop trigger fail_received on jobs; drop function fail_received();');
    }
    expect((await orderRow(o.orderId))!.status).toBe('pending_payment');
    expect(await stripeEvents(ev.id)).toBe(0);
    expect(await receivedJobs(o.orderId)).toBe(0);

    // Holded down: the invoice job cannot run, the order-received email still goes.
    env.HOLDED_API_KEY = '';
    expect(await (await deliver(ev)).json()).toEqual({ received: true });
    expect(await receivedJobs(o.orderId)).toBe(1);
    await runDueJobs(env);
    const row = (await orderRow(o.orderId))!;
    const [mail] = received(o.email);
    expect(mail!.subject).toBe(`We received your order #${row.number}`);
    expect(mail!.text).toContain('Thanks for your order.');
    expect(mail!.text).toContain('You can withdraw from this order until ');
    expect(mail!.text).toContain('Your invoice follows in a separate email.');
    expect(mail!.tags).toEqual(['order-received']);
    expect(confirmed(o.email)).toHaveLength(0);
    expect(holded.list('invoice')).toHaveLength(0);

    await deliver(ev);
    await deliver(completed(o.sid));
    await runDueJobs(env);
    expect(await receivedJobs(o.orderId)).toBe(1);
    expect(received(o.email)).toHaveLength(1);
  });

  it('a business order gets none', async () => {
    const o = await paidOrder('ES');
    expect((await deliver(completed(o.sid))).status).toBe(200);
    await runDueJobs(env);
    expect(await receivedJobs(o.orderId)).toBe(0);
    expect(received(o.email)).toHaveLength(0);
    expect(confirmed(o.email)).toHaveLength(1);
  });
});

describe('handler failure is retried', () => {
  it('markPaid throwing → 500 and no stripe_events row; the redelivery succeeds', async () => {
    const o = await paidOrder();
    const ev = completed(o.sid);
    await env.DB.exec(`create or replace function fail_order_event() returns trigger language plpgsql as $$ begin raise exception 'boom'; end $$;
      create trigger fail_order_event before insert on order_events for each row execute function fail_order_event();`);
    const errors = quiet();
    try {
      const res = await deliver(ev);
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'server_error' });
    } finally {
      await env.DB.exec('drop trigger fail_order_event on order_events; drop function fail_order_event();');
    }
    expect(await stripeEvents(ev.id)).toBe(0);
    expect((await orderRow(o.orderId))!.status).toBe('pending_payment');
    // Logged without the event body or any client data.
    for (const line of errors.mock.calls.flat().map(String)) expect(line).not.toContain('ap@acme');
    const again = await deliver(ev);
    expect(again.status).toBe(200);
    expect((await orderRow(o.orderId))!.status).toBe('data_requested');
    expect(await stripeEvents(ev.id)).toBe(1);
  });

  it('a completed session with payment_status unpaid: no transition (the event is recorded)', async () => {
    const o = await withOrder();
    const sid = await startCheckout(o.cookie, o.orderId);
    stripe.set(sid, { status: 'complete', payment_status: 'unpaid' });
    const ev = completed(sid);
    const res = await deliver(ev);
    expect(res.status).toBe(200);
    expect((await orderRow(o.orderId))!.status).toBe('pending_payment');
    expect(await stripeEvents(ev.id)).toBe(1);
    expect(await count('paid_sessions where session_id = ?', sid)).toBe(0);
    expect(await invoiceJobs(o.orderId)).toBe(0);
  });
});

describe('other paid session alerts', () => {
  // Each alert also logs one line (ids only).
  beforeEach(() => void quiet());
  it('a paid session that is not the order\'s current one: no transition, one admin event, one admin email naming the order and session', async () => {
    const o = await withOrder();
    const first = await startCheckout(o.cookie, o.orderId);
    const second = await startCheckout(o.cookie, o.orderId); // expires the first: the second is current
    expect(second).not.toBe(first);
    // The customer paid on the first page anyway (Stripe completed it just before the expiry).
    stripe.set(first, { status: 'complete', payment_status: 'paid', payment_intent: 'pi_first' });
    const ev = completed(first);
    const seen = await listen(o.userId, async () => {
      expect((await deliver(ev)).status).toBe(200);
      expect(await (await deliver(ev)).json()).toEqual({ duplicate: true });
    });
    expect((await orderRow(o.orderId))!.status).toBe('pending_payment');
    expect(await paidTransitions(o.orderId)).toBe(0);
    expect(await stripeEvents(ev.id)).toBe(1);
    expect(seen.admin).toEqual([{ type: 'admin', change: 'other_paid_session', orderId: o.orderId }]);
    expect(seen.user).toEqual([]);
    await runDueJobs(env);
    const mails = adminMail();
    expect(mails).toHaveLength(1);
    const number = (await orderRow(o.orderId))!.number as number;
    expect(mails[0]!.subject).toBe(`Extra payment on order #${number}`);
    expect(mails[0]!.text).toContain(first);
    expect(mails[0]!.text).toContain(o.orderId);
    expect(mails[0]!.text).not.toContain('ap@acme');
    expect(confirmed(o.email)).toHaveLength(0);
  });

  it('a second paid session for an order already paid: no transition, one admin event and email; the first payment is untouched', async () => {
    const o = await paidOrder();
    expect((await deliver(completed(o.sid))).status).toBe(200);
    const before = (await orderRow(o.orderId))!;
    // Another paid session naming the same order (a second tab that paid before the first was expired, say).
    const other = { ...stripe.sessions.get(o.sid), id: 'cs_test_second', payment_intent: 'pi_second' };
    const seen = await listen(o.userId, async () => {
      expect((await deliver(stripeEvent('checkout.session.completed', other))).status).toBe(200);
    });
    expect(seen.admin).toEqual([{ type: 'admin', change: 'other_paid_session', orderId: o.orderId }]);
    const after = (await orderRow(o.orderId))!;
    expect(after).toMatchObject({ status: before.status, paid_at: before.paid_at, stripe_payment_intent: before.stripe_payment_intent });
    expect(await paidTransitions(o.orderId)).toBe(1);
    await runDueJobs(env);
    expect(adminMail().filter((m) => m.subject.startsWith('Extra payment'))).toHaveLength(1);
    expect(adminMail().find((m) => m.subject.startsWith('Extra payment'))!.text).toContain('cs_test_second');
  });

  it("the order's current session paid after the order moved on (markPaid not_pending): one admin alert, nothing moves", async () => {
    const o = await paidOrder();
    await env.DB.prepare("update orders set status = 'cancelled' where id = ?").bind(o.orderId).run();
    const seen = await listen(o.userId, async () => {
      expect((await deliver(completed(o.sid))).status).toBe(200);
    });
    expect(seen.admin).toEqual([{ type: 'admin', change: 'other_paid_session', orderId: o.orderId }]);
    expect((await orderRow(o.orderId))!.status).toBe('cancelled');
    expect(await invoiceJobs(o.orderId)).toBe(0);
    await runDueJobs(env);
    expect(adminMail()).toHaveLength(1);
  });

  it('the order moves between the webhook\'s read and the lock: the alert is queued with the event row, once, even if the code after markPaid fails (QA26)', async () => {
    const o = await paidOrder();
    // Cancel the order right after the webhook has read it (still pending_payment), before markPaid takes the lock.
    let moved = false;
    let txAfter = 0;
    const db = new Proxy(env.DB, {
      get(t, k) {
        // After the move, the first transaction (markPaid's) runs; any later one fails: the code after markPaid breaks.
        if (k === 'tx') return (fn: (d: unknown) => unknown) => {
          if (moved && txAfter++ >= 1) throw new Error('boom');
          return t.tx(fn as never);
        };
        if (k === 'prepare') {
          return (sql: string) => {
            const st = t.prepare(sql);
            if (moved || !/^select .* from orders where id = \?$/s.test(sql.trim())) return st;
            return new Proxy(st, {
              get(st2, k2) {
                if (k2 === 'bind') return (...a: unknown[]) => {
                  const b = st2.bind(...a);
                  return new Proxy(b, {
                    get(b2, k3) {
                      if (k3 === 'first') return async () => {
                        const r = await b2.first();
                        moved = true;
                        await t.prepare("update orders set status = 'cancelled' where id = ?").bind(o.orderId).run();
                        return r;
                      };
                      const v = Reflect.get(b2, k3);
                      return typeof v === 'function' ? v.bind(b2) : v;
                    },
                  });
                };
                const v = Reflect.get(st2, k2);
                return typeof v === 'function' ? v.bind(st2) : v;
              },
            });
          };
        }
        const v = Reflect.get(t, k);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    const { handleStripeWebhook } = await import('../../worker/routes/stripe');
    const ev = completed(o.sid);
    const payload = JSON.stringify(ev);
    const sig = signStripePayload(payload, env.STRIPE_WEBHOOK_SECRET);
    // Any transaction after markPaid's fails: the delivery errors (500), Stripe would redeliver.
    const answer = await handleStripeWebhook({ ...env, DB: db as typeof env.DB }, payload, sig).catch((e: Error) => e);
    // The first delivery is answered 200: markPaid committed the event row and the alert, nothing after it runs a transaction.
    expect(answer).toEqual({ status: 200, body: { received: true } });
    expect(moved).toBe(true);
    expect((await orderRow(o.orderId))!.status).toBe('cancelled');
    expect(await stripeEvents(ev.id)).toBe(1);
    const alerts = () => count("jobs where kind = 'email' and payload->>'template' = 'other-paid-session' and payload->>'orderId' = ?", o.orderId);
    expect(await alerts()).toBe(1);
    // The redelivery is a duplicate; the alert is not queued again.
    expect(await (await deliver(ev)).json()).toEqual({ duplicate: true });
    expect(await alerts()).toBe(1);
    await runDueJobs(env);
    expect(adminMail()).toHaveLength(1);
    expect(adminMail()[0]!.text).toContain(o.sid);
  });

  it('markPaid with alertIfNotPending queues the alert in its own transaction; without it (the return page) nothing is queued', async () => {
    const o = await paidOrder();
    await env.DB.prepare("update orders set status = 'cancelled' where id = ?").bind(o.orderId).run();
    const alerts = () => count("jobs where kind = 'email' and payload->>'template' = 'other-paid-session' and payload->>'orderId' = ?", o.orderId);
    expect(await markPaid(env, { orderId: o.orderId, sessionId: o.sid, paymentIntent: null, via: 'return' })).toBe('not_pending');
    expect(await alerts()).toBe(0);
    expect(await markPaid(env, { orderId: o.orderId, sessionId: o.sid, paymentIntent: null, via: 'webhook', stripeEvent: { id: 'evt_np', type: 'checkout.session.completed' }, alertIfNotPending: true })).toBe('not_pending');
    expect(await alerts()).toBe(1);
  });

  it('a paid session naming no order we have: one admin alert by session id, 200', async () => {
    const ev = stripeEvent('checkout.session.completed', {
      id: 'cs_test_orphan', object: 'checkout.session', status: 'complete', payment_status: 'paid', amount_total: 100, currency: 'usd',
      client_reference_id: 'nope', metadata: { orderId: 'nope' }, payment_intent: 'pi_x',
    });
    const seen = await listen('nobody', async () => {
      expect((await deliver(ev)).status).toBe(200);
    });
    expect(seen.admin).toEqual([{ type: 'admin', change: 'other_paid_session' }]);
    expect(await env.DB.prepare('select order_id from stripe_events where id = ?').bind(ev.id).first('order_id')).toBeNull();
    await runDueJobs(env);
    expect(adminMail()).toHaveLength(1);
    expect(adminMail()[0]!.text).toContain('cs_test_orphan');
  });
});

describe('other event types', () => {
  it('checkout.session.expired: recorded, the order stays pending_payment; payment_intent.payment_failed: recorded, no transition', async () => {
    const o = await withOrder();
    const sid = await startCheckout(o.cookie, o.orderId);
    stripe.expire(sid);
    const exp = stripeEvent('checkout.session.expired', stripe.sessions.get(sid));
    expect((await deliver(exp)).status).toBe(200);
    expect(await env.DB.prepare('select type, order_id as o from stripe_events where id = ?').bind(exp.id).first<Body>()).toEqual({ type: 'checkout.session.expired', o: o.orderId });
    const failed = stripeEvent('payment_intent.payment_failed', { id: 'pi_fail', object: 'payment_intent', metadata: {} });
    expect((await deliver(failed)).status).toBe(200);
    expect(await env.DB.prepare('select type from stripe_events where id = ?').bind(failed.id).first('type')).toBe('payment_intent.payment_failed');
    expect((await orderRow(o.orderId))!.status).toBe('pending_payment');
    expect(await (await deliver(exp)).json()).toEqual({ duplicate: true });
  });

  it('an event type we do not handle: 200 and nothing written', async () => {
    const ev = stripeEvent('customer.created', { id: 'cus_1', object: 'customer' });
    const res = await deliver(ev);
    expect(res.status).toBe(200);
    expect(await stripeEvents(ev.id)).toBe(0);
  });
});

/* ---------- plan 3b, Task 9: C2, a failed refund the site cannot find by its Stripe id ---------- */

describe('refund.updated failed before the Stripe id is stored (C2)', () => {
  /** A paid order with a refund row the runner has not taken through Stripe yet (no stripe_refund_id). */
  async function refundWithoutStripeId(amountMinor = 10_000) {
    const o = await paidOrder();
    const pi = stripe.sessions.get(o.sid).payment_intent as string;
    expect(await markPaid(env, { orderId: o.orderId, sessionId: o.sid, paymentIntent: pi, via: 'webhook' })).toBe('paid');
    await env.DB.exec('delete from jobs');
    const refundId = `ref_c2_${Math.random().toString(36).slice(2)}`;
    await env.DB.prepare("insert into refunds (id, order_id, amount_minor, reason, note, steps, created_at) values (?, ?, ?, 'other', null, '{}'::jsonb, ?)")
      .bind(refundId, o.orderId, amountMinor, Date.now()).run();
    return { ...o, pi, refundId };
  }
  const stripeRefund = (o: { id: string; pi: string | null; amount?: number; status?: string; metadata?: Record<string, string> }) => ({
    id: o.id, object: 'refund', amount: o.amount ?? 10_000, currency: 'usd', payment_intent: o.pi, status: o.status ?? 'failed', metadata: o.metadata ?? {},
  });
  const refundRow = (id: string) => env.DB.prepare('select stripe_refund_id, steps from refunds where id = ?').bind(id).first<Body>();
  const jobsOf = (template: string) => count("jobs where kind = 'email' and payload->>'template' = ?", template);

  it('failed before the id is stored: found by metadata.refundId, marked failed with the Stripe id stored, the attention email queued', async () => {
    const o = await refundWithoutStripeId();
    quiet();
    const ev = stripeEvent('refund.updated', stripeRefund({ id: 're_c2_early', pi: o.pi, metadata: { refundId: o.refundId, orderId: o.orderId } }));
    let res!: Response;
    const seen = await listen(o.userId, async () => {
      res = await deliver(ev);
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    expect(await env.DB.prepare('select order_id from stripe_events where id = ?').bind(ev.id).first('order_id')).toBe(o.orderId);
    const row = (await refundRow(o.refundId))!;
    expect(row.stripe_refund_id).toBe('re_c2_early');
    expect(row.steps.failed).toMatchObject({ why: 'stripe-failed' });
    expect(await count("jobs where kind = 'email' and payload->>'template' = 'refund-attention' and payload->>'refundId' = ? and payload->>'reason' = 'stripe-failed'", o.refundId)).toBe(1);
    expect(await jobsOf('stripe-refund-unmatched')).toBe(0);
    expect(seen.admin).toContainEqual({ type: 'admin', change: 'order', orderId: o.orderId });
    expect(seen.user).toEqual([{ type: 'order', orderId: o.orderId, status: 'data_requested', change: 'refund' }]);
    // Redelivered, and the same failure under the other event types: nothing more.
    expect(await (await deliver(ev)).json()).toEqual({ duplicate: true });
    const again = stripeRefund({ id: 're_c2_early', pi: o.pi, metadata: { refundId: o.refundId, orderId: o.orderId } });
    for (const type of ['refund.failed', 'charge.refund.updated']) expect((await deliver(stripeEvent(type, again))).status).toBe(200);
    expect(await count("jobs where kind = 'email' and payload->>'template' = 'refund-attention'")).toBe(1);
    expect(await jobsOf('stripe-refund-unmatched')).toBe(0);
  });

  it('metadata naming another order, or a status other than failed: the row is left alone', async () => {
    const o = await refundWithoutStripeId();
    quiet();
    expect((await deliver(stripeEvent('refund.updated', stripeRefund({ id: 're_c2_pending', pi: o.pi, status: 'pending', metadata: { refundId: o.refundId } })))).status).toBe(200);
    expect(await deliver(stripeEvent('refund.updated', stripeRefund({ id: 're_c2_other', pi: o.pi, metadata: { refundId: o.refundId, orderId: 'another-order' } }))).then((r) => r.status)).toBe(200);
    expect(await refundRow(o.refundId)).toEqual({ stripe_refund_id: null, steps: {} });
    expect(await count("jobs where kind = 'email' and payload->>'template' = 'refund-attention'")).toBe(0);
    // The one naming another order matches no row: the admins are told.
    expect(await jobsOf('stripe-refund-unmatched')).toBe(1);
  });

  it('unmatched failed refund: one stripe-refund-unmatched email per Stripe refund, naming it, the payment intent and the amount; a redelivery or another event type adds none', async () => {
    const o = await refundWithoutStripeId();
    const spy = quiet();
    const ev = stripeEvent('refund.updated', stripeRefund({ id: 're_c2_unknown', pi: o.pi, amount: 4_200 }));
    expect(await (await deliver(ev)).json()).toEqual({ received: true });
    expect(await jobsOf('stripe-refund-unmatched')).toBe(1);
    expect(await (await deliver(ev)).json()).toEqual({ duplicate: true });
    expect(await jobsOf('stripe-refund-unmatched')).toBe(1);
    expect(spy).toHaveBeenCalledWith('stripe refund re_c2_unknown failed and matches no refund of ours');
    expect(await refundRow(o.refundId)).toEqual({ stripe_refund_id: null, steps: {} });
    await runDueJobs(env);
    const mail = adminMail();
    expect(mail.map((m) => m.subject)).toEqual(['Failed refund matches no refund of ours: re_c2_unknown']);
    expect(mail[0]!.text).toContain(o.pi);
    expect(mail[0]!.text).toContain('$42');
    // The same failure under the other event types (new event ids), after the email went out: still one per Stripe refund.
    for (const type of ['refund.failed', 'charge.refund.updated']) {
      expect(await (await deliver(stripeEvent(type, stripeRefund({ id: 're_c2_unknown', pi: o.pi, amount: 4_200 })))).json()).toEqual({ received: true });
    }
    expect(await jobsOf('stripe-refund-unmatched')).toBe(1);
    await runDueJobs(env);
    expect(adminMail()).toHaveLength(1);
    // A refund that is not failed and matches nothing: recorded only.
    expect((await deliver(stripeEvent('refund.updated', stripeRefund({ id: 're_c2_fine', pi: o.pi, status: 'succeeded' })))).status).toBe(200);
    expect(await jobsOf('stripe-refund-unmatched')).toBe(1);
  });
});
