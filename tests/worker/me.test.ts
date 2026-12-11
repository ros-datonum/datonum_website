import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { call as fetchApi, env } from './env';
import { beforeEach, describe, expect, it } from 'vitest';
import { testMailer } from '../../worker/lib/mailer';
import { sha256Hex } from '../../worker/lib/session';
import { deleteAccount } from '../../worker/lib/accounts';
import type { Env } from '../../worker/env';
import { ORIGIN, call, fresh, signIn } from './helpers';

const CHROME_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const SAFARI_IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

type Profile = {
  id: string; email: string; name: string | null; company: string | null;
  productUpdates: boolean; measurementEmails: boolean; identities: { provider: string; email: string | null }[];
};
const profile = async (cookie: string) => (await (await call('GET', '/api/me', undefined, cookie)).json()) as Profile;
const lastCode = () => {
  const m = /(\d{3}) (\d{3})/.exec(testMailer.sent.at(-1)!.text)!;
  return m[1]! + m[2]!;
};
const noLimits = () => env.DB.prepare('delete from rate_events').run();
const userId = async (email: string) => (await env.DB.prepare('select id from users where email = ?').bind(email).first<{ id: string }>())!.id;

beforeEach(async () => {
  testMailer.reset();
  let cursor: string | undefined;
  do {
    const objs = await env.FILES.list({ cursor });
    if (objs.objects.length) await env.FILES.delete(objs.objects.map((o) => o.key));
    cursor = objs.truncated ? objs.cursor : undefined;
  } while (cursor);
  for (const t of ['workflows', 'sessions', 'email_codes', 'rate_events', 'identities', 'pending_identities', 'users']) await env.DB.prepare(`delete from ${t}`).run();
});

describe('profile', () => {
  it('needs a session', async () => {
    expect((await call('GET', '/api/me')).status).toBe(401);
    expect((await call('PATCH', '/api/me', { name: 'x' })).status).toBe(401);
  });

  it('returns the profile with defaults and the linked providers', async () => {
    const { email, cookie } = await signIn();
    await env.DB.prepare('insert into identities (provider, subject, user_id, email) values (?, ?, ?, ?)').bind('google', 'g-1', await userId(email), email).run();
    expect(await profile(cookie)).toMatchObject({
      email, name: null, company: null, productUpdates: false, measurementEmails: true,
      identities: [{ provider: 'google', email }],
    });
  });

  it('edits persist, are trimmed, and an empty string clears', async () => {
    const { cookie } = await signIn();
    const res = await call('PATCH', '/api/me', { name: '  Ros Example ', company: 'Acme Automation', productUpdates: true, measurementEmails: false }, cookie);
    expect(res.status).toBe(200);
    expect(await profile(cookie)).toMatchObject({ name: 'Ros Example', company: 'Acme Automation', productUpdates: true, measurementEmails: false });
    // The session probe shows the new name too.
    const probe = (await (await call('GET', '/api/auth/me', undefined, cookie)).json()) as { user: { name: string } };
    expect(probe.user.name).toBe('Ros Example');
    await call('PATCH', '/api/me', { company: '   ' }, cookie);
    expect((await profile(cookie)).company).toBeNull();
    expect((await profile(cookie)).name).toBe('Ros Example');
  });

  it('rejects wrong types, over-long values and cannot change the email or id', async () => {
    const { email, cookie } = await signIn();
    expect((await call('PATCH', '/api/me', { name: 5 }, cookie)).status).toBe(400);
    expect((await call('PATCH', '/api/me', { productUpdates: 'yes' }, cookie)).status).toBe(400);
    expect((await call('PATCH', '/api/me', { name: 'x'.repeat(201) }, cookie)).status).toBe(400);
    await call('PATCH', '/api/me', { email: 'evil@acme.io', id: 'zzz', name: 'a\u0000b‮c' }, cookie);
    const p = await profile(cookie);
    expect(p.email).toBe(email);
    expect(p.name).toBe('abc');
  });

  it('refuses a cross-origin write', async () => {
    const { cookie } = await signIn();
    const res = await fetchApi(ORIGIN + '/api/me', { method: 'PATCH', headers: { Origin: 'https://evil.example', 'content-type': 'application/json', cookie }, body: '{"name":"x"}' });
    expect(res.status).toBe(403);
  });
});

