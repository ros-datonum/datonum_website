import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { normalizeEmail } from '../lib/codes';
import { fail, json } from '../lib/http';
import { testMailer } from '../lib/mailer';
import { randomId } from '../lib/ids';
import { retrieveSession, stripeFor } from '../lib/stripe';
import { publish } from '../lib/bus';
import { handleStripeWebhook } from './stripe';

// Test-only: lets the e2e suite read the sign-in code the in-memory mailer "sent", and send signed Stripe events. Answers only when
// TEST_HOOKS is exactly '1' (set only by scripts/e2e-api.mjs for the portal e2e); everywhere else it is a plain 404.
export const testHooks = new Hono<AppEnv>();

testHooks.use('*', async (c, next) => {
  if (c.env.TEST_HOOKS !== '1') return fail(c, 404, 'not_found');
  await next();
});

testHooks.get('/last-code', (c) => {
  const email = normalizeEmail(c.req.query('email'));
  const mail = email ? [...testMailer.sent].reverse().find((m) => m.to.toLowerCase() === email) : undefined;
  const m = mail ? /(\d{3}) (\d{3})/.exec(mail.text) : null;
  if (!m) return fail(c, 404, 'not_found');
  return json(c, { code: m[1]! + m[2]! });
});

// The last message the in-memory mailer "sent" to an address: lets the e2e suite check the report email, and the sender,
// reply-to and headers of a marketing email (plan 4), and the Email activity consent per recipient (batch 4, item 5).
testHooks.get('/last-mail', (c) => {
  const email = normalizeEmail(c.req.query('email'));
  const mail = email ? [...testMailer.sent].reverse().find((m) => m.to.toLowerCase() === email && !/sign-in code/.test(m.subject)) : undefined;
  if (!mail) return fail(c, 404, 'not_found');
  return json(c, {
    subject: mail.subject, text: mail.text, attachments: (mail.attachments ?? []).map((a) => a.name),
    from: mail.from ?? null, replyTo: mail.replyTo ?? null, headers: mail.headers ?? {}, activity: mail.activity ?? {},
  });
});

// Stands in for Stripe calling the webhook: builds an event `{ type, data: { object } }` (the object as given, or the Checkout
// Session `sessionId` as the Stripe stub has it now), signs it with STRIPE_WEBHOOK_SECRET exactly as Stripe does and hands
// the signed bytes to the webhook handler. Answers what the webhook answered.
testHooks.post('/stripe-event', async (c) => {
  let b: { id?: unknown; type?: unknown; object?: unknown; sessionId?: unknown };
  try {
    b = (await c.req.json()) as typeof b;
  } catch {
    return fail(c, 400, 'bad_request');
  }
  if (typeof b.type !== 'string') return fail(c, 400, 'bad_request');
  const object = typeof b.sessionId === 'string' ? await retrieveSession(c.env, b.sessionId) : b.object;
  if (!object || typeof object !== 'object') return fail(c, 404, 'not_found');
  const event = {
    id: typeof b.id === 'string' ? b.id : `evt_test_${randomId()}`, object: 'event', api_version: '2026-11-18',
    created: Math.floor(Date.now() / 1000), livemode: false, type: b.type, data: { object },
  };
  const payload = JSON.stringify(event);
  const signature = stripeFor(c.env).webhooks.generateTestHeaderString({ payload, secret: c.env.STRIPE_WEBHOOK_SECRET });
  const r = await handleStripeWebhook(c.env, payload, signature);
  return json(c, { ...r.body, eventId: event.id }, r.status);
});

// Moves an order back in time by `days` (every *_at column the order has): lets the e2e suite reach day 90 of the payback
// guarantee (Task 11) without a clock the server would have to trust.
testHooks.post('/age-order', async (c) => {
  let b: { orderId?: unknown; days?: unknown };
  try {
    b = (await c.req.json()) as typeof b;
  } catch {
    return fail(c, 400, 'bad_request');
  }
  if (typeof b.orderId !== 'string' || typeof b.days !== 'number' || !Number.isInteger(b.days) || b.days < 1 || b.days > 400) return fail(c, 400, 'bad_request');
  const ms = b.days * 86_400_000;
  const cols = ['created_at', 'paid_at', 'inputs_requested_at', 'inputs_received_at', 'delivered_at', 'live_at', 'measure_until', 'done_at'];
  const r = await c.env.DB.prepare(`update orders set ${cols.map((col) => `${col} = ${col} - ?`).join(', ')} where id = ?`).bind(...cols.map(() => ms), b.orderId).run();
  await c.env.DB.prepare('update order_events set at = at - ? where order_id = ?').bind(ms, b.orderId).run();
  return r.meta.changes ? json(c, { aged: b.days }) : fail(c, 404, 'not_found');
});

// Publishes one `n8n` stream event to the signed-in caller's own streams: lets the portal e2e drive the n8n page's sync
// progress (its /api/n8n calls are Playwright routes, P36(b)) without a real n8n. Only the `n8n` type, counts only.
testHooks.post('/n8n-event', async (c) => {
  const user = c.get('user');
  if (!user) return fail(c, 401, 'signed_out');
  let b: Record<string, unknown>;
  try {
    b = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return fail(c, 400, 'bad_request');
  }
  const phases = ['started', 'progress', 'done', 'failed', 'disconnected'] as const;
  if (!phases.includes(b.phase as never)) return fail(c, 400, 'bad_request');
  const e: Record<string, unknown> = { type: 'n8n', phase: b.phase };
  for (const k of ['done', 'total', 'added', 'changed', 'noAi']) if (Number.isInteger(b[k])) e[k] = b[k];
  if (typeof b.reason === 'string' && /^[a-z_-]{1,40}$/.test(b.reason)) e.reason = b.reason;
  publish(user.id, e as never);
  return json(c, { published: true });
});
