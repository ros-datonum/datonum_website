import { env, SELF } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { testMailer } from '../../worker/lib/mailer';
import { issueCode, networkId, normalizeEmail } from '../../worker/lib/codes';

const ORIGIN = 'https://datonum.com';
const CHROME_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

type Opts = { ip?: string; ua?: string; cookie?: string; cf?: Record<string, string> };

function post(path: string, body: unknown, o: Opts = {}) {
  const headers: Record<string, string> = { Origin: ORIGIN, 'content-type': 'application/json' };
  if (o.ip) headers['CF-Connecting-IP'] = o.ip;
  if (o.ua) headers['User-Agent'] = o.ua;
  if (o.cookie) headers.cookie = o.cookie;
  return SELF.fetch(ORIGIN + path, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    ...(o.cf ? { cf: o.cf } : {}),
  } as RequestInit);
}

function get(path: string, cookie?: string) {
  return SELF.fetch(ORIGIN + path, { headers: cookie ? { cookie } : {} });
}

const lastCode = () => {
  const m = /(\d{3}) (\d{3})/.exec(testMailer.sent.at(-1)!.text)!;
  return m[1]! + m[2]!;
};

async function hmacHex(key: string, msg: string) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

let n = 0;
const fresh = () => `user${++n}@acme.io`;
const freshIp = () => `203.0.113.${(++n % 250) + 1}`;

const cookieOf = (res: Response) => res.headers.get('set-cookie')!.split(';')[0]!;

async function signIn(email = fresh(), o: Opts = {}) {
  const ip = o.ip ?? freshIp();
  await post('/api/auth/code', { email, purpose: 'sign-in' }, { ...o, ip });
  const res = await post('/api/auth/verify', { email, code: lastCode() }, { ...o, ip });
  return { res, email, cookie: cookieOf(res) };
}

beforeEach(async () => {
  testMailer.reset();
  for (const t of ['sessions', 'email_codes', 'rate_events', 'identities', 'users']) {
    await env.DB.prepare(`delete from ${t}`).run();
  }
});

describe('normalizeEmail', () => {
  it('trims and lowercases', () => expect(normalizeEmail('  Ros@Acme.io ')).toBe('ros@acme.io'));
  it('rejects bad shapes', () => {
    for (const bad of ['', 'nope', 'a@b', 'a@@b.co', 'a@b@c.co', '@b.co', 'a@.co', 'a@b.', 'a b@c.co']) {
      expect(normalizeEmail(bad), bad).toBeNull();
    }
  });
  it('rejects over 254 chars', () => {
    expect(normalizeEmail('a'.repeat(250) + '@b.co')).toBeNull();
    expect(normalizeEmail('a'.repeat(240) + '@b.co')).not.toBeNull();
  });
});

