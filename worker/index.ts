import { Hono } from 'hono';
import type { AppEnv } from './env';
import { fail, json, jsonError, sameOrigin } from './lib/http';
import { loadUser } from './lib/session';
import { auth } from './routes/auth';
import { runRetention } from './cron';
import { geo } from './routes/geo';
import { me } from './routes/me';
import { scans } from './routes/scans';
import { workflows } from './routes/workflows';
import { testHooks } from './routes/test-hooks';

export type { AppEnv };

export const app = new Hono<AppEnv>();

app.onError(jsonError);

// Nothing under /api is cacheable: it all depends on the session, the visitor's country or a one-time code.
app.use('/api/*', async (c, next) => {
  await next();
  c.res.headers.set('Cache-Control', 'no-store');
});
app.use('/api/*', sameOrigin());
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
app.route('/api/workflows', workflows);
app.route('/api/test', testHooks);

app.all('/api/*', (c) => fail(c, 404, 'not_found'));

// Anything outside /api: static assets when bound (wrangler dev, preview), otherwise a JSON 404.
app.all('*', (c) => (c.env.ASSETS ? c.env.ASSETS.fetch(c.req.raw) : fail(c, 404, 'not_found')));

// The Workers entry (fetch + the retention cron). Plan 2b Task 3 replaces it with the Node server.
export default {
  fetch: app.fetch,
  scheduled: async (controller: { scheduledTime: number }, env: import('./env').Env, ctx: { waitUntil(p: Promise<unknown>): void }) => {
    ctx.waitUntil(runRetention(env, controller.scheduledTime));
  },
};
