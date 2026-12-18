import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { deleteAccount } from '../lib/accounts';
import { endSessions, publishAdmin } from '../lib/bus';
import { hmacHex, issueCode, normalizeEmail, reserveCodeSlots, verifyCode } from '../lib/codes';
import { emailChangedEmail } from '../lib/emails';
import { mailerFor } from '../lib/mailer';
import { fail, json } from '../lib/http';
import { isProvider } from '../lib/oauth';
import { loadMarketing, marketingEligible, optOut, PROFILE_CONSENT_VERSION, setConsent } from '../lib/marketing';
import { EMAIL_ACTIVITY_VERSION, setEmailActivity } from '../lib/emailActivity';
import { isUniqueViolation } from '../platform/pg';
import { clearCookie, readToken, requireUser, sha256Hex } from '../lib/session';

export const me = new Hono<AppEnv>();

// Removing a linked sign-in provider is always allowed: email-code sign-in remains for every account.
me.delete('/identities/:provider', requireUser(), async (c) => {
  const provider = c.req.param('provider');
  if (!isProvider(provider)) return fail(c, 404, 'not_found');
  const res = await c.env.DB.prepare('delete from identities where user_id = ? and provider = ?').bind(c.get('user')!.id, provider).run();
  if (res.meta.changes < 1) return fail(c, 404, 'not_linked');
  return c.body(null, 204);
});

const NAME_MAX = 200;

async function body(c: { req: { json(): Promise<unknown> } }): Promise<Record<string, unknown>> {
  const b = await c.req.json().catch(() => null);
  return b && typeof b === 'object' ? (b as Record<string, unknown>) : {};
}

/** Trimmed text without control or bidi characters; empty becomes null. */
function cleanText(v: string): string | null {
  const t = v.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  return t || null;
}

type ProfileRow = { id: string; email: string; name: string | null; company: string | null; measurement_emails: boolean; email_activity: boolean };

// `productUpdates` is the "Tips and offers" toggle (W12): on when the account may get marketing email (marketingEligible),
// whether by consent or as a client who did not opt out. `users.product_updates` is no longer read or written.
// `emailActivity` is the "Email activity" toggle (batch 4, item 5): `users.email_activity`, off by default.
async function profileOf(c: { env: AppEnv['Bindings'] }, userId: string) {
  const u = await c.env.DB.prepare('select id, email, name, company, measurement_emails, email_activity from users where id = ?').bind(userId).first<ProfileRow>();
  if (!u) return null;
  const ids = (await c.env.DB.prepare('select provider, email from identities where user_id = ? order by provider').bind(userId).all<{ provider: string; email: string | null }>()).results;
  const { state } = await loadMarketing(c.env.DB, userId);
  return {
    id: u.id, email: u.email, name: u.name, company: u.company,
    productUpdates: marketingEligible(state), measurementEmails: u.measurement_emails, emailActivity: u.email_activity,
    identities: ids.map((i) => ({ provider: i.provider, email: i.email })),
  };
}

me.get('/', requireUser(), async (c) => {
  const p = await profileOf(c, c.get('user')!.id);
  if (!p) return fail(c, 401, 'signed_out');
  return json(c, p);
});

// Only name, company and the three email switches can change here. The address changes through /email. Turning "Tips and
// offers" (productUpdates) on records a consent with the profile wording; off records an opt-out (W12). "Email activity"
// (emailActivity) records the choice, its time and the toggle's wording version, only when it changes.
me.patch('/', requireUser(), async (c) => {
  const b = await body(c);
  const sets: string[] = [];
  const vals: (string | boolean | null)[] = [];
  for (const k of ['name', 'company'] as const) {
    if (!(k in b)) continue;
    if (typeof b[k] !== 'string' && b[k] !== null) return fail(c, 400, 'bad_request');
    const v = b[k] === null ? null : cleanText(b[k] as string);
    if (typeof b[k] === 'string' && (b[k] as string).length > NAME_MAX) return fail(c, 400, 'bad_request');
    sets.push(`${k} = ?`);
    vals.push(v);
  }
  if ('measurementEmails' in b) {
    if (typeof b.measurementEmails !== 'boolean') return fail(c, 400, 'bad_request');
    sets.push('measurement_emails = ?');
    vals.push(b.measurementEmails);
  }
  if ('productUpdates' in b && typeof b.productUpdates !== 'boolean') return fail(c, 400, 'bad_request');
  if ('emailActivity' in b && typeof b.emailActivity !== 'boolean') return fail(c, 400, 'bad_request');
  const id = c.get('user')!.id;
  const marketing = typeof b.productUpdates === 'boolean' ? b.productUpdates : null;
  const activity = typeof b.emailActivity === 'boolean' ? b.emailActivity : null;
  if (sets.length || marketing !== null || activity !== null) {
    await c.env.DB.tx(async (db) => {
      if (sets.length) await db.prepare(`update users set ${sets.join(', ')} where id = ?`).bind(...vals, id).run();
      // One admin event per save: setConsent and an opt-out that changed something publish their own.
      let published = false;
      // An "on" from an account that already consented keeps the original consent (time and wording) on record.
      if (marketing === true && (await loadMarketing(db, id)).state !== 'consented') {
        await setConsent(db, id, PROFILE_CONSENT_VERSION, Date.now());
        published = true;
      } else if (marketing === false) published = (await optOut(db, id, Date.now())) || published;
      if (activity !== null) published = (await setEmailActivity(db, id, activity, EMAIL_ACTIVITY_VERSION, Date.now())) || published;
      if (!published && sets.length) db.afterCommit(() => publishAdmin({ type: 'admin', change: 'client', userId: id }));
    });
  }
  const p = await profileOf(c, id);
  if (!p) return fail(c, 401, 'signed_out');
  return json(c, p);
});