describe('email change', () => {
  it('sends a code to the new address only, with its own copy; the old address keeps working until it is verified', async () => {
    const a = await signIn();
    const next = fresh();
    const res = await call('POST', '/api/me/email', { newEmail: next }, a.cookie);
    expect(res.status).toBe(202);
    expect(testMailer.sent).toHaveLength(1);
    const code = lastCode();
    const mail = testMailer.sent[0]!;
    expect(mail.to).toBe(next);
    expect(mail.subject).toMatch(/^Confirm your new Datonum email: \d{3} \d{3}$/);
    expect(mail.text).not.toMatch(/sign-in code/i);

    expect((await profile(a.cookie)).email).toBe(a.email);
    // The old address still signs in.
    await noLimits();
    const again = await signIn(a.email);
    expect((await profile(again.cookie)).email).toBe(a.email);

    // A wrong code changes nothing.
    const bad = await call('POST', '/api/me/email/verify', { newEmail: next, code: '000000' }, a.cookie);
    expect(bad.status).toBe(400);
    expect((await profile(a.cookie)).email).toBe(a.email);

    const ok = await call('POST', '/api/me/email/verify', { newEmail: next, code }, a.cookie);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { email: string }).email).toBe(next);
    expect((await profile(a.cookie)).email).toBe(next);
    // Existing sessions stay valid, both of them.
    expect((await profile(again.cookie)).email).toBe(next);
    // The code is single use.
    expect((await call('POST', '/api/me/email/verify', { newEmail: next, code: '123456' }, a.cookie)).status).toBe(400);
  });

  it('409 email_in_use when another account has the address, and sends nothing', async () => {
    const a = await signIn();
    const b = await signIn();
    testMailer.reset();
    await noLimits();
    const res = await call('POST', '/api/me/email', { newEmail: b.email.toUpperCase() }, a.cookie);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'email_in_use' });
    expect(testMailer.sent).toHaveLength(0);
  });

  it('409 at verify when the address was taken meanwhile; identities and workflows stay attached', async () => {
    const a = await signIn();
    const next = fresh();
    await env.DB.prepare('insert into identities (provider, subject, user_id, email) values (?, ?, ?, ?)').bind('google', 'g-2', await userId(a.email), a.email).run();
    await call('POST', '/api/me/email', { newEmail: next }, a.cookie);
    const code = lastCode();
    await noLimits();
    await signIn(next); // someone signs up with it first
    const res = await call('POST', '/api/me/email/verify', { newEmail: next, code }, a.cookie);
    expect(res.status).toBe(409);
    expect((await profile(a.cookie)).email).toBe(a.email);
    expect((await profile(a.cookie)).identities).toHaveLength(1);
  });

  it('keeps identities after a successful change', async () => {
    const a = await signIn();
    const next = fresh();
    await env.DB.prepare('insert into identities (provider, subject, user_id, email) values (?, ?, ?, ?)').bind('google', 'g-3', await userId(a.email), a.email).run();
    await call('POST', '/api/me/email', { newEmail: next }, a.cookie);
    await call('POST', '/api/me/email/verify', { newEmail: next, code: lastCode() }, a.cookie);
    expect((await profile(a.cookie)).identities.map((i) => i.provider)).toEqual(['google']);
  });

  it('needs a session, a valid address, a different address and the same origin; a code for another address does not work', async () => {
    expect((await call('POST', '/api/me/email', { newEmail: fresh() })).status).toBe(401);
    expect((await call('POST', '/api/me/email/verify', { newEmail: fresh(), code: '123456' })).status).toBe(401);
    const a = await signIn();
    expect((await call('POST', '/api/me/email', { newEmail: 'nope' }, a.cookie)).status).toBe(400);
    expect((await call('POST', '/api/me/email', { newEmail: a.email }, a.cookie)).status).toBe(400);
    const x = fresh();
    await call('POST', '/api/me/email', { newEmail: x }, a.cookie);
    const code = lastCode();
    expect((await call('POST', '/api/me/email/verify', { newEmail: fresh(), code }, a.cookie)).status).toBe(400);
    const cross = await fetchApi(ORIGIN + '/api/me/email', { method: 'POST', headers: { Origin: 'https://evil.example', 'content-type': 'application/json', cookie: a.cookie }, body: JSON.stringify({ newEmail: fresh() }) });
    expect(cross.status).toBe(403);
  });

  it('the public code route still refuses change-email', async () => {
    const res = await call('POST', '/api/auth/code', { email: fresh(), purpose: 'change-email' });
    expect(res.status).toBe(400);
  });

  it('applies the code rate limits', async () => {
    const a = await signIn();
    const x = fresh();
    expect((await call('POST', '/api/me/email', { newEmail: x }, a.cookie)).status).toBe(202);
    const again = await call('POST', '/api/me/email', { newEmail: x }, a.cookie);
    expect(again.status).toBe(429);
    expect(again.headers.get('retry-after')).toBeTruthy();
  });
});

