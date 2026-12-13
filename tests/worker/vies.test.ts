// Plan 3b, Task 3: the VIES consultation number (our own VAT number as the requester) and the `vies-check` job, which asks
// VIES again after a save it did not answer. Event-driven: the save queues attempt 0, each unanswered run queues the next one
// (VIES_RECHECK_MS), and every save cancels what the last one queued. The payload carries a keyed hash of the number, never
// the number (Ruling QB1).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from './env';
import { call, createViesStub, signIn } from './helpers';
import { openBus, subscribe, type LiveEvent } from '../../worker/lib/bus';
import { runDueJobs } from '../../worker/lib/jobs';
import type { Env } from '../../worker/env';
import { checkVies } from '../../worker/lib/tax';
import { runViesCheck, VIES_RECHECK_MS, viesVatKey } from '../../worker/lib/viesJob';

type Body = Record<string, any>;
const GOOD = { companyName: 'Acme GmbH', vatId: 'DE123456789', billingEmail: 'ap@acme.example', country: 'DE', addressLine1: 'Hauptstr. 1', city: 'Berlin', postcode: '10115' };
const MIN = 60_000;
const keyOf = (vatId: string) => viesVatKey(env, vatId);

let vies = createViesStub();
beforeEach(async () => {
  vies = createViesStub();
  env.OUTBOUND = vies.outbound;
  env.DATONUM_VAT_ID = 'ES12345678Z';
  env.FEATURES = { orders: true, billing: true, n8n: true };
  openBus();
  await env.DB.prepare('delete from billing').run();
  await env.DB.prepare("delete from jobs where kind = 'vies-check'").run();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const userIdOf = async (email: string) => (await env.DB.prepare('select id from users where email = ?').bind(email).first<{ id: string }>())!.id;
const put = (cookie: string, b: Body) => call('PUT', '/api/billing', b, cookie);
const row = (userId: string) =>
  env.DB.prepare('select vat_id, vies_valid, vies_checked_at, vies_request_id from billing where user_id = ?').bind(userId).first<Body>();
const viesJobs = (status = 'queued') =>
  env.DB.prepare("select id, payload, dedupe_key as k, run_at as r from jobs where kind = 'vies-check' and status = ? order by id").bind(status).all<Body>()
    .then((r) => r.results);
/** Sets the clock (Date only) to `t`; the route and the handler read Date.now(). */
const at = (t: number) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(t);
};

/** A signed-in account whose first save found VIES down: the row is null and attempt 0 is queued. */
async function savedWhileDown(b: Body = GOOD) {
  const s = await signIn();
  const userId = await userIdOf(s.email);
  vies.answer = 'down';
  const before = Date.now();
  expect((await put(s.cookie, b)).status).toBe(200);
  const after = Date.now();
  return { ...s, userId, before, after };
}

describe('checkVies: the requester and the consultation number', () => {
  it('requester and request id', async () => {
    const r = await checkVies({ OUTBOUND: vies.outbound, DATONUM_VAT_ID: 'ES12345678Z' }, 'DE123456789');
    expect(vies.calls).toEqual([{ countryCode: 'DE', vatNumber: '123456789', requesterMemberStateCode: 'ES', requesterNumber: '12345678Z' }]);
    expect(r).toMatchObject({ valid: true, requestId: 'WAPIAAAAW1234567' });
    // An invalid answer carries its consultation number too.
    vies.answer = 'invalid';
    expect(await checkVies({ OUTBOUND: vies.outbound, DATONUM_VAT_ID: 'ES12345678Z' }, 'DE123456789')).toMatchObject({ valid: false, requestId: 'WAPIAAAAW1234567' });
  });

  it('no requester without our number', async () => {
    const r = await checkVies({ OUTBOUND: vies.outbound, DATONUM_VAT_ID: '' }, 'DE123456789');
    expect(vies.calls).toEqual([{ countryCode: 'DE', vatNumber: '123456789' }]);
    expect(r).toMatchObject({ valid: true, requestId: null });
  });

  it('a request id that is not a short non-empty string is dropped; no answer has none', async () => {
    const e = { OUTBOUND: vies.outbound, DATONUM_VAT_ID: 'ES12345678Z' };
    vies.requestIdentifier = 'W'.repeat(65);
    expect((await checkVies(e, 'DE123456789')).requestId).toBeNull();
    vies.requestIdentifier = 'W'.repeat(64);
    expect((await checkVies(e, 'DE123456789')).requestId).toBe('W'.repeat(64));
    vies.answer = 'down';
    expect(await checkVies(e, 'DE123456789')).toMatchObject({ valid: null, requestId: null });
  });
});

describe('vies-check: the re-check after a save VIES did not answer', () => {
  it('recheck answers later', async () => {
    const a = await savedWhileDown();
    expect(await row(a.userId)).toMatchObject({ vat_id: 'DE123456789', vies_valid: null, vies_checked_at: null, vies_request_id: null });
    const [job, ...rest] = await viesJobs();
    expect(rest).toEqual([]);
    expect(job).toMatchObject({ k: `vies:${a.userId}:0` });
    // Ruling QB1: no VAT number in the payload, only its keyed hash.
    expect(job!.payload).toEqual({ userId: a.userId, vatKey: await keyOf('DE123456789'), attempt: 0 });
    expect(job!.payload.vatKey).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(job!.payload)).not.toMatch(/123456789/);
    expect(job!.r).toBeGreaterThanOrEqual(a.before + VIES_RECHECK_MS[0]);
    expect(job!.r).toBeLessThanOrEqual(a.after + VIES_RECHECK_MS[0]);
    expect(VIES_RECHECK_MS[0]).toBe(5 * MIN);

    // Nothing runs before it is due.
    vies.calls = [];
    await runDueJobs(env, job!.r - 1);
    expect(vies.calls).toEqual([]);

    vies.answer = 'valid';
    const got: LiveEvent[] = [];
    const off = subscribe({ userId: a.userId, sessionHash: 's', isAdmin: false }, (e) => got.push(e));
    try {
      at(job!.r);
      await runDueJobs(env, job!.r);
    } finally {
      off();
    }
    expect(vies.calls).toHaveLength(1);
    expect(await row(a.userId)).toEqual({ vat_id: 'DE123456789', vies_valid: true, vies_checked_at: job!.r, vies_request_id: 'WAPIAAAAW1234567' });
    expect(got).toEqual([{ type: 'billing', change: 'saved' }]);
    expect(await viesJobs()).toEqual([]);
    expect((await viesJobs('done')).map((j) => j.k)).toEqual([`vies:${a.userId}:0`]);
  });

  it('recheck backs off', async () => {
    expect(VIES_RECHECK_MS).toEqual([5 * MIN, 30 * MIN, 120 * MIN, 720 * MIN]);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const a = await savedWhileDown();
    let ranAt = a.before;
    for (let attempt = 0; attempt < VIES_RECHECK_MS.length; attempt++) {
      const jobs = await viesJobs();
      expect(jobs, `attempt ${attempt}`).toHaveLength(1);
      const job = jobs[0]!;
      expect(job).toMatchObject({ k: `vies:${a.userId}:${attempt}`, payload: { userId: a.userId, vatKey: await keyOf('DE123456789'), attempt } });
      expect(JSON.stringify(job.payload)).not.toMatch(/123456789/);
      // Each wait counts from the run before (the save for attempt 0).
      if (attempt === 0) expect(job.r - ranAt).toBeGreaterThanOrEqual(VIES_RECHECK_MS[0]);
      else expect(job.r - ranAt).toBe(VIES_RECHECK_MS[attempt]);
      vies.calls = [];
      at(job.r);
      await runDueJobs(env, job.r);
      expect(vies.calls, `attempt ${attempt}`).toHaveLength(1);
      ranAt = job.r;
    }
    // After the last attempt nothing more is queued; the row stays unknown and the order path still refuses (QA44).
    expect(await viesJobs()).toEqual([]);
    expect(await row(a.userId)).toMatchObject({ vies_valid: null, vies_checked_at: null, vies_request_id: null });
    expect(errors).toHaveBeenCalledTimes(1);
    const msg = String(errors.mock.calls[0]![0]);
    expect(msg).toContain(a.userId);
    expect(msg).not.toMatch(/DE123|123456789|Acme|acme\.example/);
    // The jobs themselves ended `done` (no retry, no job-failed email).
    expect((await viesJobs('done')).map((j) => j.k)).toEqual([0, 1, 2, 3].map((n) => `vies:${a.userId}:${n}`));
  });

  it('recheck ignores a changed number (a job whose vatKey no longer matches the row writes nothing)', async () => {
    const a = await savedWhileDown();
    const [old] = await viesJobs();
    // A new number, VIES still down: the old job is cancelled and the new number gets its own attempt 0.
    expect((await put(a.cookie, { ...GOOD, vatId: 'DE987654321' })).status).toBe(200);
    expect((await viesJobs('cancelled')).map((j) => j.id)).toEqual([old!.id]);
    const queued = await viesJobs();
    expect(queued.map((j) => j.payload)).toEqual([{ userId: a.userId, vatKey: await keyOf('DE987654321'), attempt: 0 }]);
    // A run with the old payload (a copy already claimed, say): its vatKey no longer matches the row, so it asks nothing and
    // writes nothing.
    vies.answer = 'valid';
    vies.calls = [];
    await runViesCheck(env, old!.payload);
    expect(vies.calls).toEqual([]);
    expect(await row(a.userId)).toMatchObject({ vat_id: 'DE987654321', vies_valid: null, vies_request_id: null });
    expect(await viesJobs()).toHaveLength(1);
  });

  it('a save cancels the old recheck', async () => {
    const a = await savedWhileDown();
    expect((await put(a.cookie, { ...GOOD, city: 'Hamburg' })).status).toBe(200);
    expect(await viesJobs()).toHaveLength(1);
    expect(await viesJobs('cancelled')).toHaveLength(1);
    // A save that needs no re-check (a private person, a number VIES answered for) leaves none queued.
    expect((await put(a.cookie, { kind: 'private', fullName: 'Ana López', billingEmail: 'ana@example.com', country: 'DE', addressLine1: 'Hauptstr. 2', city: 'Berlin', postcode: '10115' })).status).toBe(200);
    expect(await viesJobs()).toEqual([]);
    vies.answer = 'down';
    await put(a.cookie, GOOD);
    expect(await viesJobs()).toHaveLength(1);
    vies.answer = 'valid';
    await put(a.cookie, GOOD);
    expect(await viesJobs()).toEqual([]);
    expect(await row(a.userId)).toMatchObject({ vies_valid: true, vies_request_id: 'WAPIAAAAW1234567' });
  });

  it('a row answered or turned private meanwhile is left alone', async () => {
    const a = await savedWhileDown();
    const [job] = await viesJobs();
    await env.DB.prepare('update billing set vies_valid = false, vies_checked_at = 1 where user_id = ?').bind(a.userId).run();
    vies.answer = 'valid';
    vies.calls = [];
    await runViesCheck(env, job!.payload);
    expect(vies.calls).toEqual([]);
    expect(await row(a.userId)).toMatchObject({ vies_valid: false, vies_checked_at: 1 });
    await env.DB.prepare("update billing set kind = 'private', full_name = 'Ana López', company_name = null, vat_id = null, vies_valid = null, vies_checked_at = null where user_id = ?")
      .bind(a.userId).run();
    await runViesCheck(env, job!.payload);
    expect(vies.calls).toEqual([]);
    // An account deleted since: nothing to do.
    await runViesCheck(env, { userId: 'gone', vatKey: await keyOf('DE123456789'), attempt: 0 });
    expect(vies.calls).toEqual([]);
  });
});

