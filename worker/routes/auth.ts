import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { issueCode, normalizeEmail, verifyCode } from '../lib/codes';
import { fail, json } from '../lib/http';
import { randomId } from '../lib/ids';
import { clearCookie, createSession, destroySession, requireUser } from '../lib/session';

export const auth = new Hono<AppEnv>();

async function body(c: { req: { json(): Promise<unknown> } }): Promise<Record<string, unknown>> {
  const b = await c.req.json().catch(() => null);
  return b && typeof b === 'object' ? (b as Record<string, unknown>) : {};
}

auth.post('/code', async (c) => {
  const b = await body(c);
  const email = normalizeEmail(b.email);
  if (!email) return fail(c, 400, 'bad_email');
  // Only sign-in is public; change-email codes are issued by the signed-in account route (Task 9).
  if (b.purpose !== 'sign-in') return fail(c, 400, 'bad_purpose');
  const ip = c.req.header('cf-connecting-ip') ?? '';
  const res = await issueCode(c.env, email, 'sign-in', ip);
  if (res.ok) return json(c, { resendAfter: res.resendAfter }, 202);
  if (res.reason === 'too_many') {
    c.header('Retry-After', String(res.retryAfter));
    return json(c, { error: 'too_many', retryAfter: res.retryAfter }, 429);
  }
  return fail(c, 502, 'mail_failed');
});

auth.post('/verify', async (c) => {
  const b = await body(c);
  const email = normalizeEmail(b.email);
  if (!email || typeof b.code !== 'string') return fail(c, 400, 'wrong_code');
  const result = await verifyCode(c.env, email, 'sign-in', b.code);
  if (result !== 'ok') return fail(c, 400, result);

  const now = Date.now();
  let user = await c.env.DB.prepare('select id, email, name, company from users where email = ?')
    .bind(email)
    .first<{ id: string; email: string; name: string | null; company: string | null }>();
  let created = false;
  if (!user) {
    const id = randomId();
    await c.env.DB.prepare('insert or ignore into users (id, email, created_at, last_seen_at) values (?, ?, ?, ?)').bind(id, email, now, now).run();
    user = await c.env.DB.prepare('select id, email, name, company from users where email = ?')
      .bind(email)
      .first<{ id: string; email: string; name: string | null; company: string | null }>();
    created = user?.id === id;
  }
  if (!user) return fail(c, 500, 'server_error');
  await c.env.DB.prepare('update users set last_seen_at = ? where id = ?').bind(now, user.id).run();

  c.header('Set-Cookie', await createSession(c.env, user.id, c.req.raw));
  c.header('Cache-Control', 'no-store');
  return json(c, { user: { id: user.id, email: user.email, name: user.name, company: user.company }, created });
});

auth.post('/sign-out', async (c) => {
  await destroySession(c.env, c.req.raw);
  c.header('Set-Cookie', clearCookie());
  return c.body(null, 204);
});

auth.get('/me', requireUser(), (c) => {
  c.header('Cache-Control', 'no-store');
  return json(c, { user: c.get('user') });
});