describe('sessions', () => {
  async function signInWith(email: string, ua: string, cf: Record<string, string>) {
    const ip = `198.51.100.${Math.floor(Math.random() * 200) + 1}`;
    const h = { Origin: ORIGIN, 'content-type': 'application/json', 'CF-Connecting-IP': ip, 'User-Agent': ua };
    await fetchApi(ORIGIN + '/api/auth/code', { method: 'POST', headers: h, body: JSON.stringify({ email, purpose: 'sign-in' }) });
    const res = await fetchApi(ORIGIN + '/api/auth/verify', { method: 'POST', headers: h, body: JSON.stringify({ email, code: lastCode() }), cf } as RequestInit);
    return res.headers.get('set-cookie')!.split(';')[0]!;
  }

  it('lists this device first-class: id, device, place, lastSeen, current; no token or hash', async () => {
    const email = fresh();
    const first = await signInWith(email, CHROME_MAC, { city: 'Alicante', country: 'ES' });
    await noLimits();
    const second = await signInWith(email, SAFARI_IOS, { city: 'Madrid', country: 'ES' });
    const res = await call('GET', '/api/me/sessions', undefined, first);
    expect(res.status).toBe(200);
    const text = await res.text();
    const rows = JSON.parse(text) as { id: string; device: string; place: string; lastSeen: number; current: boolean }[];
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.current)).toHaveLength(1);
    const mine = rows.find((r) => r.current)!;
    expect(mine).toMatchObject({ device: 'Chrome on macOS' });
    expect(typeof mine.lastSeen).toBe('number');
    expect(Object.keys(mine).sort()).toEqual(['current', 'device', 'id', 'lastSeen', 'place']);
    const other = rows.find((r) => !r.current)!;
    expect(other.device).toBe('Safari on iOS');
    expect(other.id).not.toBe(mine.id);
    // Neither the cookie token nor its stored hash leaks.
    const hashes = (await env.DB.prepare('select id_hash from sessions').all<{ id_hash: string }>()).results.map((r) => r.id_hash);
    for (const h of hashes) expect(text).not.toContain(h);
    for (const c of [first, second]) expect(text).not.toContain(c.split('=')[1]!);
    for (const r of rows) expect(r.id).toMatch(/^[0-9a-f]{12}$/);
    // The other session sees the roles swapped.
    const back = (await (await call('GET', '/api/me/sessions', undefined, second)).json()) as typeof rows;
    expect(back.find((r) => r.current)!.id).toBe(other.id);
  });

  it('needs a session', async () => {
    expect((await call('GET', '/api/me/sessions')).status).toBe(401);
    expect((await call('DELETE', '/api/me/sessions')).status).toBe(401);
  });

  it('updates last_seen at most once an hour', async () => {
    const { cookie } = await signIn();
    const set = (v: number) => env.DB.prepare('update sessions set last_seen = ?').bind(v).run();
    const get = async () => (await env.DB.prepare('select last_seen as v from sessions').first<{ v: number }>())!.v;
    const old = Date.now() - 2 * 3_600_000;
    await set(old);
    await call('GET', '/api/me', undefined, cookie);
    const bumped = await get();
    expect(bumped).toBeGreaterThan(old + 3_600_000);
    await set(bumped - 60_000);
    await call('GET', '/api/me', undefined, cookie);
    expect(await get()).toBe(bumped - 60_000);
  });

  it('the hourly session bump also moves users.last_seen_at', async () => {
    const { email, cookie } = await signIn();
    await env.DB.prepare('update sessions set last_seen = ?').bind(Date.now() - 2 * 3_600_000).run();
    await env.DB.prepare('update users set last_seen_at = 1 where email = ?').bind(email).run();
    await call('GET', '/api/me', undefined, cookie);
    const seen = async () => (await env.DB.prepare('select last_seen_at as v from users where email = ?').bind(email).first<{ v: number }>())!.v;
    const bumped = await seen();
    expect(bumped).toBeGreaterThan(Date.now() - 60_000);
    // Within the hour nothing is written.
    await env.DB.prepare('update users set last_seen_at = 5 where email = ?').bind(email).run();
    await call('GET', '/api/me', undefined, cookie);
    expect(await seen()).toBe(5);
  });

  it('sign out of all devices ends every session including this one, and clears the cookie', async () => {
    const email = fresh();
    const a = await signIn(email);
    await noLimits();
    const b = await signIn(email);
    const other = await signIn();
    const res = await call('DELETE', '/api/me/sessions', undefined, a.cookie);
    expect(res.status).toBe(204);
    expect(res.headers.get('set-cookie')).toMatch(/Max-Age=0/);
    expect((await call('GET', '/api/me', undefined, a.cookie)).status).toBe(401);
    expect((await call('GET', '/api/me', undefined, b.cookie)).status).toBe(401);
    expect((await call('GET', '/api/me', undefined, other.cookie)).status).toBe(200);
  });
});

