// Email activity (batch 4, item 5; owner decision A1): the choice on `users`, the profile toggle, the revoke link (own token
// purpose), the back-office line, account deletion, and every send through the mailer passing Brevo's
// `contactPixelTrackingConsent` per recipient, with the footer line only for a person who has it on.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { call as raw, env } from './env';
import { call, fresh, ORIGIN, signIn } from './helpers';
import { admin } from './orderSetup';
import { subscribe, type LiveEvent } from '../../worker/lib/bus';
import { ActivityMailer, BrevoMailer, MemoryMailer, testMailer, mailerFor } from '../../worker/lib/mailer';
import { layout, marketingFooter, p } from '../../worker/lib/emails';
import {
  EMAIL_ACTIVITY_LIMIT, EMAIL_ACTIVITY_REVOKE, EMAIL_ACTIVITY_VERSION, emailActivityToken, emailActivityUrl, setEmailActivity,
} from '../../worker/lib/emailActivity';
import { unsubscribeToken, unsubscribeUrl } from '../../worker/lib/marketing';

const FOOTER = 'We can see when you open this email and which links you click. Stop this:';
type Row = { on: boolean; at: number | null; version: string | null };
const row = (id: string) =>
  env.DB.prepare('select email_activity as "on", email_activity_at as "at", email_activity_version as version from users where id = ?').bind(id).first<Row>();
const idOf = async (email: string) => (await env.DB.prepare('select id from users where email = ?').bind(email).first<{ id: string }>())!.id;
const insertUser = async (email: string, on = false) => {
  const id = crypto.randomUUID().replaceAll('-', '');
  await env.DB.prepare('insert into users (id, email, created_at, email_activity) values (?, ?, ?, ?)').bind(id, email, Date.now(), on).run();
  return id;
};
const revoke = (body: unknown, ip = '192.0.2.40') =>
  raw(ORIGIN + '/api/marketing/email-activity', { method: 'POST', headers: { Origin: ORIGIN, 'content-type': 'application/json', 'CF-Connecting-IP': ip }, body: JSON.stringify(body) });

beforeEach(async () => {
  testMailer.reset();
  await env.DB.prepare('delete from rate_events').run();
});
afterEach(() => vi.restoreAllMocks());

describe('schema and token', () => {
  it('a new account has Email activity off, with no time or version', async () => {
    const { email } = await signIn();
    expect(await row(await idOf(email))).toEqual({ on: false, at: null, version: null });
  });

  it('the revoke token is HMAC-SHA256 of "email-activity:" + id, never the unsubscribe token', () => {
    expect(emailActivityToken(env, 'u1')).toMatch(/^[0-9a-f]{64}$/);
    expect(emailActivityToken(env, 'u1')).not.toBe(unsubscribeToken(env, 'u1'));
    expect(emailActivityUrl(env, 'u1')).toBe(`${env.SITE_URL}/email-activity?u=u1&t=${emailActivityToken(env, 'u1')}`);
  });
});

