// Plan 4, Task 7: admin status in /api/auth/me, the flag-free counts route, and the `admin` live events the Scans and Clients
// pages refresh from (change scan | client; ids only, never an email; never delivered to a non-admin stream).
import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../../src/lib/settings';
import { sanitizeWorkflow } from '../../src/lib/scanner/parse';
import { SCANNER_V, scanWorkflow } from '../../src/lib/scanner/scan';
import { PRICES_V } from '../../src/lib/scanner/prices';
import { extractFeatures } from '../../src/lib/scanner/features';
import { openBus, subscribe, type LiveEvent } from '../../worker/lib/bus';
import { env } from './env';
import { call, fresh, signIn } from './helpers';
import { admin, useFakes, withOrder } from './orderSetup';
import demo1 from '../fixtures/demo-1-before.json';

type Body = Record<string, any>;

beforeEach(() => {
  openBus();
  env.FEATURES = { orders: false, billing: false, n8n: false };
});

/** Records every event an admin stream and a non-admin stream would get. */
function listen() {
  const admins: LiveEvent[] = [];
  const others: LiveEvent[] = [];
  const offA = subscribe({ userId: 'a', sessionHash: 'ha', isAdmin: true }, (e) => admins.push(e));
  const offB = subscribe({ userId: 'b', sessionHash: 'hb', isAdmin: false }, (e) => others.push(e));
  return { admins, others, stop: () => (offA(), offB()) };
}
const adminEvents = (es: LiveEvent[]) => es.filter((e) => e.type === 'admin');
const anonFacts = () => extractFeatures(demo1 as never, scanWorkflow(sanitizeWorkflow(demo1 as never)), {
  pricesV: PRICES_V, scannerV: SCANNER_V, sitePrices: DEFAULT_SETTINGS.prices, currency: 'USD', page: 'home', source: 'anonymous',
});

describe('GET /api/auth/me', () => {
  it('says isAdmin only for an ADMIN_EMAILS address', async () => {
    const a = await admin();
    const u = await signIn();
    expect(((await (await call('GET', '/api/auth/me', undefined, a.cookie)).json()) as Body).isAdmin).toBe(true);
    const plain = (await (await call('GET', '/api/auth/me', undefined, u.cookie)).json()) as Body;
    expect(plain.isAdmin).toBe(false);
    expect(plain.user.email).toBe(u.email);
    expect((await call('GET', '/api/auth/me')).status).toBe(401);
  });
});

describe('admin routes with FEATURES empty', () => {
  it('settings and counts answer 200 to an admin and 404 to a non-admin or no session; orders stay 404', async () => {
    const a = await admin();
    const u = await signIn();
    for (const path of ['/api/admin/settings', '/api/admin/counts']) {
      expect((await call('GET', path, undefined, a.cookie)).status, path).toBe(200);
      expect((await call('GET', path, undefined, u.cookie)).status, path).toBe(404);
      expect((await call('GET', path)).status, path).toBe(404);
    }
    for (const cookie of [a.cookie, u.cookie]) expect((await call('GET', '/api/admin/orders', undefined, cookie)).status).toBe(404);
  });

  it('counts: orders null while the flag is off, the table counts when it is on', async () => {
    const a = await admin();
    const off = (await (await call('GET', '/api/admin/counts', undefined, a.cookie)).json()) as Body;
    expect(off.orders).toBeNull();
    expect(off.clients).toBeTypeOf('number');
    expect(off.scans).toBeTypeOf('number');
    env.FEATURES = { orders: true, billing: false, n8n: false };
    const on = (await (await call('GET', '/api/admin/counts', undefined, a.cookie)).json()) as Body;
    expect(Object.keys(on.orders).sort()).toEqual(['active', 'all', 'done', 'measuring', 'needsMe', 'refunded']);
    expect(on.orders.needsMe).toBe(0);
  });

  it('counts: scans are saved workflows plus anonymous scans; clients are paying clients, as /admin/clients opens on', async () => {
    const a = await admin();
    const read = async () => (await (await call('GET', '/api/admin/counts', undefined, a.cookie)).json()) as Body;
    const listed = async () => ((await (await call('GET', '/api/admin/clients', undefined, a.cookie)).json()) as Body).rows.length;
    const before = await read();
    const u = await signIn();
    expect((await call('POST', '/api/scans/anonymous', { facts: [anonFacts()] })).status).toBe(204);
    expect((await call('POST', '/api/workflows', { items: [{ fileName: 'demo.json', workflow: demo1 }], source: 'upload' }, u.cookie)).status).toBe(200);
    const after = await read();
    expect(after.scans).toBe(before.scans + 2);
    // A new account with no paid order is not a client.
    expect(after.clients).toBe(before.clients);
    // An unpaid order does not count either; once it is paid the account does.
    env.FEATURES = { orders: true, billing: false, n8n: false };
    useFakes();
    const o = await withOrder();
    expect((await read()).clients).toBe(before.clients);
    await env.DB.prepare("update orders set status = 'paid', paid_at = ? where id = ?").bind(Date.now(), o.orderId).run();
    const paid = await read();
    expect(paid.clients).toBe(before.clients + 1);
    expect(paid.clients).toBe(await listed());
  });
});