describe('disconnecting a provider', () => {
  it('leaves email code sign-in working', async () => {
    const a = await signIn();
    await env.DB.prepare('insert into identities (provider, subject, user_id, email) values (?, ?, ?, ?)').bind('google', 'g-9', await userId(a.email), a.email).run();
    expect((await call('DELETE', '/api/me/identities/google', undefined, a.cookie)).status).toBe(204);
    expect((await profile(a.cookie)).identities).toEqual([]);
    await noLimits();
    const again = await signIn(a.email);
    expect((await profile(again.cookie)).email).toBe(a.email);
  });
});

describe('delete account', () => {
  async function seed(email: string) {
    const id = await userId(email);
    for (let i = 0; i < 3; i++) {
      const key = `u/${id}/workflows/w${i}.json`;
      await env.FILES.put(key, '{}');
      await env.DB.prepare('insert into workflows (id, user_id, key, name, r2_key, created_at) values (?, ?, ?, ?, ?, ?)').bind(`w${id}${i}`, id, `k${i}`, 'wf', key, Date.now()).run();
    }
    await env.DB.prepare('insert into identities (provider, subject, user_id, email) values (?, ?, ?, ?)').bind('google', `g-${id}`, id, email).run();
    await env.DB.prepare('insert into pending_identities (provider, subject, email, token_hash, expires_at) values (?, ?, ?, ?, ?)').bind('microsoft', `m-${id}`, email, 'h', Date.now() + 1000).run();
    return id;
  }
  const rows = async (table: string, col: string, v: string) => (await env.DB.prepare(`select count(*) as n from ${table} where ${col} = ?`).bind(v).first<{ n: number }>())!.n;

  it('removes every row and the R2 prefix, clears the cookie, keeps other accounts, and sign-in starts a new empty account', async () => {
    const a = await signIn();
    const b = await signIn();
    await noLimits();
    await signIn(a.email); // a second session
    const idA = await seed(a.email);
    const idB = await seed(b.email);

    const res = await call('DELETE', '/api/me', undefined, a.cookie);
    expect(res.status).toBe(204);
    expect(res.headers.get('set-cookie')).toMatch(/Max-Age=0/);

    expect((await env.FILES.list({ prefix: `u/${idA}/` })).objects).toHaveLength(0);
    for (const [t, c] of [['users', 'id'], ['sessions', 'user_id'], ['identities', 'user_id'], ['workflows', 'user_id']] as const) expect(await rows(t, c, idA)).toBe(0);
    expect(await rows('pending_identities', 'email', a.email)).toBe(0);
    expect(await rows('email_codes', 'email', a.email)).toBe(0);
    expect((await call('GET', '/api/me', undefined, a.cookie)).status).toBe(401);

    // The other account is untouched.
    expect((await env.FILES.list({ prefix: `u/${idB}/` })).objects).toHaveLength(3);
    expect(await rows('workflows', 'user_id', idB)).toBe(3);
    expect((await call('GET', '/api/me', undefined, b.cookie)).status).toBe(200);

    await noLimits();
    const again = await signIn(a.email);
    const p = await profile(again.cookie);
    expect(p.id).not.toBe(idA);
    const wf = (await (await call('GET', '/api/workflows', undefined, again.cookie)).json()) as unknown[];
    expect(wf).toEqual([]);
  });

  it('needs a session and the same origin', async () => {
    expect((await call('DELETE', '/api/me')).status).toBe(401);
    const a = await signIn();
    const cross = await fetchApi(ORIGIN + '/api/me', { method: 'DELETE', headers: { Origin: 'https://evil.example', cookie: a.cookie } });
    expect(cross.status).toBe(403);
    expect((await call('GET', '/api/me', undefined, a.cookie)).status).toBe(200);
  });

  it('deleteAccount pages through more than one R2 listing', async () => {
    const a = await signIn();
    const id = await userId(a.email);
    for (let i = 0; i < 1005; i++) await env.FILES.put(`u/${id}/extra/${i}.txt`, 'x');
    await deleteAccount(env as unknown as Env, id);
    expect((await env.FILES.list({ prefix: `u/${id}/` })).objects).toHaveLength(0);
    expect(await rows('users', 'id', id)).toBe(0);
  }, 60_000);
});

