// Live updates (plan 3, Task 3): the in-process bus, GET /api/stream (one SSE stream per page), the session hooks that end
// streams (sign-out, sign-out everywhere, account deletion), the shutdown hook and the admin e-mail list.
import http from 'node:http';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isAdminEmail } from '../../worker/lib/admin';
import { deleteAccount } from '../../worker/lib/accounts';
import { armAt, busClosing, closeAll, endSessions, openBus, openStreams, publish, publishAdmin, subscribe, type LiveEvent, type UserEvent } from '../../worker/lib/bus';
import { testMailer } from '../../worker/lib/mailer';
import { createSession } from '../../worker/lib/session';
import { openPg } from '../../worker/platform/pg';
import { HEARTBEAT_MS, MAX_STREAMS_PER_USER, MAX_WRITES_IN_FLIGHT, streamTesting } from '../../worker/routes/stream';
import { startServer } from '../../worker/server';
import { BINDINGS, createEnv, env, tempDir } from './env';
import { call, signIn } from './helpers';
import demo1 from '../fixtures/demo-1-before.json';
import demo1After from '../fixtures/demo-1-after.json';

type Open = { res: Response; text(): string; ended(): boolean; cancel(): Promise<void> };

/** Opens GET /api/stream and pumps the body into a string in the background. */
async function open(cookie?: string): Promise<Open> {
  const res = await call('GET', '/api/stream', undefined, cookie);
  let buf = '';
  let done = false;
  const reader = res.status === 200 ? res.body?.getReader() : undefined;
  if (reader) {
    const dec = new TextDecoder();
    void (async () => {
      try {
        for (;;) {
          const { done: d, value } = await reader.read();
          if (d) break;
          buf += dec.decode(value, { stream: true });
        }
      } catch {
        /* cancelled */
      }
      done = true;
    })();
  }
  return { res, text: () => buf, ended: () => done, cancel: async () => void (await reader?.cancel().catch(() => undefined)) };
}

const userId = async (email: string) => (await env.DB.prepare('select id from users where email = ?').bind(email).first<{ id: string }>())!.id;
const order = (orderId: string): UserEvent => ({ type: 'order', orderId, status: 'in_progress', change: 'status' });
/** The SSE frames for one event, as the stream writes them. */
const frame = (e: UserEvent) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;

/** Waits on real macrotasks (setImmediate is never faked here), so fake timers do not move while waiting. */
async function until(pred: () => boolean, tries = 500): Promise<void> {
  for (let i = 0; i < tries && !pred(); i++) await new Promise((r) => setImmediate(r));
  expect(pred()).toBe(true);
}

/** Lets pending stream reads land (20 real macrotask turns). */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

const opened: Open[] = [];
async function stream(cookie: string): Promise<Open> {
  const s = await open(cookie);
  opened.push(s);
  expect(s.res.status).toBe(200);
  await until(() => s.text().includes('event: hello'));
  return s;
}

/** A second session of the same account (another browser), straight in the table. */
async function secondSession(email: string): Promise<{ cookie: string }> {
  const set = await createSession(env, await userId(email), new Request('https://datonum.com/'));
  return { cookie: set.split(';')[0]! };
}

beforeEach(async () => {
  for (const t of ['workflows', 'sessions', 'email_codes', 'rate_events', 'identities', 'pending_identities', 'users']) await env.DB.prepare(`delete from ${t}`).run();
});
afterEach(async () => {
  vi.useRealTimers();
  streamTesting.beforeSubscribe = null;
  for (const s of opened.splice(0)) await s.cancel();
  closeAll();
  openBus();
});