describe('admin live events', () => {
  it('a saved workflow, an anonymous scan and a report_opened event each publish one scan event', async () => {
    const u = await signIn();
    const l = listen();
    expect((await call('POST', '/api/workflows', { items: [{ fileName: 'demo.json', workflow: demo1 }], source: 'upload' }, u.cookie)).status).toBe(200);
    expect(adminEvents(l.admins)).toEqual([{ type: 'admin', change: 'scan', userId: expect.any(String) }]);
    l.admins.length = 0;
    expect((await call('POST', '/api/scans/anonymous', { facts: [anonFacts()] })).status).toBe(204);
    expect(l.admins).toEqual([{ type: 'admin', change: 'scan' }]);
    l.admins.length = 0;
    const id = (await env.DB.prepare('select id from workflows where user_id = (select id from users where email = ?)').bind(u.email).first<{ id: string }>())!.id;
    expect((await call('POST', '/api/events', { kind: 'report_opened', workflowId: id }, u.cookie)).status).toBe(204);
    expect(l.admins).toEqual([{ type: 'admin', change: 'scan', userId: expect.any(String) }]);
    l.admins.length = 0;
    expect((await call('POST', '/api/events', { kind: 'dollars_used' }, u.cookie)).status).toBe(204);
    expect(l.admins).toEqual([]);
    l.stop();
  });

  it('deleting a workflow and changing the profile publish scan and client events', async () => {
    const u = await signIn();
    const saved = (await (await call('POST', '/api/workflows', { items: [{ fileName: 'demo.json', workflow: demo1 }], source: 'upload' }, u.cookie)).json()) as Body;
    const l = listen();
    expect((await call('DELETE', `/api/workflows/${saved.saved[0].id}`, undefined, u.cookie)).status).toBe(204);
    expect(l.admins).toEqual([{ type: 'admin', change: 'scan', userId: expect.any(String) }]);
    l.admins.length = 0;
    expect((await call('PATCH', '/api/me', { name: 'Ana' }, u.cookie)).status).toBe(200);
    expect(l.admins).toEqual([{ type: 'admin', change: 'client', userId: expect.any(String) }]);
    l.stop();
  });

  it('a new account publishes one client event with the id and no email', async () => {
    const l = listen();
    const email = fresh();
    await signIn(email);
    const events = adminEvents(l.admins);
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({ type: 'admin', change: 'client', userId: (await env.DB.prepare('select id from users where email = ?').bind(email).first<{ id: string }>())!.id });
    expect(JSON.stringify(l.admins)).not.toContain(email);
    l.stop();
  });

  it('a non-admin stream never receives admin events', async () => {
    const u = await signIn();
    const l = listen();
    await call('POST', '/api/scans/anonymous', { facts: [anonFacts()] });
    await call('POST', '/api/workflows', { items: [{ fileName: 'demo.json', workflow: demo1 }], source: 'upload' }, u.cookie);
    expect(l.admins.length).toBeGreaterThan(0);
    expect(adminEvents(l.others)).toEqual([]);
    l.stop();
  });
});