describe('BA2: temp files', () => {
  it('a leftover .tmp-* under the user prefix is gone after deleteAccount', async () => {
    const a = await signIn();
    const id = await userId(a.email);
    await env.FILES.put(`u/${id}/w1/workflow.json`, '{}');
    const root = (env.FILES as unknown as { root: string }).root;
    mkdirSync(join(root, 'u', id, 'w1'), { recursive: true });
    writeFileSync(join(root, 'u', id, 'w1', '.tmp-deadbeef'), 'prompt text');
    writeFileSync(join(root, 'u', id, '.tmp-cafe'), 'prompt text');
    await deleteAccount(env as unknown as Env, id);
    expect(existsSync(join(root, 'u', id))).toBe(false);
  });
});

describe('review fixes (rulings AB, AC, AD)', () => {
  it('AB: a wrong code answers the same for an address with an account and one without', async () => {
    const a = await signIn();
    const b = await signIn();
    const free = fresh();
    const r1 = await call('POST', '/api/me/email/verify', { newEmail: b.email, code: '000000' }, a.cookie);
    const r2 = await call('POST', '/api/me/email/verify', { newEmail: free, code: '000000' }, a.cookie);
    expect(r1.status).toBe(400);
    expect(r2.status).toBe(400);
    expect(await r1.json()).toEqual(await r2.json());
  });

  it('AB: repeated "is this address taken" lookups are throttled with 429', async () => {
    const a = await signIn();
    const b = await signIn();
    await noLimits();
    expect((await call('POST', '/api/me/email', { newEmail: b.email }, a.cookie)).status).toBe(409);
    const again = await call('POST', '/api/me/email', { newEmail: b.email }, a.cookie);
    expect(again.status).toBe(429);
    expect(again.headers.get('retry-after')).toBeTruthy();
  });

  it('AB: lookups across many addresses hit the per-network limit', async () => {
    const a = await signIn();
    const b = await signIn();
    let last = 0;
    for (let i = 0; i < 25; i++) {
      const res = await fetchApi(ORIGIN + '/api/me/email', { method: 'POST', headers: { Origin: ORIGIN, 'content-type': 'application/json', cookie: a.cookie, 'CF-Connecting-IP': '203.0.113.77' }, body: JSON.stringify({ newEmail: i === 0 ? b.email : fresh() }) });
      last = res.status;
      if (last === 429) break;
    }
    expect(last).toBe(429);
  });

  it('AC: the old address gets a notice with a masked new address and no links; a mail failure does not undo the change', async () => {
    const a = await signIn('ros@acme.io');
    const next = 'new.person@acme.io';
    await call('POST', '/api/me/email', { newEmail: next }, a.cookie);
    const code = lastCode();
    testMailer.reset();
    const ok = await call('POST', '/api/me/email/verify', { newEmail: next, code }, a.cookie);
    expect(ok.status).toBe(200);
    expect(testMailer.sent).toHaveLength(1);
    const m = testMailer.sent[0]!;
    expect(m.to).toBe('ros@acme.io');
    expect(m.subject).toBe('Your Datonum email was changed');
    expect(m.text).toContain('n…@acme.io');
    expect(m.text).not.toContain('new.person');
    expect(m.text).toContain('reply to this email');
    expect(m.text + m.html).not.toMatch(/https?:\/\//);

    // A failing mailer: the change still stands.
    const b = await signIn();
    const next2 = fresh();
    await call('POST', '/api/me/email', { newEmail: next2 }, b.cookie);
    const code2 = lastCode();
    const orig = testMailer.send.bind(testMailer);
    testMailer.send = async () => { throw new Error('down'); };
    try {
      const res = await call('POST', '/api/me/email/verify', { newEmail: next2, code: code2 }, b.cookie);
      expect(res.status).toBe(200);
    } finally {
      testMailer.send = orig;
    }
    expect((await profile(b.cookie)).email).toBe(next2);
  });

  it('AD: a pending change is bound to its account: another account cannot verify it, replace it or burn its attempts', async () => {
    const a = await signIn();
    const b = await signIn();
    const x = fresh();
    await call('POST', '/api/me/email', { newEmail: x }, a.cookie);
    const code = lastCode();
    await noLimits();
    // B cannot use A's code, and wrong guesses by B do not touch A's attempts.
    for (let i = 0; i < 6; i++) expect((await call('POST', '/api/me/email/verify', { newEmail: x, code }, b.cookie)).status).toBe(400);
    for (let i = 0; i < 6; i++) await call('POST', '/api/me/email/verify', { newEmail: x, code: '000000' }, b.cookie);
    // B asking for the same address does not invalidate A's code.
    await call('POST', '/api/me/email', { newEmail: x }, b.cookie);
    const ok = await call('POST', '/api/me/email/verify', { newEmail: x, code }, a.cookie);
    expect(ok.status).toBe(200);
    expect((await profile(a.cookie)).email).toBe(x);
  });

  it('AD: a database failure at the update is an error, not "email in use"', async () => {
    const a = await signIn();
    const x = fresh();
    await call('POST', '/api/me/email', { newEmail: x }, a.cookie);
    const code = lastCode();
    await env.DB.exec(`create or replace function boom() returns trigger language plpgsql as $$ begin raise exception 'disk on fire'; end $$;
      create trigger boom before update of email on users for each row execute function boom()`);
    try {
      const res = await call('POST', '/api/me/email/verify', { newEmail: x, code }, a.cookie);
      expect(res.status).toBe(500);
    } finally {
      await env.DB.exec('drop trigger boom on users');
    }
    expect((await profile(a.cookie)).email).toBe(a.email);
  });

  it('AD: disconnecting a provider that is not linked answers 404 not_linked', async () => {
    const a = await signIn();
    const res = await call('DELETE', '/api/me/identities/google', undefined, a.cookie);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_linked' });
  });

  it('AD: the sessions list puts this device first, whatever the order of use', async () => {
    const email = fresh();
    const first = await signIn(email);
    await noLimits();
    const second = await signIn(email);
    const base = Date.now();
    for (const [viewer, other] of [[first, second], [second, first]] as const) {
      // The other device is the more recently used one; this device still comes first.
      await env.DB.prepare('update sessions set last_seen = ?').bind(base).run();
      await env.DB.prepare('update sessions set last_seen = ? where id_hash = ?').bind(base + 1000, await sha256Hex(other.cookie.split('=')[1]!)).run();
      const rows = (await (await call('GET', '/api/me/sessions', undefined, viewer.cookie)).json()) as { current: boolean }[];
      expect(rows.map((r) => r.current)).toEqual([true, false]);
    }
  });

  it('a sign-in code fails at /api/me/email/verify, and a change-email code fails at /api/auth/verify', async () => {
    const a = await signIn();
    const x = fresh();
    // A sign-in code for x.
    await fetchApi(ORIGIN + '/api/auth/code', { method: 'POST', headers: { Origin: ORIGIN, 'content-type': 'application/json', 'CF-Connecting-IP': '198.51.100.201' }, body: JSON.stringify({ email: x, purpose: 'sign-in' }) });
    const signInCode = lastCode();
    expect((await call('POST', '/api/me/email/verify', { newEmail: x, code: signInCode }, a.cookie)).status).toBe(400);
    expect((await profile(a.cookie)).email).toBe(a.email);
    // A change-email code for y.
    const y = fresh();
    await call('POST', '/api/me/email', { newEmail: y }, a.cookie);
    const changeCode = lastCode();
    expect((await call('POST', '/api/auth/verify', { email: y, code: changeCode })).status).toBe(400);
    expect((await env.DB.prepare('select count(*) as n from users where email = ?').bind(y).first<{ n: number }>())!.n).toBe(0);
  });
});