describe('POST /api/auth/code', () => {
  it('sends a 6-digit code by email and answers 202 with resendAfter', async () => {
    const email = fresh();
    const res = await post('/api/auth/code', { email, purpose: 'sign-in' }, { ip: freshIp() });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ resendAfter: 30 });
    expect(testMailer.sent).toHaveLength(1);
    expect(testMailer.sent[0]!.to).toBe(email);
    expect(lastCode()).toMatch(/^\d{6}$/);
  });

  it('never puts the code in the response', async () => {
    const res = await post('/api/auth/code', { email: fresh(), purpose: 'sign-in' }, { ip: freshIp() });
    expect(await res.text()).not.toContain(lastCode());
  });

  it('stores only HMAC-SHA256(CODE_PEPPER, email:code)', async () => {
    const email = fresh();
    await post('/api/auth/code', { email, purpose: 'sign-in' }, { ip: freshIp() });
    const code = lastCode();
    const row = await env.DB.prepare('select * from email_codes where email = ?').bind(email).first<Record<string, unknown>>();
    expect(row!.code_hash).toBe(await hmacHex('test-pepper', `${email}:${code}`));
    expect(JSON.stringify(row)).not.toContain(code);
    expect(row!.purpose).toBe('sign-in');
    expect(row!.attempts).toBe(0);
  });

  it('400 bad_email for a malformed address and sends nothing', async () => {
    const res = await post('/api/auth/code', { email: 'nope', purpose: 'sign-in' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'bad_email' });
    expect(testMailer.sent).toHaveLength(0);
  });

  it("the public route refuses purpose 'change-email' with bad_purpose and sends nothing", async () => {
    const res = await post('/api/auth/code', { email: fresh(), purpose: 'change-email' }, { ip: freshIp() });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'bad_purpose' });
    expect(testMailer.sent).toHaveLength(0);
  });

  it('400 for an unknown purpose or a non-JSON body', async () => {
    expect((await post('/api/auth/code', { email: fresh(), purpose: 'x' })).status).toBe(400);
    const res = await SELF.fetch(ORIGIN + '/api/auth/code', { method: 'POST', headers: { Origin: ORIGIN }, body: 'nope' });
    expect(res.status).toBe(400);
  });

  it('a second request within 30 s is 429 with retryAfter', async () => {
    const email = fresh();
    await post('/api/auth/code', { email, purpose: 'sign-in' }, { ip: freshIp() });
    const res = await post('/api/auth/code', { email, purpose: 'sign-in' }, { ip: freshIp() });
    expect(res.status).toBe(429);
    const body = (await res.json()) as { error: string; retryAfter: number };
    expect(body.error).toBe('too_many');
    expect(body.retryAfter).toBeGreaterThan(0);
    expect(body.retryAfter).toBeLessThanOrEqual(30);
    expect(testMailer.sent).toHaveLength(1);
  });

  it('the 6th request in an hour for one address is 429', async () => {
    const email = fresh();
    for (let i = 0; i < 5; i++) {
      // age the previous events past the 30 s window, but keep them inside the hour
      await env.DB.prepare('update rate_events set at = at - 60000').run();
      const ok = await post('/api/auth/code', { email, purpose: 'sign-in' }, { ip: freshIp() });
      expect(ok.status, `request ${i + 1}`).toBe(202);
    }
    await env.DB.prepare('update rate_events set at = at - 60000').run();
    const res = await post('/api/auth/code', { email, purpose: 'sign-in' }, { ip: freshIp() });
    expect(res.status).toBe(429);
    const body = (await res.json()) as { retryAfter: number };
    expect(body.retryAfter).toBeGreaterThan(30);
    expect(testMailer.sent).toHaveLength(5);
  });

  it('events older than an hour stop counting and are pruned', async () => {
    const email = fresh();
    for (let i = 0; i < 5; i++) {
      await env.DB.prepare('update rate_events set at = at - 60000').run();
      await post('/api/auth/code', { email, purpose: 'sign-in' }, { ip: freshIp() });
    }
    await env.DB.prepare('update rate_events set at = at - 3600000').run();
    const res = await post('/api/auth/code', { email, purpose: 'sign-in' }, { ip: freshIp() });
    expect(res.status).toBe(202);
    await env.DB.prepare('update rate_events set at = at - 90000000').run();
    await post('/api/auth/code', { email: fresh(), purpose: 'sign-in' }, { ip: freshIp() });
    const left = await env.DB.prepare('select count(*) as c from rate_events').first<{ c: number }>();
    expect(left!.c).toBe(2);
  });

  it('the 21st request in an hour from one IP is 429, and the IP is stored only hashed', async () => {
    const ip = '198.51.100.7';
    for (let i = 0; i < 20; i++) {
      const ok = await post('/api/auth/code', { email: fresh(), purpose: 'sign-in' }, { ip });
      expect(ok.status, `request ${i + 1}`).toBe(202);
    }
    const res = await post('/api/auth/code', { email: fresh(), purpose: 'sign-in' }, { ip });
    expect(res.status).toBe(429);
    expect(((await res.json()) as { retryAfter: number }).retryAfter).toBeGreaterThan(0);
    const keys = (await env.DB.prepare('select key from rate_events').all<{ key: string }>()).results.map((r) => r.key);
    expect(keys.some((k) => k.includes(ip))).toBe(false);
    expect(keys).toContain(await hmacHex('test-pepper', ip));
  });

  it('a burst of 10 parallel requests for one address gets exactly one 202 and one email', async () => {
    const email = fresh();
    const res = await Promise.all(Array.from({ length: 10 }, () => post('/api/auth/code', { email, purpose: 'sign-in' }, { ip: freshIp() })));
    expect(res.filter((r) => r.status === 202)).toHaveLength(1);
    expect(res.filter((r) => r.status === 429)).toHaveLength(9);
    expect(testMailer.sent).toHaveLength(1);
  });

  it('a burst of 30 parallel requests from one IP gets exactly 20 through', async () => {
    const ip = '198.51.100.40';
    const res = await Promise.all(Array.from({ length: 30 }, () => post('/api/auth/code', { email: fresh(), purpose: 'sign-in' }, { ip })));
    expect(res.filter((r) => r.status === 202)).toHaveLength(20);
    expect(res.filter((r) => r.status === 429)).toHaveLength(10);
    expect(testMailer.sent).toHaveLength(20);
  });

  it('a request refused by one limit does not use up a slot of the other', async () => {
    const email = fresh();
    await post('/api/auth/code', { email, purpose: 'sign-in' }, { ip: '198.51.100.50' });
    const before = await env.DB.prepare('select count(*) as c from rate_events').first<{ c: number }>();
    const res = await post('/api/auth/code', { email, purpose: 'sign-in' }, { ip: '198.51.100.50' });
    expect(res.status).toBe(429);
    const after = await env.DB.prepare('select count(*) as c from rate_events').first<{ c: number }>();
    expect(after!.c).toBe(before!.c);
  });

  it('the 11th code for one address within 24 h is 429 with a long retryAfter', async () => {
    const email = fresh();
    const key = await hmacHex('test-pepper', `email:${email}`);
    const now = Date.now();
    for (let i = 0; i < 10; i++) {
      // spread over hours 2..11 so the hourly limit is not what refuses it
      await env.DB.prepare('insert into rate_events (key, at) values (?, ?)').bind(key, now - (2 + i) * 3_600_000).run();
    }
    const res = await post('/api/auth/code', { email, purpose: 'sign-in' }, { ip: freshIp() });
    expect(res.status).toBe(429);
    const body = (await res.json()) as { error: string; retryAfter: number };
    expect(body.error).toBe('too_many');
    expect(body.retryAfter).toBeGreaterThan(3600);
    expect(testMailer.sent).toHaveLength(0);
  });

  it('IPv6 addresses share one limit per /64', async () => {
    for (let i = 0; i < 20; i++) {
      const ok = await post('/api/auth/code', { email: fresh(), purpose: 'sign-in' }, { ip: `2001:db8:1:2:${i + 1}::${i + 7}` });
      expect(ok.status).toBe(202);
    }
    const same = await post('/api/auth/code', { email: fresh(), purpose: 'sign-in' }, { ip: '2001:db8:1:2:ffff:eeee:dddd:cccc' });
    expect(same.status).toBe(429);
    const other = await post('/api/auth/code', { email: fresh(), purpose: 'sign-in' }, { ip: '2001:db8:1:3::1' });
    expect(other.status).toBe(202);
    const keys = (await env.DB.prepare('select key from rate_events').all<{ key: string }>()).results.map((r) => r.key);
    expect(keys).toContain(await hmacHex('test-pepper', 'v6:2001:db8:1:2'));
  });

  it('networkId: IPv4 unchanged, IPv6 reduced to /64, mapped IPv4 unwrapped', () => {
    expect(networkId('203.0.113.9')).toBe('203.0.113.9');
    expect(networkId('2001:DB8:0:0:1:2:3:4')).toBe('v6:2001:db8:0:0');
    expect(networkId('2001:db8::1')).toBe('v6:2001:db8:0:0');
    expect(networkId('::1')).toBe('v6:0:0:0:0');
    expect(networkId('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(networkId('')).toBe('unknown');
  });

  it('a new code invalidates older unused ones', async () => {
    const email = fresh();
    await post('/api/auth/code', { email, purpose: 'sign-in' }, { ip: freshIp() });
    const first = lastCode();
    await env.DB.prepare('update rate_events set at = at - 60000').run();
    await post('/api/auth/code', { email, purpose: 'sign-in' }, { ip: freshIp() });
    const second = lastCode();
    if (first !== second) {
      const old = await post('/api/auth/verify', { email, code: first }, { ip: freshIp() });
      expect(old.status).toBe(400);
      expect(await old.json()).toEqual({ error: 'wrong_code' });
    }
    const ok = await post('/api/auth/verify', { email, code: second }, { ip: freshIp() });
    expect(ok.status).toBe(200);
  });

  it('mail failure: 502 mail_failed and no usable code left behind', async () => {
    const email = fresh();
    const orig = testMailer.send;
    testMailer.send = async () => {
      throw new Error('smtp down');
    };
    try {
      const res = await post('/api/auth/code', { email, purpose: 'sign-in' }, { ip: freshIp() });
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ error: 'mail_failed' });
    } finally {
      testMailer.send = orig;
    }
    const c = await env.DB.prepare('select count(*) as c from email_codes where email = ? and used_at is null').bind(email).first<{ c: number }>();
    expect(c!.c).toBe(0);
  });
});

