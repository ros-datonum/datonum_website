import { Hono } from 'hono';
import type { AppEnv } from './env';
import { fail, json, jsonError, sameOrigin } from './lib/http';
import { requireFeature } from './lib/features';
import { loadUser } from './lib/session';
import { auth } from './routes/auth';
import { billing } from './routes/billing';
import { runRetention } from './cron';
import { events } from './routes/events';
import { geo } from './routes/geo';
import { marketing } from './routes/marketing';
import { me } from './routes/me';
import { invoices, orders } from './routes/orders';
import { files } from './routes/files';
import { n8n, n8nInputs } from './routes/n8n';
import { admin } from './routes/admin';
import { adminCore } from './routes/adminCore';
import { settings } from './routes/settings';
import { quotes } from './routes/quotes';
import { scans } from './routes/scans';
import { stream } from './routes/stream';
import { stripeRoutes } from './routes/stripe';
import { workflows } from './routes/workflows';
import { testHooks } from './routes/test-hooks';
// Registers the `email`, `holded-invoice`, `refund`, `order-timer`, `n8n-sync` and `vies-check` job handlers and the order email templates (the runner in server.ts runs them).
import './lib/emailJob';
import './lib/invoiceJob';
import './lib/orderEmails';
import './lib/refund';
import './lib/orderTimers';
import './lib/n8n';
import './lib/viesJob';

export type { AppEnv };

export const app = new Hono<AppEnv>();

app.onError(jsonError);

// Nothing under /api is cacheable: it all depends on the session, the visitor's country or a one-time code.
app.use('/api/*', async (c, next) => {
  await next();
  c.res.headers.set('Cache-Control', 'no-store');
});
// The unsubscribe POST comes from mail providers (one-click, RFC 8058) without an Origin; its token authenticates it.
app.use('/api/*', sameOrigin({ exempt: ['/api/stripe/webhook', '/api/marketing/unsubscribe'] }));
// Stripe's webhook before loadUser: no session is read for it (its signature is the authentication).
app.route('/api/stripe', stripeRoutes);
app.use('/api/*', loadUser());

app.get('/api/health', async (c) => {
  let db = false;
  try {
    const row = await c.env.DB.prepare('select 1 as ok').first<{ ok: number }>();
    db = row?.ok === 1;
  } catch {
    db = false;
  }
  return json(c, { ok: db, db }, db ? 200 : 503);
});
app.route('/api/geo', geo);
app.route('/api/auth', auth);
app.route('/api/me', me);
app.route('/api/scans', scans);
app.route('/api/events', events);
app.route('/api/workflows', workflows);
app.route('/api/marketing', marketing);
app.use('/api/billing', requireFeature('billing'));
app.route('/api/billing', billing);
app.use('/api/orders', requireFeature('orders'));
app.use('/api/orders/*', requireFeature('orders'));
// n8n (Task 15): the connection, and the inputs picked from executions (orders and n8n both on).
app.use('/api/n8n', requireFeature('n8n'));
app.use('/api/n8n/*', requireFeature('n8n'));
app.route('/api/n8n', n8n);
app.use('/api/orders/:id/inputs/from-n8n', requireFeature('n8n'));
app.use('/api/orders/:id/inputs/from-n8n/*', requireFeature('n8n'));
app.route('/api/orders', n8nInputs);
app.route('/api/orders', files);
app.route('/api/orders', orders);
app.use('/api/quotes/*', requireFeature('orders'));
app.route('/api/quotes', quotes);
app.use('/api/invoices', requireFeature('orders'));
app.use('/api/invoices/*', requireFeature('orders'));
app.route('/api/invoices', invoices);
// No flag: the back office settings (plan 4). Unmatched /api/admin paths fall through to the flagged router below.
app.route('/api/settings', settings);
app.route('/api/admin', adminCore);
app.use('/api/admin/*', requireFeature('orders'));
app.route('/api/admin', admin);
app.route('/api/stream', stream);
app.route('/api/test', testHooks);

app.all('/api/*', (c) => fail(c, 404, 'not_found'));

// Anything outside /api: a JSON 404 (nginx serves the site; the local e2e server adds static files in its own entry).
app.all('*', (c) => fail(c, 404, 'not_found'));

/** The daily housekeeping runs; worker/server.ts runs them in-process with croner (V11). Background jobs are worker/lib/jobs.ts. */
export const jobs = { runRetention };