describe('profile toggle', () => {
  const profile = async (cookie: string) => (await (await call('GET', '/api/me', undefined, cookie)).json()) as { emailActivity: boolean };

  it('reads off by default; on and off record the time and the toggle wording; nothing else changes', async () => {
    const { cookie, email } = await signIn();
    const id = await idOf(email);
    expect((await profile(cookie)).emailActivity).toBe(false);
    const on = await call('PATCH', '/api/me', { emailActivity: true }, cookie);
    expect(on.status).toBe(200);
    expect(((await on.json()) as { emailActivity: boolean }).emailActivity).toBe(true);
    const r1 = (await row(id))!;
    expect(r1.on).toBe(true);
    expect(r1.version).toBe(EMAIL_ACTIVITY_VERSION);
    expect(r1.at).toBeGreaterThan(0);
    // "On" again keeps the first time: only a change is written.
    await call('PATCH', '/api/me', { emailActivity: true }, cookie);
    expect((await row(id))!.at).toBe(r1.at);
    const off = await call('PATCH', '/api/me', { emailActivity: false }, cookie);
    expect(((await off.json()) as { emailActivity: boolean }).emailActivity).toBe(false);
    expect((await row(id))!.on).toBe(false);
    // Tips and offers are a separate choice.
    expect(((await (await call('GET', '/api/me', undefined, cookie)).json()) as { productUpdates: boolean }).productUpdates).toBe(false);
  });

  it('a value that is not a boolean is 400 and changes nothing', async () => {
    const { cookie, email } = await signIn();
    expect((await call('PATCH', '/api/me', { emailActivity: 'yes' }, cookie)).status).toBe(400);
    expect((await row(await idOf(email)))!.on).toBe(false);
  });

  it('a change publishes one admin client event; no change publishes none', async () => {
    const { cookie, email } = await signIn();
    const id = await idOf(email);
    const got: LiveEvent[] = [];
    const stop = subscribe({ userId: 'watcher', sessionHash: 'h', isAdmin: true }, (e) => got.push(e), () => undefined);
    await call('PATCH', '/api/me', { emailActivity: true }, cookie);
    await call('PATCH', '/api/me', { emailActivity: true }, cookie);
    stop();
    expect(got.filter((e) => e.type === 'admin' && e.change === 'client' && e.userId === id)).toHaveLength(1);
  });
});

describe('POST /api/marketing/email-activity (the revoke link)', () => {
  it('a valid token turns it off with the revoke version, again and again (idempotent)', async () => {
    const id = await insertUser(fresh(), true);
    const first = await revoke({ u: id, t: emailActivityToken(env, id) });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true });
    const r = (await row(id))!;
    expect(r.on).toBe(false);
    expect(r.version).toBe(EMAIL_ACTIVITY_REVOKE);
    expect((await revoke({ u: id, t: emailActivityToken(env, id) })).status).toBe(200);
    expect((await row(id))!.at).toBe(r.at);
  });

  it('an unsubscribe token cannot stop tracking, and a revoke token cannot unsubscribe', async () => {
    const id = await insertUser(fresh(), true);
    expect((await revoke({ u: id, t: unsubscribeToken(env, id) })).status).toBe(404);
    expect((await row(id))!.on).toBe(true);
    const un = await raw(ORIGIN + '/api/marketing/unsubscribe', {
      method: 'POST', headers: { Origin: ORIGIN, 'content-type': 'application/json', 'CF-Connecting-IP': '192.0.2.41' },
      body: JSON.stringify({ u: id, t: emailActivityToken(env, id) }),
    });
    expect(un.status).toBe(404);
    expect((await env.DB.prepare('select marketing_opted_out_at as t from users where id = ?').bind(id).first<{ t: number | null }>())!.t).toBeNull();
  });

  it('a wrong, short, missing or other user\'s token is 404 and changes nothing', async () => {
    const id = await insertUser(fresh(), true);
    const other = await insertUser(fresh(), true);
    for (const b of [{ u: id, t: '0'.repeat(64) }, { u: id, t: emailActivityToken(env, other) }, { u: id }, {}, { u: id, t: emailActivityToken(env, id).slice(0, 63) }]) {
      expect((await revoke(b)).status, JSON.stringify(b)).toBe(404);
    }
    expect((await row(id))!.on).toBe(true);
  });

  it('bad tokens are rate-limited per network; a valid one still goes through', async () => {
    const id = await insertUser(fresh(), true);
    for (let i = 0; i < EMAIL_ACTIVITY_LIMIT; i++) expect((await revoke({ u: id, t: 'x' }, '192.0.2.42')).status).toBe(404);
    const limited = await revoke({ u: id, t: 'x' }, '192.0.2.42');
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBeTruthy();
    expect((await revoke({ u: id, t: emailActivityToken(env, id) }, '192.0.2.42')).status).toBe(200);
  });

  it('a GET does nothing (link scanners), and a cross-site POST is refused', async () => {
    const id = await insertUser(fresh(), true);
    expect((await raw(`${ORIGIN}/api/marketing/email-activity?u=${id}&t=${emailActivityToken(env, id)}`)).status).toBe(404);
    const cross = await raw(ORIGIN + '/api/marketing/email-activity', {
      method: 'POST', headers: { Origin: 'https://evil.example', 'content-type': 'application/json' }, body: JSON.stringify({ u: id, t: emailActivityToken(env, id) }),
    });
    expect(cross.status).toBe(403);
    expect((await row(id))!.on).toBe(true);
  });

  it('a valid token for a deleted account answers ok', async () => {
    expect((await revoke({ u: 'gone', t: emailActivityToken(env, 'gone') })).status).toBe(200);
  });
});