describe('POST /api/auth/verify', () => {
  it('right code: 200, user created, cookie set with the exact flags', async () => {
    const email = fresh();
    await post('/api/auth/code', { email, purpose: 'sign-in' }, { ip: freshIp() });
    const res = await post('/api/auth/verify', { email, code: lastCode() }, { ip: freshIp() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { user: Record<string, unknown>; created: boolean };
    expect(body.created).toBe(true);
    expect(body.user).toEqual({ id: expect.any(String), email, name: null, company: null });
    const cookie = res.headers.get('set-cookie')!;
    expect(cookie).toMatch(/^__Host-dn_session=[A-Za-z0-9_-]{40,};/);
    expect(cookie).toContain('Max-Age=2592000');
    expect(cookie).toContain('Path=/');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).not.toContain('Domain');
  });

  it('stores the session token only as sha256(token)', async () => {
    const { cookie } = await signIn();
    const token = cookie.split('=')[1]!;
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    const rows = (await env.DB.prepare('select id_hash from sessions').all<{ id_hash: string }>()).results;
    expect(rows.map((r) => r.id_hash)).toEqual([hex]);
  });

  it('the same code a second time is wrong_code', async () => {
    const email = fresh();
    await post('/api/auth/code', { email, purpose: 'sign-in' }, { ip: freshIp() });
    const code = lastCode();
    expect((await post('/api/auth/verify', { email, code }, { ip: freshIp() })).status).toBe(200);
    const again = await post('/api/auth/verify', { email, code }, { ip: freshIp() });
    expect(again.status).toBe(400);
    expect(await again.json()).toEqual({ error: 'wrong_code' });
  });

  it('creates the user once; a returning sign-in is created:false and updates last_seen_at', async () => {
    const email = fresh();
    const first = await signIn(email);
    expect(((await first.res.json()) as { created: boolean }).created).toBe(true);
    await env.DB.prepare('update users set last_seen_at = 1 where email = ?').bind(email).run();
    await env.DB.prepare('delete from rate_events').run();
    const second = await signIn(email);
    expect(((await second.res.json()) as { created: boolean }).created).toBe(false);
    const rows = (await env.DB.prepare('select last_seen_at from users where email = ?').bind(email).all<{ last_seen_at: number }>()).results;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.last_seen_at).toBeGreaterThan(1000);
  });

  it('Ros@Acme.io with a trailing space and ros@acme.io are the same user', async () => {
    await post('/api/auth/code', { email: ' Ros@Acme.io ', purpose: 'sign-in' }, { ip: freshIp() });
    expect(testMailer.sent[0]!.to).toBe('ros@acme.io');
    const a = await post('/api/auth/verify', { email: 'ROS@acme.io', code: lastCode() }, { ip: freshIp() });
    expect(a.status).toBe(200);
    const idA = ((await a.json()) as { user: { id: string } }).user.id;
    await env.DB.prepare('delete from rate_events').run();
    await post('/api/auth/code', { email: 'ros@acme.io', purpose: 'sign-in' }, { ip: freshIp() });
    const b = await post('/api/auth/verify', { email: 'ros@acme.io', code: lastCode() }, { ip: freshIp() });
    const bodyB = (await b.json()) as { user: { id: string }; created: boolean };
    expect(bodyB.user.id).toBe(idA);
    expect(bodyB.created).toBe(false);
  });

  it('a code after 10 minutes is expired', async () => {
    const email = fresh();
    await post('/api/auth/code', { email, purpose: 'sign-in' }, { ip: freshIp() });
    const code = lastCode();
    const row = await env.DB.prepare('select created_at, expires_at from email_codes where email = ?').bind(email).first<{ created_at: number; expires_at: number }>();
    expect(row!.expires_at - row!.created_at).toBe(600_000);
    await env.DB.prepare('update email_codes set expires_at = ? where email = ?').bind(Date.now() - 1, email).run();
    const res = await post('/api/auth/verify', { email, code }, { ip: freshIp() });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'expired' });
  });

  it('5 wrong attempts kill the code even with the right digits next', async () => {
    const email = fresh();
    await post('/api/auth/code', { email, purpose: 'sign-in' }, { ip: freshIp() });
    const code = lastCode();
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) {
      const res = await post('/api/auth/verify', { email, code: wrong }, { ip: freshIp() });
      expect(await res.json()).toEqual({ error: 'wrong_code' });
    }
    const res = await post('/api/auth/verify', { email, code }, { ip: freshIp() });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'wrong_code' });
    const users = await env.DB.prepare('select count(*) as c from users').first<{ c: number }>();
    expect(users!.c).toBe(0);
  });

  it('5 parallel verifies with the right code give exactly one 200 and one session', async () => {
    const email = fresh();
    await post('/api/auth/code', { email, purpose: 'sign-in' }, { ip: freshIp() });
    const code = lastCode();
    const res = await Promise.all(Array.from({ length: 5 }, () => post('/api/auth/verify', { email, code }, { ip: freshIp() })));
    expect(res.filter((r) => r.status === 200)).toHaveLength(1);
    expect(res.filter((r) => r.status === 400)).toHaveLength(4);
    const c = await env.DB.prepare('select count(*) as c from sessions').first<{ c: number }>();
    expect(c!.c).toBe(1);
  });

  it('20 parallel wrong guesses cap attempts at 5', async () => {
    const email = fresh();
    await post('/api/auth/code', { email, purpose: 'sign-in' }, { ip: freshIp() });
    const code = lastCode();
    const wrong = code === '000000' ? '111111' : '000000';
    const res = await Promise.all(Array.from({ length: 20 }, () => post('/api/auth/verify', { email, code: wrong }, { ip: freshIp() })));
    expect(res.every((r) => r.status === 400)).toBe(true);
    const row = await env.DB.prepare('select attempts from email_codes where email = ?').bind(email).first<{ attempts: number }>();
    expect(row!.attempts).toBe(5);
    const after = await post('/api/auth/verify', { email, code }, { ip: freshIp() });
    expect(after.status).toBe(400);
  });

  it('an unknown address or malformed code is wrong_code', async () => {
    const res = await post('/api/auth/verify', { email: fresh(), code: '123456' }, { ip: freshIp() });
    expect(await res.json()).toEqual({ error: 'wrong_code' });
    const bad = await post('/api/auth/verify', { email: 'nope', code: 'abc' }, { ip: freshIp() });
    expect(bad.status).toBe(400);
  });

  it('accepts the code typed with a space ("482 913")', async () => {
    const email = fresh();
    await post('/api/auth/code', { email, purpose: 'sign-in' }, { ip: freshIp() });
    const c = lastCode();
    const res = await post('/api/auth/verify', { email, code: `${c.slice(0, 3)} ${c.slice(3)}` }, { ip: freshIp() });
    expect(res.status).toBe(200);
  });

  it('a change-email code cannot sign anyone in', async () => {
    const email = fresh();
    await issueCode(env as never, email, 'change-email', freshIp());
    const res = await post('/api/auth/verify', { email, code: lastCode() }, { ip: freshIp() });
    expect(await res.json()).toEqual({ error: 'wrong_code' });
  });
});