describe('GET /api/stream', () => {
  it('needs a session: 401 JSON without one', async () => {
    const s = await open();
    expect(s.res.status).toBe(401);
    expect(await s.res.json()).toEqual({ error: 'signed_out' });
    const bad = await open('__Host-dn_session=nope');
    expect(bad.res.status).toBe(401);
  });

  it('answers text/event-stream, no-store and unbuffered; retry: 5000 and hello come first', async () => {
    const { cookie } = await signIn();
    const s = await stream(cookie);
    expect(s.res.headers.get('content-type')).toMatch(/^text\/event-stream/);
    expect(s.res.headers.get('cache-control')).toBe('no-store');
    expect(s.res.headers.get('x-accel-buffering')).toBe('no');
    expect(s.text().startsWith('retry: 5000\nevent: hello\ndata: {}\n\n')).toBe(true);
  });

  it('events reach only the owner', async () => {
    const a = await signIn();
    const b = await signIn();
    const sa = await stream(a.cookie);
    const sb = await stream(b.cookie);
    const ida = await userId(a.email);
    const idb = await userId(b.email);
    publish(ida, order('o-a'));
    publish(idb, order('o-b'));
    await vi.waitFor(() => expect(sb.text()).toContain(frame(order('o-b'))));
    await vi.waitFor(() => expect(sa.text()).toContain(frame(order('o-a'))));
    // The bus delivers in order: had b's stream received a's event, it would sit before b's own.
    expect(sb.text()).not.toContain('o-a');
    expect(sa.text()).not.toContain('o-b');
  });

  it('every session of the owner gets the event', async () => {
    const a = await signIn();
    const again = await secondSession(a.email);
    const s1 = await stream(a.cookie);
    const s2 = await stream(again.cookie);
    publish(await userId(a.email), { type: 'workflows', change: 'saved', count: 3 });
    for (const s of [s1, s2]) await vi.waitFor(() => expect(s.text()).toContain('event: workflows\ndata: {"type":"workflows","change":"saved","count":3}\n\n'));
  });

  it('an admin event reaches an admin session and not a client', async () => {
    const admin = await signIn('hello@datonum.com');
    const client = await signIn();
    const sa = await stream(admin.cookie);
    const sc = await stream(client.cookie);
    publishAdmin({ type: 'admin', change: 'order_paid', orderId: 'o1' });
    publish(await userId(client.email), order('marker'));
    await vi.waitFor(() => expect(sa.text()).toContain('event: admin\ndata: {"type":"admin","change":"order_paid","orderId":"o1"}'));
    await vi.waitFor(() => expect(sc.text()).toContain('marker'));
    expect(sc.text()).not.toContain('event: admin');
  });

  it(`allows ${MAX_STREAMS_PER_USER} streams per user; the next is 429 JSON; a closed stream frees its slot`, async () => {
    expect(MAX_STREAMS_PER_USER).toBe(5);
    const { cookie, email } = await signIn();
    const id = await userId(email);
    const five: Open[] = [];
    for (let i = 0; i < 5; i++) five.push(await stream(cookie));
    expect(openStreams(id)).toBe(5);
    const sixth = await open(cookie);
    expect(sixth.res.status).toBe(429);
    expect(await sixth.res.json()).toEqual({ error: 'too_many' });
    // Unsubscribes on abort.
    await five[0]!.cancel();
    await vi.waitFor(() => expect(openStreams(id)).toBe(4));
    await stream(cookie);
    expect(openStreams(id)).toBe(5);
  });
});

