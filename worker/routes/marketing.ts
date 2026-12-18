import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { reserveNetworkSlot, timingSafeEqual } from '../lib/codes';
import { readLimited } from '../lib/facts';
import { fail, json } from '../lib/http';
import { optOut, UNSUBSCRIBE_LIMIT, UNSUBSCRIBE_WINDOW_MS, unsubscribeToken } from '../lib/marketing';
import { EMAIL_ACTIVITY_LIMIT, EMAIL_ACTIVITY_REVOKE, EMAIL_ACTIVITY_WINDOW_MS, emailActivityToken, setEmailActivity } from '../lib/emailActivity';
import { clientHints } from '../platform/request';

// POST /api/marketing/unsubscribe (plan 4, Task 11). No sign-in and no Origin (exempt from sameOrigin in worker/index.ts):
// mail providers POST `List-Unsubscribe=One-Click` as a form body to the List-Unsubscribe URL, which carries u and t in the
// query (RFC 8058); the /unsubscribe page POSTs JSON {u, t}. A bad token is 404. Idempotent. There is no GET: a link scanner
// that opens the URL unsubscribes nobody. Requests with a bad or missing token are rate-limited per network.
export const marketing = new Hono<AppEnv>();

const MAX_BODY = 2048;
const USER_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** u and t from the query, else from a JSON or form body. */
async function params(req: Request): Promise<{ u: unknown; t: unknown; form: boolean } | null> {
  const url = new URL(req.url);
  const type = (req.headers.get('content-type') ?? '').toLowerCase();
  const form = !type.includes('application/json');
  const text = await readLimited(req, MAX_BODY);
  if (text === null) return null;
  let u: unknown = url.searchParams.get('u');
  let t: unknown = url.searchParams.get('t');
  if (u === null || t === null) {
    if (form) {
      const b = new URLSearchParams(text);
      u = b.get('u');
      t = b.get('t');
    } else {
      try {
        const b = JSON.parse(text) as { u?: unknown; t?: unknown } | null;
        u = b?.u;
        t = b?.t;
      } catch {
        return { u: null, t: null, form };
      }
    }
  }
  return { u, t, form };
}

marketing.post('/unsubscribe', async (c) => {
  const p = await params(c.req.raw);
  if (!p) return fail(c, 413, 'too_large');
  const u = typeof p.u === 'string' && USER_ID.test(p.u) ? p.u : null;
  if (!u || typeof p.t !== 'string' || !timingSafeEqual(unsubscribeToken(c.env, u), p.t)) {
    // Only failed attempts count against the network: one-click POSTs from a mail provider's shared addresses carry a valid
    // token and are never refused, while guessing tokens stays limited.
    const slot = await reserveNetworkSlot(c.env, 'unsubscribe', clientHints(c.req.raw).ip, UNSUBSCRIBE_LIMIT, UNSUBSCRIBE_WINDOW_MS);
    if (!slot.ok) {
      c.header('Retry-After', String(slot.retryAfter));
      return json(c, { error: 'too_many', retryAfter: slot.retryAfter }, 429);
    }
    return fail(c, 404, 'not_found');
  }
  // A deleted account has nothing left to opt out of: still ok.
  await optOut(c.env.DB, u, Date.now());
  return p.form ? c.body(null, 200) : json(c, { ok: true });
});

// POST /api/marketing/email-activity (batch 4, item 5): the revoke link of the Email activity footer. The /email-activity page
// POSTs JSON {u, t} when the button is pressed (same origin); there is no GET, so a link scanner turns nothing off. The token
// has its own purpose (`email-activity:`), so an unsubscribe token is a bad token here. A bad token is 404; only those are
// rate-limited per network. Idempotent: already off, or a deleted account, is still ok.
marketing.post('/email-activity', async (c) => {
  const p = await params(c.req.raw);
  if (!p) return fail(c, 413, 'too_large');
  const u = typeof p.u === 'string' && USER_ID.test(p.u) ? p.u : null;
  if (!u || typeof p.t !== 'string' || !timingSafeEqual(emailActivityToken(c.env, u), p.t)) {
    const slot = await reserveNetworkSlot(c.env, 'email-activity', clientHints(c.req.raw).ip, EMAIL_ACTIVITY_LIMIT, EMAIL_ACTIVITY_WINDOW_MS);
    if (!slot.ok) {
      c.header('Retry-After', String(slot.retryAfter));
      return json(c, { error: 'too_many', retryAfter: slot.retryAfter }, 429);
    }
    return fail(c, 404, 'not_found');
  }
  await c.env.DB.tx((db) => setEmailActivity(db, u, false, EMAIL_ACTIVITY_REVOKE, Date.now()));
  return json(c, { ok: true });
});
