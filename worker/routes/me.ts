import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { fail } from '../lib/http';
import { isProvider } from '../lib/oauth';
import { requireUser } from '../lib/session';

export const me = new Hono<AppEnv>();

// Removing a linked sign-in provider is always allowed: email-code sign-in remains for every account.
me.delete('/identities/:provider', requireUser(), async (c) => {
  const provider = c.req.param('provider');
  if (!isProvider(provider)) return fail(c, 404, 'not_found');
  const res = await c.env.DB.prepare('delete from identities where user_id = ? and provider = ?').bind(c.get('user')!.id, provider).run();
  if (res.meta.changes < 1) return fail(c, 404, 'not_linked');
  return c.body(null, 204);
});