describe('review fixes (round 1)', () => {
  it('HEAD /api/stream subscribes nothing and answers like the stream would start: 200, 429 at the cap, 401 signed out', async () => {
    const { cookie, email } = await signIn();
    const id = await userId(email);
    for (let i = 0; i < 6; i++) {
      const res = await call('HEAD', '/api/stream', undefined, cookie);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/);
    }
    expect(openStreams(id)).toBe(0);
    for (let i = 0; i < 5; i++) await stream(cookie);
    expect((await call('HEAD', '/api/stream', undefined, cookie)).status).toBe(429);
    expect((await call('HEAD', '/api/stream')).status).toBe(401);
    expect(openStreams(id)).toBe(5);
  });

  it('a sign-out that lands between loadUser and subscribe still ends the stream (session re-checked after subscribing)', async () => {
    const { cookie, email } = await signIn();
    streamTesting.beforeSubscribe = async () => {
      expect((await call('POST', '/api/auth/sign-out', undefined, cookie)).status).toBe(204);
    };
    const s = await open(cookie);
    opened.push(s);
    expect(s.res.status).toBe(200);
    await until(() => s.ended());
    expect(s.text()).toContain('event: signed_out');
    expect(openStreams(await userId(email).catch(() => 'x'))).toBe(0);
  });

  it('after closeAll (shutdown) the bus is closing: GET and HEAD answer 503, subscribe closes at once; openBus and startServer reopen it', async () => {
    const { cookie, email } = await signIn();
    closeAll();
    expect(busClosing()).toBe(true);
    const res = await call('GET', '/api/stream', undefined, cookie);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'unavailable' });
    expect((await call('HEAD', '/api/stream', undefined, cookie)).status).toBe(503);
    let closed = 0;
    subscribe({ userId: 'z', sessionHash: 'h', isAdmin: false }, () => undefined, () => closed++);
    expect(closed).toBe(1);
    expect(openStreams('z')).toBe(0);
    openBus();
    expect(busClosing()).toBe(false);
    await stream(cookie);
    expect(openStreams(await userId(email))).toBe(1);
    closeAll();
    const db = openPg(new PGlite());
    const handle = await startServer({ port: 0, dataDir: tempDir(), db, exit: () => undefined, env: { DATABASE_URL: 'postgres://u:p@db:5432/d', CODE_PEPPER: 'p', SITE_URL: 'https://datonum.com', MAIL_FROM: 'Datonum <hello@datonum.com>', BREVO_API_KEY: 'test' } });
    expect(busClosing()).toBe(false);
    await handle.close();
    expect(busClosing()).toBe(true);
  });

  it('deleteAccount ends the streams even when the file removal after commit fails (the account-files job retries it)', async () => {
    const a = await signIn();
    const id = await userId(a.email);
    const s = await stream(a.cookie);
    const files = Object.create(env.FILES) as typeof env.FILES;
    files.list = async () => {
      throw new Error('disk gone');
    };
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(deleteAccount({ ...env, FILES: files }, id)).resolves.toBe(true);
    } finally {
      quiet.mockRestore();
    }
    await until(() => s.ended());
    expect(s.text()).toContain('event: signed_out');
    expect(openStreams(id)).toBe(0);
    expect(await env.DB.prepare("select status from jobs where kind = 'account-files' and dedupe_key = ?").bind(`account-files:${id}`).first<string>('status')).toBe('queued');
  });

  it(`a client that stops reading is dropped after ${MAX_WRITES_IN_FLIGHT} writes in flight; a reading client is not`, async () => {
    expect(MAX_WRITES_IN_FLIGHT).toBe(32);
    const { cookie, email } = await signIn();
    const id = await userId(email);
    const reading = await stream(cookie);
    // A stalled client: the body is never read.
    const stalled = await call('GET', '/api/stream', undefined, cookie);
    expect(stalled.status).toBe(200);
    expect(openStreams(id)).toBe(2);
    for (let i = 0; i < 20; i++) {
      publish(id, order(`o${i}`));
      await settle();
    }
    expect(openStreams(id)).toBe(2);
    for (let i = 20; i < 60; i++) {
      publish(id, order(`o${i}`));
      await settle();
    }
    expect(openStreams(id)).toBe(1);
    await until(() => reading.text().includes('o59'));
    expect(reading.ended()).toBe(false);
    await stalled.body?.cancel().catch(() => undefined);
  });
});

describe('workflows events', () => {
  it('save, rescan and delete publish `workflows` with the account’s count, to the owner only', async () => {
    const a = await signIn();
    const b = await signIn();
    const got: LiveEvent[] = [];
    const other: LiveEvent[] = [];
    const offA = subscribe({ userId: await userId(a.email), sessionHash: 'x', isAdmin: false }, (e) => got.push(e));
    const offB = subscribe({ userId: await userId(b.email), sessionHash: 'y', isAdmin: false }, (e) => other.push(e));
    const res = await call('POST', '/api/workflows', { items: [{ fileName: 'a.json', workflow: demo1 }, { fileName: 'b.json', workflow: demo1After }], source: 'upload' }, a.cookie);
    expect(res.status).toBe(200);
    const id = ((await res.json()) as { saved: { id: string }[] }).saved[0]!.id;
    expect((await call('POST', `/api/workflows/${id}/rescan`, undefined, a.cookie)).status).toBe(200);
    expect((await call('DELETE', `/api/workflows/${id}`, undefined, a.cookie)).status).toBe(204);
    expect(got).toEqual([
      { type: 'workflows', change: 'saved', count: 2 },
      { type: 'workflows', change: 'rescanned', count: 2 },
      { type: 'workflows', change: 'deleted', count: 1 },
    ]);
    // A refused save publishes nothing.
    expect((await call('POST', '/api/workflows', { items: [], source: 'upload' }, a.cookie)).status).toBe(400);
    expect(got).toHaveLength(3);
    expect(other).toEqual([]);
    offA();
    offB();
  });
});