describe('signing in again replaces the browser\'s session (Ruling AK)', () => {
  it('the code sign-in destroys the session the browser sent, and creates one new row', async () => {
    const email = fresh();
    const a = await signIn(email);
    const before = (await env.DB.prepare('select id_hash from sessions').all<{ id_hash: string }>()).results;
    expect(before).toHaveLength(1);
    const ip = freshIp();
    await env.DB.prepare('update rate_events set at = at - 3600000').run();
    await post('/api/auth/code', { email, purpose: 'sign-in' }, { ip });
    const res = await post('/api/auth/verify', { email, code: lastCode() }, { ip, cookie: a.cookie });
    expect(res.status).toBe(200);
    const after = (await env.DB.prepare('select id_hash from sessions').all<{ id_hash: string }>()).results;
    expect(after).toHaveLength(1);
    expect(after[0]!.id_hash).not.toBe(before[0]!.id_hash);
    expect((await get('/api/auth/me', a.cookie)).status).toBe(401);
    expect((await get('/api/auth/me', cookieOf(res))).status).toBe(200);
  });

  it('another device\'s session is not touched', async () => {
    const email = fresh();
    await signIn(email);
    await env.DB.prepare('update rate_events set at = at - 3600000').run();
    await signIn(email);
    const c = await env.DB.prepare('select count(*) as c from sessions').first<{ c: number }>();
    expect(c!.c).toBe(2);
  });
});