// ---- Email change: a code goes to the new address; the old one works until it is confirmed ------------------------

me.post('/email', requireUser(), async (c) => {
  const b = await body(c);
  const next = normalizeEmail(b.newEmail);
  if (!next) return fail(c, 400, 'bad_email');
  const user = c.get('user')!;
  if (next === user.email) return fail(c, 400, 'same_email');
  // The "already has an account" answer is a lookup, so it costs the same rate-limit slots as a code request.
  const ip = c.req.header('cf-connecting-ip') ?? '';
  const slot = await reserveCodeSlots(c.env, next, ip);
  if (!slot.ok) {
    c.header('Retry-After', String(slot.retryAfter));
    return json(c, { error: 'too_many', retryAfter: slot.retryAfter }, 429);
  }
  const taken = await c.env.DB.prepare('select id from users where email = ? and id <> ?').bind(next, user.id).first();
  if (taken) return fail(c, 409, 'email_in_use');
  const res = await issueCode(c.env, next, 'change-email', ip, { scope: user.id, reserved: true });
  if (res.ok) return json(c, { resendAfter: res.resendAfter }, 202);
  if (res.reason === 'too_many') {
    c.header('Retry-After', String(res.retryAfter));
    return json(c, { error: 'too_many', retryAfter: res.retryAfter }, 429);
  }
  return fail(c, 502, 'mail_failed');
});

me.post('/email/verify', requireUser(), async (c) => {
  const b = await body(c);
  const next = normalizeEmail(b.newEmail);
  if (!next || typeof b.code !== 'string') return fail(c, 400, 'wrong_code');
  const user = c.get('user')!;
  // Only a valid code reaches the update, so a wrong code answers the same whether or not the address has an account.
  const result = await verifyCode(c.env, next, 'change-email', b.code, user.id);
  if (result !== 'ok') return fail(c, 400, result);
  try {
    await c.env.DB.prepare('update users set email = ? where id = ?').bind(next, user.id).run();
  } catch (err) {
    // The unique index decided it (SQLSTATE 23505): someone else owns the address. Anything else (an outage) is a real error.
    if (isUniqueViolation(err)) return fail(c, 409, 'email_in_use');
    throw err;
  }
  // Tell the old address. A failed send never undoes the change.
  try {
    const mail = emailChangedEmail(next);
    await mailerFor(c.env).send({ to: user.email, subject: mail.subject, html: mail.html, text: mail.text, tags: ['email-changed'] });
  } catch {
    console.error('email-changed notice failed');
  }
  return json(c, { email: next });
});

// ---- Sessions ---------------------------------------------------------------------------------------------------

me.get('/sessions', requireUser(), async (c) => {
  const now = Date.now();
  const token = readToken(c.req.raw);
  const mine = token ? await sha256Hex(token) : '';
  const rows = (
    await c.env.DB.prepare(
      'select id_hash, device, place, coalesce(last_seen, created_at) as seen from sessions where user_id = ? and expires_at > ? order by (id_hash = ?) desc, seen desc',
    )
      .bind(c.get('user')!.id, now, mine)
      .all<{ id_hash: string; device: string | null; place: string | null; seen: number }>()
  ).results;
  // The public id is a keyed digest of the stored hash: it names the row without revealing anything usable.
  const out = await Promise.all(
    rows.map(async (r) => ({
      id: (await hmacHex(c.env.CODE_PEPPER, `session:${r.id_hash}`)).slice(0, 12),
      device: r.device,
      place: r.place,
      lastSeen: r.seen,
      current: r.id_hash === mine,
    })),
  );
  return json(c, out);
});

// Signs out everywhere, this device included.
me.delete('/sessions', requireUser(), async (c) => {
  await c.env.DB.prepare('delete from sessions where user_id = ?').bind(c.get('user')!.id).run();
  endSessions(c.get('user')!.id);
  c.header('Set-Cookie', clearCookie());
  return c.body(null, 204);
});

// ---- Delete account ---------------------------------------------------------------------------------------------

// R17: refused while an order is active (409 `active_order`). While a done order's claim window is open the request must
// carry `{ forfeitClaim: true }` (409 `claim_window_open` otherwise): deleting the account ends the right to claim.
me.delete('/', requireUser(), async (c) => {
  // deleteAccount checks both before it deletes anything and again under the order lock (AccountBlockedError → 409).
  await deleteAccount(c.env, c.get('user')!.id, { forfeitClaim: (await body(c)).forfeitClaim === true });
  c.header('Set-Cookie', clearCookie());
  return c.body(null, 204);
});
