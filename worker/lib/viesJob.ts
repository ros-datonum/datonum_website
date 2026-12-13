// The `vies-check` job (plan 3b, Task 3): asks VIES again for a billing row whose save VIES did not answer, so the client
// does not have to save again or wait for an order to find out. Event-driven, never a sweep: PUT /api/billing queues attempt
// 0 in its own transaction when VIES gave no answer (and cancels whatever the last save queued); each run that still gets
// no answer queues the next attempt, VIES_RECHECK_MS[attempt] after it runs. After the last attempt nothing more is queued:
// the row stays unknown and an order is still refused until VIES answers (QA44, worker/lib/orders.ts ensureVies).
//
// Payload { userId, vatId, attempt }, dedupe key `vies:{userId}:{attempt}`. Delivery is at least once and a save can land at
// any time, so a run re-checks the row first and writes only while the row still holds the same number without an answer.
import type { Db, Env } from '../env';
import { EU_27 } from '../../src/lib/currency';
import { publish } from './bus';
import { enqueue, registerJob } from './jobs';
import { checkVies } from './tax';

const MIN = 60_000;
const HOUR = 60 * MIN;

/** The wait before attempt 0 (after the save), 1, 2 and 3 (after the run before). */
export const VIES_RECHECK_MS = [5 * MIN, 30 * MIN, 2 * HOUR, 12 * HOUR] as const;

export type ViesCheckPayload = { userId: string; vatId: string; attempt: number };

/** The dedupe-key prefix of every `vies-check` job of an account (`cancelJobs`). */
export const viesJobPrefix = (userId: string): string => `vies:${userId}:`;

/** Queues `attempt` for `vatId`, VIES_RECHECK_MS[attempt] after `now`, in the caller's transaction `db`. */
export function enqueueViesCheck(db: Db, p: ViesCheckPayload, now: number): Promise<{ id: number } | null> {
  return enqueue(db, 'vies-check', p, { runAt: now + VIES_RECHECK_MS[p.attempt]!, dedupeKey: `${viesJobPrefix(p.userId)}${p.attempt}` });
}

type Pending = { kind: string; vatId: string | null; viesValid: boolean | null; country: string };
const PENDING_COLUMNS = 'kind, vat_id as "vatId", vies_valid as "viesValid", country';

/** The row is still a business in the EU outside Spain with this number and no VIES answer. */
function stillUnknown(row: Pending | null, vatId: string): boolean {
  if (!row || row.kind !== 'business' || row.vatId !== vatId || row.viesValid !== null) return false;
  const country = row.country.trim();
  return EU_27.has(country) && country !== 'ES';
}

/** The `vies-check` handler. */
export async function runViesCheck(env: Env, payload: Record<string, unknown>): Promise<void> {
  const userId = typeof payload.userId === 'string' ? payload.userId : '';
  const vatId = typeof payload.vatId === 'string' ? payload.vatId : '';
  const attempt = payload.attempt;
  if (!userId || !vatId || typeof attempt !== 'number' || !Number.isInteger(attempt) || attempt < 0 || attempt >= VIES_RECHECK_MS.length) return;

  const row = await env.DB.prepare(`select ${PENDING_COLUMNS} from billing where user_id = ?`).bind(userId).first<Pending>();
  if (!stillUnknown(row, vatId)) return;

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
  // The next attempt is queued under the row's lock, so it cannot slip in after a save that changed the number: a save
  // locks the row first (its upsert) and cancels this account's queued checks after it, in one transaction.
  await env.DB.tx(async (db) => {
    const locked = await db.prepare(`select ${PENDING_COLUMNS} from billing where user_id = ? for update`).bind(userId).first<Pending>();
    if (stillUnknown(locked, vatId)) await enqueueViesCheck(db, { userId, vatId, attempt: next }, Date.now());
  });
}

registerJob('vies-check', runViesCheck);