describe('back office and deletion', () => {
  it('the client page carries on and since; off has no time', async () => {
    const { cookie, email } = await signIn();
    const id = await idOf(email);
    const a = await admin();
    const read = async () => ((await (await call('GET', `/api/admin/clients/${id}`, undefined, a.cookie)).json()) as { emailActivity: { on: boolean; since: number | null } }).emailActivity;
    expect(await read()).toEqual({ on: false, since: null });
    await call('PATCH', '/api/me', { emailActivity: true }, cookie);
    const on = await read();
    expect(on.on).toBe(true);
    expect(on.since).toBe((await row(id))!.at);
  });

  it('account deletion removes the choice with the user', async () => {
    const { cookie, email } = await signIn();
    const id = await idOf(email);
    await call('PATCH', '/api/me', { emailActivity: true }, cookie);
    expect((await call('DELETE', '/api/me', undefined, cookie)).status).toBe(204);
    expect(await row(id)).toBeNull();
  });
});

describe('every send: contactPixelTrackingConsent per recipient, and the footer only for a person who has it on', () => {
  /** ActivityMailer over a BrevoMailer with fetch stubbed: the bodies Brevo would get. */
  function brevo() {
    const bodies: Record<string, any>[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_u, init) => {
      bodies.push(JSON.parse(String(init!.body)));
      return new Response(JSON.stringify({ messageId: 'm' }), { status: 201 });
    });
    return { mailer: new ActivityMailer(new BrevoMailer('k', 'Datonum <hello@datonum.com>'), env), bodies };
  }
  const msg = (to: string, cc?: string[]) => ({ to, ...(cc ? { cc } : {}), subject: 'S', html: layout('S', [p('Body')]), text: 'Body\n', tags: ['t'] });

  it('nobody consented: every recipient false, no footer, the layout mark removed', async () => {
    const to = fresh();
    await insertUser(to);
    const { mailer, bodies } = brevo();
    await mailer.send(msg(to, ['AP@acme.example']));
    expect(bodies[0]!.to).toEqual([{ email: to, contactPixelTrackingConsent: false }]);
    expect(bodies[0]!.cc).toEqual([{ email: 'AP@acme.example', contactPixelTrackingConsent: false }]);
    expect(bodies[0]!.htmlContent).not.toContain(FOOTER);
    expect(bodies[0]!.htmlContent).not.toContain('datonum:email-activity');
    expect(bodies[0]!.textContent).toBe('Body\n');
  });

  it('the one recipient consented: true, footer with their revoke link', async () => {
    const to = fresh();
    const id = await insertUser(to, true);
    const { mailer, bodies } = brevo();
    await mailer.send(msg(to.toUpperCase()));
    expect(bodies[0]!.to).toEqual([{ email: to.toUpperCase(), contactPixelTrackingConsent: true }]);
    expect(bodies[0]!).not.toHaveProperty('cc');
    const url = emailActivityUrl(env, id);
    expect(bodies[0]!.textContent).toBe(`Body\n\n${FOOTER} ${url}\n`);
    expect(bodies[0]!.htmlContent).toContain(FOOTER);
    expect(bodies[0]!.htmlContent).toContain(`href="${url.replace(/&/g, '&amp;')}"`);
  });

  it('a message with a copy goes out untracked for everyone: the `to` person consented, the copied address did not (review I1)', async () => {
    const to = fresh();
    await insertUser(to, true);
    const { mailer, bodies } = brevo();
    await mailer.send(msg(to, ['billing@acme.example']));
    expect(bodies[0]!.to).toEqual([{ email: to, contactPixelTrackingConsent: false }]);
    expect(bodies[0]!.cc).toEqual([{ email: 'billing@acme.example', contactPixelTrackingConsent: false }]);
    expect(bodies[0]!.textContent).toBe('Body\n');
    expect(bodies[0]!.htmlContent).not.toContain(FOOTER);
    expect(bodies[0]!.htmlContent).not.toContain('datonum:email-activity');
  });

  it('a consenting copied address is not tracked either, and nobody gets a footer', async () => {
    const to = fresh();
    await insertUser(to);
    const cc = fresh();
    await insertUser(cc, true);
    const { mailer, bodies } = brevo();
    await mailer.send(msg(to, [cc]));
    expect(bodies[0]!.to[0].contactPixelTrackingConsent).toBe(false);
    expect(bodies[0]!.cc[0].contactPixelTrackingConsent).toBe(false);
    expect(bodies[0]!.textContent).not.toContain(FOOTER);
  });

  it('a copy of the same address (any case) is still one recipient', async () => {
    const to = fresh();
    await insertUser(to, true);
    const { mailer, bodies } = brevo();
    await mailer.send(msg(to, [to.toUpperCase()]));
    expect(bodies[0]!.to[0].contactPixelTrackingConsent).toBe(true);
    expect(bodies[0]!.textContent).toContain(FOOTER);
  });

  it('with a marketing footer too, the activity line comes after it (html and text)', async () => {
    const to = fresh();
    const id = await insertUser(to, true);
    const mf = marketingFooter(unsubscribeUrl(env, id));
    const mem = new MemoryMailer();
    await new ActivityMailer(mem, env).send({ to, subject: 'S', html: layout('S', [p('Body'), mf.block]), text: `Body\n\n${mf.text}\n`, tags: [] });
    const m = mem.sent[0]!;
    expect(m.html.indexOf(FOOTER)).toBeGreaterThan(m.html.indexOf('Unsubscribe'));
    expect(m.text.indexOf(FOOTER)).toBeGreaterThan(m.text.indexOf('Unsubscribe: '));
    expect(m.activity).toEqual({ [to]: true });
  });

  it('a sign-in code to an address without consent goes out false (codes are no exception, only consent decides)', async () => {
    const email = fresh();
    await raw(ORIGIN + '/api/auth/code', { method: 'POST', headers: { Origin: ORIGIN, 'content-type': 'application/json', 'CF-Connecting-IP': '198.51.100.250' }, body: JSON.stringify({ email, purpose: 'sign-in' }) });
    const m = testMailer.sent.at(-1)!;
    expect(m.to).toBe(email);
    expect(m.activity).toEqual({ [email]: false });
    expect(m.text).not.toContain(FOOTER);
  });

  it('mailerFor always puts ActivityMailer in front', () => {
    expect(mailerFor(env)).toBeInstanceOf(ActivityMailer);
  });

  it('setEmailActivity writes only a change', async () => {
    const id = await insertUser(fresh());
    expect(await setEmailActivity(env.DB, id, false, EMAIL_ACTIVITY_VERSION, 1)).toBe(false);
    expect(await setEmailActivity(env.DB, id, true, EMAIL_ACTIVITY_VERSION, 2)).toBe(true);
    expect(await setEmailActivity(env.DB, id, true, EMAIL_ACTIVITY_VERSION, 3)).toBe(false);
    expect((await row(id))!.at).toBe(2);
  });
});
