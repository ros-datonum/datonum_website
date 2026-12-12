import { env } from './env';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../../worker/index';
import { testMailer } from '../../worker/lib/mailer';

const URL_ = 'https://datonum.com/api/test/last-code?email=ros%40acme.io';

describe('test-only last-code route', () => {
  beforeEach(() => testMailer.reset());

  it('404s when TEST_HOOKS is not set', async () => {
    testMailer.send({ to: 'ros@acme.io', subject: 's', html: '', text: 'Your code is:\n\n482 913', tags: [] });
    const res = await app.request(URL_, {}, { ...env, TEST_HOOKS: undefined });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_found' });
  });

  it('404s for any value but "1"', async () => {
    const res = await app.request(URL_, {}, { ...env, TEST_HOOKS: '0' });
    expect(res.status).toBe(404);
  });

  it('returns the last code sent to the address when TEST_HOOKS is 1', async () => {
    await testMailer.send({ to: 'other@acme.io', subject: 's', html: '', text: 'Your code is:\n\n111 222', tags: [] });
    await testMailer.send({ to: 'ros@acme.io', subject: 's', html: '', text: 'Your code is:\n\n482 913', tags: [] });
    const res = await app.request(URL_, {}, { ...env, TEST_HOOKS: '1' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ code: '482913' });
  });

  it('404s when nothing was sent to the address', async () => {
    const res = await app.request(URL_, {}, { ...env, TEST_HOOKS: '1' });
    expect(res.status).toBe(404);
  });
});

describe('test-only age-order route (Task 11)', () => {
  const post = (body: unknown, hooks: string | undefined) =>
    app.request('https://datonum.com/api/test/age-order', { method: 'POST', headers: { Origin: 'https://datonum.com', 'content-type': 'application/json' }, body: JSON.stringify(body) }, { ...env, TEST_HOOKS: hooks });

  it('404s without TEST_HOOKS=1, and for an unknown order; refuses odd input', async () => {
    expect((await post({ orderId: 'x', days: 1 }, undefined)).status).toBe(404);
    expect((await post({ orderId: 'x', days: 1 }, '0')).status).toBe(404);
    expect((await post({ orderId: 'nope', days: 1 }, '1')).status).toBe(404);
    expect((await post({ orderId: 'x', days: 0 }, '1')).status).toBe(400);
    expect((await post({ orderId: 'x', days: 1.5 }, '1')).status).toBe(400);
  });
});

describe('test-only n8n-event route (Task 15)', () => {
  const post = (body: unknown, hooks: string | undefined, cookie?: string) =>
    app.request('https://datonum.com/api/test/n8n-event', {
      method: 'POST', headers: { Origin: 'https://datonum.com', 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body),
    }, { ...env, TEST_HOOKS: hooks });

  it('404s without TEST_HOOKS; with it, publishes one n8n event (counts only) to the caller’s own streams', async () => {
    const { signIn } = await import('./helpers');
    const { openBus, subscribe } = await import('../../worker/lib/bus');
    const s = await signIn();
    const userId = (await env.DB.prepare('select id from users where email = ?').bind(s.email).first<{ id: string }>())!.id;
    openBus();
    const seen: unknown[] = [];
    const stop = subscribe({ userId, sessionHash: 'h', isAdmin: false }, (e) => seen.push(e));
    expect((await post({ phase: 'done', total: 3 }, undefined, s.cookie)).status).toBe(404);
    expect((await post({ phase: 'done', total: 3 }, '1')).status).toBe(401);
    expect((await post({ phase: 'nope' }, '1', s.cookie)).status).toBe(400);
    expect((await post({ phase: 'progress', done: 10, total: 25, name: 'secret' }, '1', s.cookie)).status).toBe(200);
    stop();
    expect(seen).toEqual([{ type: 'n8n', phase: 'progress', done: 10, total: 25 }]);
  });
});