describe('vies-check: one chain per account', () => {
  it('a same-number save during the job\'s VIES call leaves exactly one chain', async () => {
    const a = await savedWhileDown();
    const [job] = await viesJobs();
    // While the job asks VIES (still down), the client saves again with the same number: that save asks VIES too (down),
    // cancels the running job and queues its own attempt 0.
    vies.onCall = async () => {
      vies.onCall = null;
      expect((await put(a.cookie, { ...GOOD, city: 'Hamburg' })).status).toBe(200);
    };
    at(job!.r);
    await runDueJobs(env, job!.r);
    expect(vies.calls).toHaveLength(3);
    const queued = await viesJobs();
    expect(queued.map((j) => j.k)).toEqual([`vies:${a.userId}:0`]);
    expect(queued[0]!.id).not.toBe(job!.id);
    expect(queued[0]!.r).toBe(job!.r + VIES_RECHECK_MS[0]);
    expect((await viesJobs('cancelled')).map((j) => j.id)).toEqual([job!.id]);
  });

  it('a run that finds another check of the account queued adds none', async () => {
    const a = await savedWhileDown();
    const [job] = await viesJobs();
    // Called outside the runner (no job of its own): the queued attempt 0 is another check, so nothing more is queued.
    await runViesCheck(env, job!.payload);
    expect((await viesJobs()).map((j) => j.id)).toEqual([job!.id]);
    expect(await row(a.userId)).toMatchObject({ vies_valid: null });
  });
});

