import { Hono } from 'hono';
import type { Env } from './env';
import type { User } from './db/schema';
import { fail, json, jsonError, sameOrigin } from './lib/http';
import { geo } from './routes/geo';

export type AppEnv = { Bindings: Env; Variables: { user: User | null } };

export const app = new Hono<AppEnv>();

app.onError(jsonError);

app.use('/api/*', sameOrigin());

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

app.all('/api/*', (c) => fail(c, 404, 'not_found'));

// Anything outside /api: static assets when bound (wrangler dev, preview), otherwise a JSON 404.
app.all('*', (c) => (c.env.ASSETS ? c.env.ASSETS.fetch(c.req.raw) : fail(c, 404, 'not_found')));

export default {
  fetch: app.fetch,
} satisfies ExportedHandler<Env>;