describe('signed-out stream ends', () => {
  it('POST /api/auth/sign-out ends that session’s stream only', async () => {
    const a = await signIn();
    const other = await secondSession(a.email);
    const s1 = await stream(a.cookie);
    const s2 = await stream(other.cookie);
    const res = await call('POST', '/api/auth/sign-out', undefined, a.cookie);
    expect(res.status).toBe(204);
    await vi.waitFor(() => expect(s1.ended()).toBe(true));
    expect(s1.text()).toContain('event: signed_out\ndata: {"type":"signed_out"}\n\n');
    expect(s2.ended()).toBe(false);
    publish(await userId(a.email), order('still-open'));
    await vi.waitFor(() => expect(s2.text()).toContain('still-open'));
    expect(s2.text()).not.toContain('signed_out');
  });

  it('signing in again in the same browser ends the old session’s stream', async () => {
    const a = await signIn();
    const s1 = await stream(a.cookie);
    for (const t of ['email_codes', 'rate_events']) await env.DB.prepare(`delete from ${t}`).run();
    await call('POST', '/api/auth/code', { email: a.email, purpose: 'sign-in' }, a.cookie);
    const code = /(\d{3}) (\d{3})/.exec(testMailer.sent.at(-1)!.text)!;
    const res = await call('POST', '/api/auth/verify', { email: a.email, code: code[1]! + code[2]! }, a.cookie);
    expect(res.status).toBe(200);
    await until(() => s1.ended());
    expect(s1.text()).toContain('event: signed_out');
  });

  it('sign-out everywhere (DELETE /api/me/sessions) ends every stream of the account', async () => {
    const a = await signIn();
    const other = await secondSession(a.email);
    const s1 = await stream(a.cookie);
    const s2 = await stream(other.cookie);
    expect((await call('DELETE', '/api/me/sessions', undefined, a.cookie)).status).toBe(204);
    for (const s of [s1, s2]) {
      await vi.waitFor(() => expect(s.ended()).toBe(true));
      expect(s.text()).toContain('event: signed_out');
    }
    expect(openStreams(await userId(a.email).catch(() => 'gone'))).toBe(0);
  });

  it('account deletion (DELETE /api/me) ends the streams', async () => {
    const a = await signIn();
    const id = await userId(a.email);
    const s = await stream(a.cookie);
    expect((await call('DELETE', '/api/me', undefined, a.cookie)).status).toBe(204);
    await vi.waitFor(() => expect(s.ended()).toBe(true));
    expect(s.text()).toContain('event: signed_out');
    expect(openStreams(id)).toBe(0);
  });

  it('endSessions with a hash closes only that session’s subscribers', () => {
    const got: string[] = [];
    let closed = 0;
    subscribe({ userId: 'u', sessionHash: 'h1', isAdmin: false }, (e) => got.push(`1:${e.type}`), () => closed++);
    subscribe({ userId: 'u', sessionHash: 'h2', isAdmin: false }, (e) => got.push(`2:${e.type}`), () => closed++);
    endSessions('u', 'h1');
    expect(got).toEqual(['1:signed_out']);
    expect(closed).toBe(1);
    expect(openStreams('u')).toBe(1);
    endSessions('u');
    expect(got).toEqual(['1:signed_out', '2:signed_out']);
    expect(openStreams('u')).toBe(0);
    endSessions('nobody');
  });
});