describe('checkVies: VIES errors (Ruling QB2)', () => {
  it('a refused requester is logged by its code and the number is asked again without it', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vies.requesterError = 'INVALID_REQUESTER_INFO';
    const r = await checkVies({ OUTBOUND: vies.outbound, DATONUM_VAT_ID: 'ES12345678Z' }, 'DE123456789');
    expect(vies.calls).toEqual([
      { countryCode: 'DE', vatNumber: '123456789', requesterMemberStateCode: 'ES', requesterNumber: '12345678Z' },
      { countryCode: 'DE', vatNumber: '123456789' },
    ]);
    expect(r).toMatchObject({ valid: true, requestId: null });
    expect(errors).toHaveBeenCalledTimes(1);
    const msg = String(errors.mock.calls[0]![0]);
    expect(msg).toContain('INVALID_REQUESTER_INFO');
    expect(msg).not.toMatch(/12345678Z|123456789/);
  });

  it('a requester error on an error status is the same; the retry is made once', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const bodies: Record<string, unknown>[] = [];
    const e = {
      DATONUM_VAT_ID: 'ES12345678Z',
      OUTBOUND: { ...vies.outbound, fetch: async (_i: unknown, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ errorWrappers: [{ error: 'INVALID_REQUESTER_INFO' }] }), { status: 400 });
      } } as Env['OUTBOUND'],
    };
    expect(await checkVies(e, 'DE123456789')).toMatchObject({ valid: null, requestId: null });
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toEqual({ countryCode: 'DE', vatNumber: '123456789' });
    // The retry's own error is logged by its code too (not an outage).
    expect(errors.mock.calls.map((c) => String(c[0]))).toEqual([
      'vies: requester refused (INVALID_REQUESTER_INFO), checked again without it',
      'vies: error INVALID_REQUESTER_INFO',
    ]);
  });

  it('another VIES error is logged by its code; an outage is not logged', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const answering = (body: unknown, status = 200) => ({
      DATONUM_VAT_ID: '',
      OUTBOUND: { ...vies.outbound, fetch: async () => new Response(JSON.stringify(body), { status }) } as Env['OUTBOUND'],
    });
    expect((await checkVies(answering({ valid: false, userError: 'VAT_BLOCKED' }), 'DE123456789')).valid).toBeNull();
    expect((await checkVies(answering({ valid: false, userError: 'MS_UNAVAILABLE' }), 'DE123456789')).valid).toBeNull();
    expect((await checkVies(answering({ errorWrappers: [{ error: 'MS_MAX_CONCURRENT_REQ' }] }, 503), 'DE123456789')).valid).toBeNull();
    // A code that is not a plain VIES code still means no answer, and its text is never logged.
    expect((await checkVies(answering({ valid: false, userError: 'bad <DE123456789>' }), 'DE123456789')).valid).toBeNull();
    expect(errors.mock.calls.map((c) => String(c[0]))).toEqual(['vies: error VAT_BLOCKED', 'vies: error UNREADABLE']);
    // Without a requester, a requester error is not retried.
    vies.requesterError = 'INVALID_REQUESTER_INFO';
    expect((await checkVies({ OUTBOUND: vies.outbound, DATONUM_VAT_ID: '' }, 'DE123456789')).valid).toBe(true);
    expect(vies.calls).toHaveLength(1);
  });
});
