// Plan 3, Task 9: the delivery-outcome writers (worker/lib/outcomes.ts, catalogue section F, class B).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from './env';
import { markPaid } from '../../worker/lib/orders';
import { paidOrder, useFakes, type Body } from './orderSetup';
import { replaceFixes, spendBand, upsertOutcome } from '../../worker/lib/outcomes';

beforeEach(() => useFakes());
afterEach(() => vi.restoreAllMocks());

const one = <T = Body>(q: string, ...a: unknown[]) => env.DB.prepare(q).bind(...a).first<T>();
const rows = (id: string) => env.DB.prepare('select * from order_outcomes where order_id = ?').bind(id).all<Body>().then((r) => r.results);
async function order() {
  const o = await paidOrder('GB');
  await markPaid(env, { orderId: o.orderId, sessionId: o.sid, paymentIntent: 'pi_1', via: 'webhook' });
  return o;
}

describe('spendBand (QA1: the same numbers in the order\'s currency, no FX)', () => {
  it('bands by major units: under 300, 300–999, 1,000–2,999, 3,000 and over', () => {
    expect(spendBand(null)).toBeNull();
    expect(spendBand(0)).toBe('under_300');
    expect(spendBand(29999)).toBe('under_300');
    expect(spendBand(30000)).toBe('300_999');
    expect(spendBand(99999)).toBe('300_999');
    expect(spendBand(100000)).toBe('1000_2999');
    expect(spendBand(299999)).toBe('1000_2999');
    expect(spendBand(300000)).toBe('3000_plus');
    expect(spendBand(99_000_000)).toBe('3000_plus');
  });
});

describe('upsertOutcome', () => {
  it('the first write fills the base columns from the order; later writes patch only their own columns', async () => {
    const o = await order();
    await upsertOutcome(env, o.orderId, { hoursSpent: 4 });
    const [first] = await rows(o.orderId);
    expect(first).toMatchObject({ size_m: 1, size_s: 0, size_l: 0, currency: 'GBP', country: 'GB', guarantee_offered: false, hours_spent: 4 });
    expect(first!.claimed).toBeNull();
    await env.DB.prepare('update orders set net_minor = 1 where id = ?').bind(o.orderId).run();
    await upsertOutcome(env, o.orderId, { inputsTested: 9, claimed: true });
    const all = await rows(o.orderId);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ id: first!.id, at: first!.at, net_minor: first!.net_minor, hours_spent: 4, inputs_tested: 9, claimed: true });
  });

  it('an empty patch still creates the row once', async () => {
    const o = await order();
    await upsertOutcome(env, o.orderId, {});
    await upsertOutcome(env, o.orderId, {});
    expect(await rows(o.orderId)).toHaveLength(1);
  });

  it('is a no-op for an account that objected, an order with no user and an unknown order', async () => {
    const o = await order();
    await env.DB.prepare('update users set analytics_objected = true where id = ?').bind(o.userId).run();
    await upsertOutcome(env, o.orderId, { hoursSpent: 1 });
    await replaceFixes(env, o.orderId, [{ ruleId: 'reprocess', fixCode: 'dedupe', applied: true }]);
    await env.DB.prepare('update users set analytics_objected = false where id = ?').bind(o.userId).run();
    await env.DB.prepare('update orders set user_id = null where id = ?').bind(o.orderId).run();
    await upsertOutcome(env, o.orderId, { hoursSpent: 1 });
    await upsertOutcome(env, 'nope', { hoursSpent: 1 });
    expect(await rows(o.orderId)).toHaveLength(0);
    expect((await one('select count(*) as n from fix_outcomes'))!.n).toBe(0);
  });

  it('never throws: a database error is logged by its class name only', async () => {
    const o = await order();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const broken = { ...env, DB: { ...env.DB, prepare: () => { throw new TypeError('secret detail'); } } } as unknown as typeof env;
    await expect(upsertOutcome(broken, o.orderId, { hoursSpent: 1 })).resolves.toBeUndefined();
    await expect(replaceFixes(broken, o.orderId, [])).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(log.mock.calls)).toContain('TypeError');
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret detail');
  });
});

describe('replaceFixes', () => {
  it('replaces the order\'s rows and leaves other orders alone', async () => {
    const a = await order();
    const b = await order();
    await replaceFixes(env, a.orderId, [{ ruleId: 'reprocess', fixCode: 'dedupe', applied: true }, { ruleId: 'large-model', fixCode: 'other', applied: false }]);
    await replaceFixes(env, b.orderId, [{ ruleId: 'long-memory', fixCode: 'memory-window', applied: true }]);
    await replaceFixes(env, a.orderId, [{ ruleId: 'tool-push', fixCode: 'routing', applied: true }]);
    const r = (id: string) => env.DB.prepare('select rule_id, fix_code, applied from fix_outcomes where order_id = ?').bind(id).all<Body>().then((x) => x.results);
    expect(await r(a.orderId)).toEqual([{ rule_id: 'tool-push', fix_code: 'routing', applied: true }]);
    expect(await r(b.orderId)).toHaveLength(1);
  });
});
