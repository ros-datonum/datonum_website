// The `vies-check` job (plan 3b, Task 3): asks VIES again for a billing row whose save VIES did not answer, so the client
// does not have to save again or wait for an order to find out. Event-driven, never a sweep: PUT /api/billing queues attempt
// 0 in its own transaction when VIES gave no answer (and cancels whatever the last save queued); each run that still gets
// no answer queues the next attempt, VIES_RECHECK_MS[attempt] after it runs. After the last attempt nothing more is queued:
// the row stays unknown and an order is still refused until VIES answers (QA44, worker/lib/orders.ts ensureVies).
//
// Payload { userId, vatKey, attempt }, dedupe key `vies:{userId}:{attempt}`. The VAT number itself is never in the payload
// (Ruling QB1: job rows outlive the account by up to 30 days, worker/cron.ts): `vatKey` is HMAC(CODE_PEPPER, number), and
// the handler hashes the row's current number the same way. Delivery is at least once and a save can land at any time, so a
// run re-checks the row first and writes only while the row still holds the same number without an answer. Account deletion
// deletes these jobs (worker/lib/accounts.ts).
import type { Db, Env } from '../env';
import { EU_27 } from '../../src/lib/currency';
import { publish } from './bus';
import { hmacHex, timingSafeEqual } from './codes';
import { enqueue, keyPrefixLike, registerJob } from './jobs';
import { checkVies } from './tax';

const MIN = 60_000;
const HOUR = 60 * MIN;

/** The wait before attempt 0 (after the save), 1, 2 and 3 (after the run before). */
export const VIES_RECHECK_MS = [5 * MIN, 30 * MIN, 2 * HOUR, 12 * HOUR] as const;

export type ViesCheckPayload = { userId: string; vatKey: string; attempt: number };

/** The dedupe-key prefix of every `vies-check` job of an account (`cancelJobs`, account deletion). */
export const viesJobPrefix = (userId: string): string => `vies:${userId}:`;

/** The payload's stand-in for a normalised VAT number: HMAC-SHA256(CODE_PEPPER, number), hex. */
export const viesVatKey = (env: Pick<Env, 'CODE_PEPPER'>, vatId: string): Promise<string> => hmacHex(env.CODE_PEPPER, `vies:${vatId}`);

/** Queues `attempt`, VIES_RECHECK_MS[attempt] after `now`, in the caller's transaction `db`. */
export function enqueueViesCheck(db: Db, p: ViesCheckPayload, now: number): Promise<{ id: number } | null> {
  return enqueue(db, 'vies-check', p, { runAt: now + VIES_RECHECK_MS[p.attempt]!, dedupeKey: `${viesJobPrefix(p.userId)}${p.attempt}` });
}

type Pending = { kind: string; vatId: string | null; viesValid: boolean | null; country: string };
const PENDING_COLUMNS = 'kind, vat_id as "vatId", vies_valid as "viesValid", country';

/** The row is still a business in the EU outside Spain with a number VIES has not answered for. */
function unanswered(row: Pending | null): row is Pending & { vatId: string } {
  if (!row || row.kind !== 'business' || !row.vatId || row.viesValid !== null) return false;
  const country = row.country.trim();
  return EU_27.has(country) && country !== 'ES';
}

/** The number the job was queued for, if the row still holds it unanswered; null otherwise. */
async function pendingNumber(env: Env, row: Pending | null, vatKey: string): Promise<string | null> {
  if (!unanswered(row)) return null;
  return timingSafeEqual(await viesVatKey(env, row.vatId), vatKey) ? row.vatId : null;
}

/** The `vies-check` handler. `job` is the running job (absent when a test calls the handler directly). */
export async function runViesCheck(env: Env, payload: Record<string, unknown>, job?: { id: number }): Promise<void> {
  const userId = typeof payload.userId === 'string' ? payload.userId : '';
  const vatKey = typeof payload.vatKey === 'string' ? payload.vatKey : '';
  const attempt = payload.attempt;
  if (!userId || !vatKey || typeof attempt !== 'number' || !Number.isInteger(attempt) || attempt < 0 || attempt >= VIES_RECHECK_MS.length) return;

  const row = await env.DB.prepare(`select ${PENDING_COLUMNS} from billing where user_id = ?`).bind(userId).first<Pending>();
  const vatId = await pendingNumber(env, row, vatKey);
  if (!vatId) return;

  const r = await checkVies(env, vatId);
  if (r.valid !== null) {
    // Only if the number is still the one checked and still unanswered: a save in between keeps its own answer.
    const res = await env.DB.prepare(
      'update billing set vies_valid = ?, vies_checked_at = ?, vies_request_id = ? where user_id = ? and vat_id = ? and vies_valid is null',
    ).bind(r.valid, r.checkedAt, r.requestId, userId, vatId).run();
    // The billing page shows the VAT line: tell it the row changed (no field, no value).
    if (res.meta.changes === 1) publish(userId, { type: 'billing', change: 'saved' });
    return;
  }

  const next = attempt + 1;
  if (next >= VIES_RECHECK_MS.length) {
    // The user id only: the number and the company stay out of the logs.
    console.error(`vies-check: no VIES answer after ${VIES_RECHECK_MS.length} tries (user ${userId})`);
    return;
  }
  // The next attempt is queued under the row's lock, so it cannot slip in after a save: a save locks the row first (its
  // upsert) and cancels this account's queued checks after it, in one transaction. One chain per account: nothing is queued
  // when a save cancelled this job while VIES was being asked (that save queued its own chain if it needed one), or when
  // another check of the account is queued.
  await env.DB.tx(async (db) => {
    const locked = await db.prepare(`select ${PENDING_COLUMNS} from billing where user_id = ? for update`).bind(userId).first<Pending>();
    if ((await pendingNumber(env, locked, vatKey)) !== vatId) return;
    if (job && !(await db.prepare("select 1 as x from jobs where id = ? and status = 'queued'").bind(job.id).first())) return;
    const other = await db.prepare(
      "select 1 as x from jobs where kind = 'vies-check' and status = 'queued' and dedupe_key like ? escape '\\' and id <> ?",
    ).bind(keyPrefixLike(viesJobPrefix(userId)), job?.id ?? -1).first();
    if (other) return;
    await enqueueViesCheck(db, { userId, vatKey, attempt: next }, Date.now());
  });
}

registerJob('vies-check', runViesCheck);