describe('sessions', () => {
  it('stores a device label from the user agent and city, country', async () => {
    await signIn(fresh(), { ua: CHROME_MAC, cf: { city: 'Madrid', country: 'ES' } });
    const row = await env.DB.prepare('select device, place from sessions').first<{ device: string; place: string }>();
    expect(row).toEqual({ device: 'Chrome on macOS', place: 'Madrid, ES' });
  });

  it('omits the missing half of the place', async () => {
    await signIn(fresh(), { ua: CHROME_MAC, cf: { country: 'ES' } });
    const row = await env.DB.prepare('select place from sessions').first<{ place: string }>();
    expect(row!.place).toBe('ES');
  });

  it('never stores the raw IP anywhere', async () => {
    const ip = '192.0.2.99';
    const { email } = await signIn(fresh(), { ip, ua: CHROME_MAC });
    for (const t of ['sessions', 'email_codes', 'rate_events', 'users']) {
      const rows = await env.DB.prepare(`select * from ${t}`).all();
      expect(JSON.stringify(rows.results), t).not.toContain(ip);
    }
    expect(email).toBeTruthy();
  });

  it('GET /api/auth/me returns the user for a valid cookie, 401 signed_out without one', async () => {
    const { cookie, email } = await signIn();
    const ok = await get('/api/auth/me', cookie);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { user: { email: string } }).user.email).toBe(email);
    const no = await get('/api/auth/me');
    expect(no.status).toBe(401);
    expect(await no.json()).toEqual({ error: 'signed_out' });
  });

  it('an expired session is 401', async () => {
    const { cookie } = await signIn();
    await env.DB.prepare('update sessions set expires_at = ?').bind(Date.now() - 1000).run();
    const res = await get('/api/auth/me', cookie);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'signed_out' });
  });

  it('a garbage cookie is 401', async () => {
    expect((await get('/api/auth/me', '__Host-dn_session=nonsense')).status).toBe(401);
  });

  it('renews to 30 days when under 15 days are left, and re-sets the cookie', async () => {
    const { cookie } = await signIn();
    const soon = Date.now() + 5 * 86_400_000;
    await env.DB.prepare('update sessions set expires_at = ?').bind(soon).run();
    const res = await get('/api/auth/me', cookie);
    expect(res.status).toBe(200);
    const row = await env.DB.prepare('select expires_at from sessions').first<{ expires_at: number }>();
    expect(row!.expires_at).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    expect(res.headers.get('set-cookie')).toContain('Max-Age=2592000');
  });

  it('does not renew while 15 or more days are left', async () => {
    const { cookie } = await signIn();
    const later = Date.now() + 20 * 86_400_000;
    await env.DB.prepare('update sessions set expires_at = ?').bind(later).run();
    const res = await get('/api/auth/me', cookie);
    expect(res.headers.get('set-cookie')).toBeNull();
    const row = await env.DB.prepare('select expires_at from sessions').first<{ expires_at: number }>();
    expect(row!.expires_at).toBe(later);
  });
});

describe('POST /api/auth/sign-out', () => {
  it('204, deletes the session row and clears the cookie', async () => {
    const { cookie } = await signIn();
    const res = await post('/api/auth/sign-out', {}, { cookie });
    expect(res.status).toBe(204);
    const clear = res.headers.get('set-cookie')!;
    expect(clear).toMatch(/^__Host-dn_session=;/);
    expect(clear).toContain('Max-Age=0');
    expect(clear).toContain('Secure');
    expect(clear).toContain('HttpOnly');
    const c = await env.DB.prepare('select count(*) as c from sessions').first<{ c: number }>();
    expect(c!.c).toBe(0);
    expect((await get('/api/auth/me', cookie)).status).toBe(401);
  });

  it('is 204 even when signed out', async () => {
    expect((await post('/api/auth/sign-out', {})).status).toBe(204);
  });
});