describe('timers (fake time)', () => {
  it('a heartbeat comment after 25 s and none before', async () => {
    expect(HEARTBEAT_MS).toBe(25_000);
    const { cookie } = await signIn();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const s = await stream(cookie);
    await vi.advanceTimersByTimeAsync(24_999);
    await settle();
    expect(s.text()).not.toContain(': hb');
    await vi.advanceTimersByTimeAsync(1);
    await until(() => s.text().includes('\n\n: hb\n\n'));
    expect(s.text().match(/: hb/g)).toHaveLength(1);
  });

  it('the stream closes at the session’s expiresAt', async () => {
    const { cookie, email } = await signIn();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    // 15 days and a minute: just above the renewal threshold, so loadUser keeps this expiry.
    const expiresAt = Date.now() + 15 * 86_400_000 + 60_000;
    await env.DB.prepare('update sessions set expires_at = ? where user_id = ?').bind(expiresAt, await userId(email)).run();
    const s = await stream(cookie);
    await vi.advanceTimersByTimeAsync(expiresAt - Date.now() - 1_000);
    await settle();
    expect(s.ended()).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await until(() => s.ended());
  });

  it('armAt fires at a due time beyond the 24.8-day timer limit, and not before', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const fn = vi.fn();
    const at = Date.now() + 30 * 86_400_000;
    armAt(at, fn);
    await vi.advanceTimersByTimeAsync(30 * 86_400_000 - 1);
    expect(fn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fn).toHaveBeenCalledOnce();
    const never = vi.fn();
    const cancel = armAt(Date.now() + 1000, never);
    cancel();
    await vi.advanceTimersByTimeAsync(2000);
    expect(never).not.toHaveBeenCalled();
  });
});

describe('shutdown', () => {
  it('closeAll on shutdown lets server.close() finish without the 10 s force', async () => {
    const db = openPg(new PGlite());
    const handle = await startServer({
      port: 0, dataDir: tempDir(), db, exit: () => undefined,
      env: { DATABASE_URL: 'postgres://u:p@db:5432/d', CODE_PEPPER: 'p', SITE_URL: 'https://datonum.com', MAIL_FROM: 'Datonum <hello@datonum.com>', BREVO_API_KEY: 'test' },
    });
    const e = await createEnv({ db });
    await db.prepare("insert into users (id, email, created_at) values ('s1', 'shut@acme.io', 1)").run();
    const cookie = (await createSession(e, 's1', new Request('https://datonum.com/'))).split(';')[0]!;
    let body = '';
    const ended = new Promise<void>((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port: handle.port, path: '/api/stream', headers: { host: 'datonum.com', cookie } }, (res) => {
        expect(res.statusCode).toBe(200);
        res.setEncoding('utf8');
        res.on('data', (d: string) => (body += d));
        res.on('end', () => resolve());
        res.on('error', reject);
      });
      req.on('error', reject);
    });
    await vi.waitFor(() => expect(body).toContain('event: hello'));
    const t0 = Date.now();
    await handle.close();
    await ended;
    expect(Date.now() - t0).toBeLessThan(2_000);
  });
});

describe('isAdminEmail', () => {
  it('reads ADMIN_EMAILS as a comma list, trimmed and case-insensitive', () => {
    const e = { ...BINDINGS, ADMIN_EMAILS: ' Hello@Datonum.com ,ros@acme.io,, ' };
    expect(isAdminEmail(e, 'hello@datonum.com')).toBe(true);
    expect(isAdminEmail(e, 'ROS@ACME.IO')).toBe(true);
    expect(isAdminEmail(e, ' ros@acme.io ')).toBe(true);
    expect(isAdminEmail(e, 'other@acme.io')).toBe(false);
    expect(isAdminEmail(e, '')).toBe(false);
    expect(isAdminEmail({ ADMIN_EMAILS: '' }, '')).toBe(false);
    expect(isAdminEmail({ ADMIN_EMAILS: '' }, 'hello@datonum.com')).toBe(false);
  });
});

describe('admin event changes', () => {
  it('admin events carry scan and client changes with an optional user id (compile-time)', () => {
    publishAdmin({ type: 'admin', change: 'scan', userId: 'u1' });
    publishAdmin({ type: 'admin', change: 'client' });
    // @ts-expect-error an unknown change is not an admin event
    publishAdmin({ type: 'admin', change: 'nonsense' });
    expect(true).toBe(true);
  });
});

describe('event types', () => {
  it('publish takes no admin event and publishAdmin only admin events (compile-time)', () => {
    // @ts-expect-error an admin event never goes to a user's own streams
    publish('nobody', { type: 'admin', change: 'order_paid' });
    // @ts-expect-error only admin events go to admin sessions
    publishAdmin({ type: 'workflows', change: 'saved', count: 1 });
    expect(true).toBe(true);
  });
});
