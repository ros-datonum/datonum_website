// Refunds (plan 3, Task 11): the `refund` job, `runRefund(env, refundId)`, and the emails it and the claim send. A refund row
// is queued with its job in one transaction, with the order row locked (queueRefund: the client's cancel, the admin's refund);
// the amount never goes past what is left of the order's total (refunds not failed are counted, under the lock).
//
// runRefund runs four steps, each recorded on the row (`refunds.steps`, and the ids in their own columns) before the next
// starts, so a re-run (at-least-once delivery, a retry, a crash) continues at the first unfinished one:
//   1. stripe       Stripe refund of `amount_minor` on the order's payment intent, idempotency key `refund:{refundId}`. A crash
//                   between the call and the record sends the same key again and Stripe replays its first answer: one refund.
//                   Stripe refusing for good (invalid request: nothing refunded) marks the row `failed` (it stops counting
//                   against the total) and stops the job with an attention email.
//   2. creditNote   The Holded credit note (approved). The invoice job's marker pattern (P8/PF3): Holded is read first (the
//                   invoice), then `steps.creditStartedAt` is set, then the credit note is posted and its id saved. A run that
//                   finds the marker without an id stops at once (RefundNeedsAttention) with an attention email, never posting a
//                   second one. Holded refusing the post (4xx) created nothing: the marker is cleared for the retry. Posted
//                   but not approved: the id is kept and the retry approves that one. Before approving, the draft's total
//                   is compared with the lines' (net + per-line tax): a mismatch keeps the id, leaves the draft unapproved
//                   and stops (RefundNeedsAttention, reason `credit-total`); a re-run checks it again, never posts again.
//   3. status       One transaction with the order locked: once the refunds through Stripe reach `total_minor`, the order
//                   goes to `refunded` (nothing when it is `cancelled` or already `refunded`); a partial refund leaves the
//                   status and writes an order_events note (P30). A guarantee refund closes the open claim. The `refunded`
//                   funnel event joins it (P5).
//   4. email        Email 8 queued (`refund-sent`, the credit-note PDF attached when it is sent, P31) and the row finished.
// A refund Stripe reports failed later (the webhook marks the row `failed`, worker/routes/stripe.ts) stops a run under way (C3,
// plan 3b Task 9): step 2 reads `failed` again right after setting its marker (set: the marker is cleared, nothing is posted),
// and steps 3 and 4 do nothing on a failed row. A failed refund whose credit note exists is refunded again with queueRetry
// (POST /api/admin/refunds/:refundId/retry, C1): a new row that reuses the credit note, so step 2 posts none.
// After a run that did something: the owner's `{ type: 'order', change: 'refund' }`, the admin's `order`, and the outcome's
// `refunded` (and `claimed` when there is a claim).
import Stripe from 'stripe';
import type { Db, Env } from '../env';
import { publish, publishAdmin } from './bus';
import { adminAddresses, registerEmailTemplate } from './emailJob';
import { claimFiledEmail, outsideRefundEmail, refundAttentionEmail, refundEmail, refundUnmatchedEmail, type RefundReason } from './emails';
import { recordEvent } from './facts';
import { amountCreditLines, CreditNoteTotalError, creditTotalMinor, HoldedError, holdedFor, InvoiceCreatedError, type CreditLine } from './holded';
import { randomId } from './ids';
import { BACKOFF_MIN, enqueue, FailJobNow, registerJob } from './jobs';
import type { MailMessage } from './mailer';
import { loadMeasurement } from './orderEmails';
import { ALLOWED, ORDER_COLUMNS, orderLines, transition, type Order, type OrderLine } from './orders';
import { upsertOutcome } from './outcomes';
import { stripeFor, stripeLineName, StripeUnavailableError } from './stripe';
import { formatMinor } from '../../src/lib/quoteView';
import { claimEligibility, claimFullWeeks, coveredGross, coveredLines, savingView, type MeasurementInput } from '../../src/lib/orderView';

export const REFUND_REASONS: readonly RefundReason[] = ['guarantee', 'partial', 'cancelled', 'no_inputs', 'withdrawal', 'other'];

/** The job stopped because a person must look at the refund (a credit note that may exist, Stripe refusing it). */
export class RefundNeedsAttention extends FailJobNow {
  override name = 'RefundNeedsAttention';
}

/** The order's Holded invoice is not there yet (its job is still running): the credit note waits, the job retries. */
export class InvoiceNotReadyError extends Error {
  override name = 'InvoiceNotReadyError';
}

export type RefundSteps = {
  stripe?: { id: string; at: number };
  creditStartedAt?: number;
  creditNote?: { id: string; number: string; at: number };
  status?: { at: number; full: boolean };
  email?: { at: number };
  failed?: { at: number; why: 'stripe-refused' | 'no-payment' | 'stripe-failed' };
  /** On a failed row: the refund row that refunds it again (queueRetry). */
  retriedBy?: string;
  /** On a retry: the failed row whose credit note (or credit-note marker) it took over. */
  creditReusedFrom?: string;
  /**
   * On a retry (QB11): the earlier row of the same chain whose email 8 went out. The retry sends no second email 8 and records
   * no second `refunded` funnel event.
   */
  emailedBy?: string;
};

export type RefundRow = {
  id: string; orderId: string; amountMinor: number; reason: RefundReason; note: string | null; steps: RefundSteps;
  stripeRefundId: string | null; holdedCreditNoteId: string | null; createdAt: number; finishedAt: number | null;
};

const ROW = `id, order_id as "orderId", amount_minor as "amountMinor", reason, note, steps, stripe_refund_id as "stripeRefundId",
  holded_credit_note_id as "holdedCreditNoteId", created_at as "createdAt", finished_at as "finishedAt"`;

const parseSteps = (v: unknown): RefundSteps => (typeof v === 'string' ? (JSON.parse(v) as RefundSteps) : ((v as RefundSteps | null) ?? {}));

export async function loadRefund(db: Db, id: string, lock = false): Promise<RefundRow | null> {
  const r = await db.prepare(`select ${ROW} from refunds where id = ?${lock ? ' for update' : ''}`).bind(id).first<RefundRow>();
  return r ? { ...r, steps: parseSteps(r.steps) } : null;
}

/** Merges `patch` into the row's steps (jsonb `||`), in its own statement. */
const patchSteps = (db: Db, id: string, patch: Partial<RefundSteps>) =>
  db.prepare('update refunds set steps = steps || ?::jsonb where id = ?').bind(JSON.stringify(patch), id).run();

/** Refunded or under way on the order, VAT included: every refund row except the failed ones. Call it with the order locked. */
export async function refundedSoFar(db: Db, orderId: string): Promise<number> {
  const r = await db.prepare("select coalesce(sum(amount_minor), 0) as n from refunds where order_id = ? and steps->'failed' is null").bind(orderId).first<{ n: number | string }>();
  return Number(r?.n ?? 0);
}

/**
 * The measurement as §9 counts it for a claim: the weeks after go-live that cover the order's guarantee period (13 for 90
 * days, claimFullWeeks), never the weeks after.
 */
export const claimWindow = (m: MeasurementInput | null, o: Pick<Order, 'guaranteeDays'>): MeasurementInput | null =>
  (m ? { ...m, weeks: m.weeks.slice(0, claimFullWeeks(o)) } : null);

/**
 * What claimEligibility needs beyond the order row (QA36): the §9 sum of the measurement and its weeks after go-live, and
 * whether a guarantee refund was made or is under way (a claim refunded, or a refund row with reason `guarantee`, not failed).
 */
export async function claimFacts(db: Db, order: Pick<Order, 'id' | 'netMinor' | 'guaranteeDays'>): Promise<{ savedMinor: number | null; measuredWeeks: number; guaranteeRefunded: boolean }> {
  const m = claimWindow(await loadMeasurement({ DB: db }, order.id), order);
  const done = await db.prepare(
    `select 1 as x where exists (select 1 from claims where order_id = ? and status = 'refunded')
       or exists (select 1 from refunds where order_id = ? and reason = 'guarantee' and steps->'failed' is null)`,
  ).bind(order.id, order.id).first<{ x: number }>();
  return { savedMinor: m && m.weeks.length ? savingView(m, order.netMinor).savedMinor : null, measuredWeeks: m?.weeks.length ?? 0, guaranteeRefunded: !!done };
}

/**
 * The default amount of an admin refund (P30, QA36): for reason `guarantee`, what was paid for the covered fixes, VAT
 * included (an S+L order: the S line only); anything else, the rest of the total. Never more than `left`. Null: a
 * guarantee refund with no covered line, or a `withdrawal` refund (plan 3b, Task 6: the admin decides the share for the work
 * not done, TRLGDCU art. 108.3; a withdrawal before inputs is refunded by withdrawOrder itself), so the admin must give the amount.
 */
export function defaultRefund(order: Order, lines: readonly OrderLine[], reason: RefundReason, left: number): number | null {
  if (reason === 'withdrawal') return null;
  if (reason !== 'guarantee') return left;
  const covered = coveredLines(order, lines);
  return covered.length ? Math.min(coveredGross(covered), left) : null;
}

/** The invoice's own lines, as a credit note mirrors them: the same names, nets and (per line, P7) tax. */
const mirror = (lines: readonly OrderLine[]): CreditLine[] =>
  lines.map((l) => ({ name: stripeLineName(l), netMinor: l.amountMinor, taxed: true }));

/**
 * The credit note's lines for a refund (QA35). The whole total refunded at once (cancel, the default refund of an order not
 * refunded before): the invoice's lines, so the credit note equals the invoice. A guarantee refund of exactly the covered
 * fixes: those lines. Anything else (a partial amount, the rest after earlier partial refunds): one line of the amount
 * (amountCreditLines), with a 0.01 rounding line when no net gives the amount exactly. The total is always the refund.
 */
export function creditLines(order: Order, lines: readonly OrderLine[], refund: Pick<RefundRow, 'amountMinor' | 'reason'>, earlierMinor: number): CreditLine[] {
  if (earlierMinor === 0 && refund.amountMinor === order.totalMinor) return mirror(lines);
  const covered = coveredLines(order, lines);
  if (refund.reason === 'guarantee' && covered.length && refund.amountMinor === coveredGross(covered)) return mirror(covered);
  return amountCreditLines(`Refund · order #${order.number}`, refund.amountMinor, order.taxRatePct);
}

/** Refunded through Stripe on the order (the stripe step done, not failed). */
async function refundedThroughStripe(db: Db, orderId: string): Promise<number> {
  const r = await db.prepare("select coalesce(sum(amount_minor), 0) as n from refunds where order_id = ? and stripe_refund_id is not null and steps->'failed' is null")
    .bind(orderId).first<{ n: number | string }>();
  return Number(r?.n ?? 0);
}

/**
 * Inserts a refund row and its `refund` job in the caller's transaction. The caller holds the order row (`for update`) and
 * has checked 0 < amountMinor ≤ total − refundedSoFar, so two refunds never pass the total together.
 */
export async function queueRefund(db: Db, orderId: string, amountMinor: number, reason: RefundReason, note: string | null): Promise<string> {
  return insertRefund(db, { orderId, amountMinor, reason, note, steps: {}, creditNoteId: null });
}

async function insertRefund(
  db: Db, r: { orderId: string; amountMinor: number; reason: RefundReason; note: string | null; steps: RefundSteps; creditNoteId: string | null },
): Promise<string> {
  const id = randomId();
  await db.prepare('insert into refunds (id, order_id, amount_minor, reason, note, steps, holded_credit_note_id, created_at) values (?, ?, ?, ?, ?, ?::jsonb, ?, ?)')
    .bind(id, r.orderId, r.amountMinor, r.reason, r.note, JSON.stringify(r.steps), r.creditNoteId, Date.now()).run();
  await enqueue(db, 'refund', { refundId: id }, { dedupeKey: `refund:${id}` });
  return id;
}

/**
 * C1 (plan 3b, Task 9): refunds a failed refund again without a second credit note. In the caller's transaction, with the
 * order and then `failed` locked, `failed.steps.failed` set and no `retriedBy`, and its amount checked against what is left:
 * a new row of the same amount and reason (note `Retry of {id}`) with its `refund` job. It takes over the failed row's credit
 * note: the Holded id, and `steps.creditNote` when it was approved (step 2 is skipped; a draft id alone is approved by step 2).
 * A credit-note marker without an id (the credit note may exist) is taken over too, so the run stops for a person (attention
 * `credit-note`) rather than post a second one. `creditReusedFrom` names the failed row when anything was taken over. The
 * failed row gets `retriedBy`. Stripe gets a new refund (key `refund:{newId}`); steps 3 and 4 run as usual, except that when
 * the client already had email 8 for this refund (`emailedBy`, QB11) the retry skips email 8 and the `refunded` funnel event.
 */
export async function queueRetry(db: Db, failed: RefundRow): Promise<string> {
  const steps: RefundSteps = {};
  if (failed.steps.creditNote) steps.creditNote = failed.steps.creditNote;
  if (!failed.holdedCreditNoteId && failed.steps.creditStartedAt !== undefined) steps.creditStartedAt = failed.steps.creditStartedAt;
  if (failed.holdedCreditNoteId || steps.creditStartedAt !== undefined) steps.creditReusedFrom = failed.id;
  const emailedBy = failed.steps.emailedBy ?? (failed.steps.email ? failed.id : undefined);
  if (emailedBy) steps.emailedBy = emailedBy;
  const id = await insertRefund(db, {
    orderId: failed.orderId, amountMinor: failed.amountMinor, reason: failed.reason, note: `Retry of ${failed.id}`, steps, creditNoteId: failed.holdedCreditNoteId,
  });
  await patchSteps(db, failed.id, { retriedBy: id });
  return id;
}

/**
 * C1: the earliest failed refund of the order that holds a Holded credit note, or may (QB10: its creation started, no id was
 * saved), and was not refunded again.
 */
export async function failedWithCreditNote(db: Db, orderId: string, skip: string[] = []): Promise<string | null> {
  const r = await db.prepare(
    `select id from refunds where order_id = ? and steps->'failed' is not null and (holded_credit_note_id is not null or steps->'creditStartedAt' is not null)
       and steps->'retriedBy' is null and id not in (select jsonb_array_elements_text(?::jsonb)) order by created_at, id limit 1`,
  ).bind(orderId, JSON.stringify(skip)).first<{ id: string }>();
  return r?.id ?? null;
}

/**
 * QB15 (plan 3b final fix wave): refunds the rest of the order's total in the caller's transaction, with the order locked
 * (`for update`), without a second credit note for money a credit note already covers: the client's cancel before inputs and a
 * withdrawal before inputs. Each failed refund that holds a credit note, or may (failedWithCreditNote), is refunded again
 * with queueRetry (its credit note reused; a marker without an id stops that retry for a person, as the retry route does),
 * while its amount fits in what is left; then one refund row of `reason` for the remainder, when more than 0 is left. That
 * row's credit note gets amount lines (creditLines: earlier refunds are counted), so the credit notes never pass the invoice.
 * `earlierMinor`: refunded or under way before this call (refundedSoFar); `leftMinor`: what this call refunds.
 */
export async function refundRest(db: Db, order: Pick<Order, 'id' | 'totalMinor'>, reason: RefundReason): Promise<{ refundId: string | null; earlierMinor: number; leftMinor: number }> {
  const earlierMinor = await refundedSoFar(db, order.id);
  const leftMinor = Math.max(0, order.totalMinor - earlierMinor);
  let rest = leftMinor;
  let refundId: string | null = null;
  // D1: a held refund larger than what is left stays for a person; the loop skips it and goes on to the next one.
  const skip: string[] = [];
  for (;;) {
    const held = rest > 0 ? await failedWithCreditNote(db, order.id, skip) : null;
    if (!held) break;
    const failed = await loadRefund(db, held, true);
    if (!failed) break;
    if (failed.amountMinor > rest) {
      skip.push(held);
      continue;
    }
    refundId = await queueRetry(db, failed);
    rest -= failed.amountMinor;
  }
  if (rest > 0) refundId = await queueRefund(db, order.id, rest, reason, null);
  return { refundId, earlierMinor, leftMinor };
}

/** Queues `payload` as an `email` job unless any job (whatever its status) already carries `key`: once per occurrence. */
export async function enqueueEmailOnce(db: Db, key: string, payload: Record<string, unknown>): Promise<void> {
  const seen = await db.prepare('select 1 as x from jobs where dedupe_key = ? limit 1').bind(key).first<{ x: number }>();
  if (!seen) await enqueue(db, 'email', payload, { dedupeKey: key });
}

const loadOrder = (db: Db, id: string) => db.prepare(`select ${ORDER_COLUMNS} from orders where id = ?`).bind(id).first<Order>();

export type RefundAttentionReason = 'credit-note' | 'credit-total' | 'stripe-refused' | 'stripe-failed' | 'no-payment' | 'invoice-wait';
const ATTENTION_REASONS: readonly RefundAttentionReason[] = ['credit-note', 'credit-total', 'stripe-refused', 'stripe-failed', 'no-payment', 'invoice-wait'];

/** Stops the refund for a person: the attention email (once per occurrence), then the job fails at once. */
async function attention(env: Env, refundId: string, reason: RefundAttentionReason, occurrence: string | number, extra: Record<string, number> = {}): Promise<never> {
  await env.DB.tx((db) => enqueueEmailOnce(db, `email:refund-attention:${refundId}:${reason}:${occurrence}`, { template: 'refund-attention', refundId, reason, ...extra }));
  throw new RefundNeedsAttention();
}

/** Stripe refused the refund for good (nothing refunded): the row no longer counts, a person is told. */
async function failRefund(env: Env, refundId: string, why: 'stripe-refused' | 'no-payment'): Promise<never> {
  await env.DB.prepare("update refunds set steps = steps || ?::jsonb where id = ? and stripe_refund_id is null and steps->'failed' is null")
    .bind(JSON.stringify({ failed: { at: Date.now(), why } }), refundId).run();
  console.error(`refund ${refundId} refused (${why})`);
  return attention(env, refundId, why, 'once');
}

/** The `refund` job (payload `{ refundId }`). */
export async function runRefund(env: Env, refundId: string): Promise<void> {
  let r = await loadRefund(env.DB, refundId);
  // Gone with its order, finished, or stopped for good: nothing to do.
  if (!r || r.finishedAt !== null || r.steps.failed) return;
  const order = await loadOrder(env.DB, r.orderId);
  if (!order) return;
  const reload = async () => (r = (await loadRefund(env.DB, refundId))!);
  let acted = false;

  // 1. Stripe.
  if (!r.stripeRefundId) {
    if (!order.stripePaymentIntent) return failRefund(env, refundId, 'no-payment');
    const stripe = stripeFor(env);
    let refund: Stripe.Refund;
    try {
      // A refund of ours that Stripe already has (a lost answer, a crash before the record) is adopted, not made again:
      // the idempotency key covers 24 hours, the `refundId` in its metadata covers any later retry.
      const listed = await stripe.refunds.list({ payment_intent: order.stripePaymentIntent, limit: 100 });
      const ours = listed.data.find((x) => x.metadata?.refundId === refundId && x.status !== 'failed' && x.status !== 'canceled');
      refund = ours ?? await stripe.refunds.create(
        { payment_intent: order.stripePaymentIntent, amount: r.amountMinor, metadata: { orderId: order.id, refundId } },
        { idempotencyKey: `refund:${refundId}` },
      );
    } catch (err) {
      const e = err as { name?: string; type?: string; code?: string; statusCode?: number };
      console.error('stripe refund failed', e?.name ?? 'error', e?.type ?? '', e?.code ?? '', e?.statusCode ?? '', `refund ${refundId}`);
      // An invalid request did nothing (already refunded, more than is left): never retried. Anything else (network, timeout,
      // a 5xx, a lost answer) is retried with the same key, which Stripe answers with the first result.
      if (err instanceof Stripe.errors.StripeInvalidRequestError) return failRefund(env, refundId, 'stripe-refused');
      throw new StripeUnavailableError();
    }
    await env.DB.prepare('update refunds set stripe_refund_id = ?, steps = steps || ?::jsonb where id = ? and stripe_refund_id is null')
      .bind(refund.id, JSON.stringify({ stripe: { id: refund.id, at: Date.now() } }), refundId).run();
    acted = true;
    await reload();
  }

  // 2. The Holded credit note.
  if (!r.steps.creditNote) {
    const o = (await loadOrder(env.DB, r.orderId))!;
    if (!o.holdedInvoiceId || !o.holdedInvoiceNumber || !o.holdedContactId) {
      // On the job's last attempt a person is told: the money is back, the credit note waits for the invoice.
      const job = await env.DB.prepare("select attempts from jobs where dedupe_key = ? and status = 'queued'").bind(`refund:${refundId}`).first<{ attempts: number }>();
      // Per stop (the time): a run re-queued by a person that stops again emails again.
      if (job && job.attempts > BACKOFF_MIN.length) return attention(env, refundId, 'invoice-wait', Date.now());
      throw new InvoiceNotReadyError();
    }
    const holded = holdedFor(env);
    // The lines and the total the credit note must have (the draft is checked against it before approving).
    const earlier = await env.DB.prepare("select coalesce(sum(amount_minor), 0) as n from refunds where order_id = ? and id <> ? and steps->'failed' is null")
      .bind(o.id, refundId).first<{ n: number | string }>();
    const credit = creditLines(o, await orderLines(env.DB, o.id), r, Number(earlier?.n ?? 0));
    const expected = creditTotalMinor(o, credit);
    /** The draft's total is not the lines': the id is kept (never a second post), the draft is left unapproved for a person. */
    const wrongTotal = async (err: CreditNoteTotalError): Promise<never> => {
      await env.DB.prepare('update refunds set holded_credit_note_id = ? where id = ? and holded_credit_note_id is null').bind(err.docId, refundId).run();
      console.error(`holded credit note draft total differs for refund ${refundId} (credit note ${err.docId}); not approved`);
      return attention(env, refundId, 'credit-total', `${err.docId}:${Date.now()}`, { expectedMinor: err.expectedMinor, holdedTotalMinor: err.holdedMinor });
    };
    if (r.holdedCreditNoteId) {
      // Posted earlier, not approved then: approve that one (its total checked first).
      let done: { docId: string; number: string };
      try {
        done = await holded.finishCreditNote(r.holdedCreditNoteId, expected);
      } catch (err) {
        if (err instanceof CreditNoteTotalError) return wrongTotal(err);
        throw err;
      }
      await patchSteps(env.DB, refundId, { creditNote: { id: done.docId, number: done.number, at: Date.now() } });
    } else {
      if (r.steps.creditStartedAt !== undefined) {
        console.error(`holded credit note for refund ${refundId} needs attention (started, no id)`);
        return attention(env, refundId, 'credit-note', r.steps.creditStartedAt);
      }
      // Holded answers before anything is marked: a Holded that is down fails here and the retry starts clean.
      await holded.getInvoice(o.holdedInvoiceId);
      const mark = await env.DB.prepare("update refunds set steps = steps || ?::jsonb where id = ? and holded_credit_note_id is null and steps->'creditStartedAt' is null")
        .bind(JSON.stringify({ creditStartedAt: Date.now() }), refundId).run();
      if (mark.meta.changes !== 1) {
        await reload();
        return attention(env, refundId, 'credit-note', r.steps.creditStartedAt ?? 0);
      }
      // C3: Stripe reported the refund failed while this run was under way: no credit note for it (the admins were told).
      if ((await loadRefund(env.DB, refundId))?.steps.failed) {
        await env.DB.prepare("update refunds set steps = steps - 'creditStartedAt' where id = ? and holded_credit_note_id is null").bind(refundId).run();
        console.error(`refund ${refundId} failed in Stripe before its credit note; none posted`);
        return;
      }
      let made: { docId: string; number: string };
      try {
        made = await holded.creditNote(o, { at: Date.now(), lines: credit });
      } catch (err) {
        if (err instanceof CreditNoteTotalError) return wrongTotal(err);
        if (err instanceof InvoiceCreatedError) {
          await env.DB.prepare('update refunds set holded_credit_note_id = ? where id = ? and holded_credit_note_id is null').bind(err.docId, refundId).run();
        } else if (err instanceof HoldedError && err.status >= 400 && err.status < 500) {
          // Refused: Holded created nothing, so the next run may post it.
          await env.DB.prepare("update refunds set steps = steps - 'creditStartedAt' where id = ? and holded_credit_note_id is null").bind(refundId).run();
        }
        throw err instanceof InvoiceCreatedError && err.cause instanceof Error ? err.cause : err;
      }
      await env.DB.prepare('update refunds set holded_credit_note_id = ?, steps = steps || ?::jsonb where id = ?')
        .bind(made.docId, JSON.stringify({ creditNote: { id: made.docId, number: made.number, at: Date.now() } }), refundId).run();
    }
    acted = true;
    await reload();
  }

  // 3. The status (P30), with the funnel event and the claim.
  if (!r.steps.status) {
    const done = await env.DB.tx(async (db) => {
      const o = await db.prepare(`select ${ORDER_COLUMNS} from orders where id = ? for update`).bind(r!.orderId).first<Order>();
      const row = await loadRefund(db, refundId, true);
      // C3: a refund Stripe failed meanwhile does not count, refunds nothing and closes no claim.
      if (!o || !row || row.steps.status || row.steps.failed) return false;
      const through = await refundedThroughStripe(db, o.id);
      const full = through >= o.totalMinor;
      if (full) {
        if (o.status !== 'refunded' && o.status !== 'cancelled' && ALLOWED[o.status].includes('refunded')) await transition(db, o.id, 'refunded', 'system');
      } else {
        await db.prepare('insert into order_events (order_id, at, actor, from_status, to_status, note) values (?, ?, ?, ?, ?, ?)')
          .bind(o.id, Date.now(), 'system', o.status, o.status, `Partial refund of ${formatMinor(row.amountMinor, o.currency)}`).run();
      }
      if (row.reason === 'guarantee') await db.prepare("update claims set status = 'refunded' where order_id = ? and status = 'open'").bind(o.id).run();
      // QB11: a retry of a refund the client was already told about was counted then.
      if (!row.steps.emailedBy) {
        await recordEvent(env, {
          kind: 'refunded', userId: o.userId, orderId: o.id,
          props: { orderId: o.id, amountMinor: row.amountMinor, currency: o.currency, reason: row.reason },
        }, db);
      }
      await patchSteps(db, refundId, { status: { at: Date.now(), full } });
      return true;
    });
    if (done) acted = true;
    await reload();
  }

  // 4. Email 8, and the row is finished.
  if (!r.steps.email) {
    const done = await env.DB.tx(async (db) => {
      const row = await loadRefund(db, refundId, true);
      // C3: no email 8 for a refund Stripe failed meanwhile.
      if (!row || row.steps.email || row.steps.failed) return false;
      // QB11: one email 8 per refund: none for a retry whose earlier row's email went out.
      if (!row.steps.emailedBy) await enqueue(db, 'email', { template: 'refund-sent', refundId }, { dedupeKey: `email:refund:${refundId}` });
      const now = Date.now();
      await db.prepare('update refunds set steps = steps || ?::jsonb, finished_at = coalesce(finished_at, ?) where id = ?').bind(JSON.stringify({ email: { at: now } }), now, refundId).run();
      return true;
    });
    if (done) acted = true;
  }

  if (!acted) return;
  const after = (await loadOrder(env.DB, r.orderId))!;
  if (after.userId) publish(after.userId, { type: 'order', orderId: after.id, status: after.status, change: 'refund' });
  publishAdmin({ type: 'admin', change: 'order', orderId: after.id });
  const claimed = await env.DB.prepare('select 1 as x from claims where order_id = ? limit 1').bind(after.id).first<{ x: number }>();
  await upsertOutcome(env, after.id, { refunded: true, ...(claimed ? { claimed: true } : {}) });
}

registerJob('refund', (env, payload) => runRefund(env, String(payload.refundId ?? '')));

/* ---------- emails ---------- */

/** A file-name-safe document number. */
const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 60);

/** The credit note's PDF is not there yet: retried. */
export class CreditNoteMissingError extends Error {
  override name = 'CreditNoteMissingError';
}

// Email 8 to the account's email, the billing email copied when it differs (as email 3), with the credit-note PDF fetched from
// Holded now and never stored (P31, R16). A removed order or a deleted account sends nothing.
registerEmailTemplate('refund-sent', async (env, p): Promise<MailMessage[]> => {
  const r = await loadRefund(env.DB, String(p.refundId ?? ''));
  if (!r) return [];
  const order = await loadOrder(env.DB, r.orderId);
  if (!order?.userId) return [];
  const user = await env.DB.prepare('select email from users where id = ?').bind(order.userId).first<{ email: string }>();
  if (!user) return [];
  const cn = r.steps.creditNote;
  if (!cn || !r.holdedCreditNoteId) throw new CreditNoteMissingError();
  const pdf = await holdedFor(env).pdf('creditnote', r.holdedCreditNoteId);
  const mail = refundEmail({ number: order.number, amount: formatMinor(r.amountMinor, order.currency), reason: r.reason, guaranteeDays: order.guaranteeDays });
  const billing = order.billingSnapshot.billingEmail?.trim();
  const cc = billing && billing.toLowerCase() !== user.email.toLowerCase() ? [billing] : undefined;
  return [{
    to: user.email, ...(cc ? { cc } : {}), subject: mail.subject, html: mail.html, text: mail.text, tags: ['refund'],
    attachments: [{ name: `credit-note-${safeName(cn.number)}.pdf`, contentBase64: Buffer.from(pdf).toString('base64') }],
  }];
});

// To the admins: a guarantee claim to check (P29). The figures are read when it is sent.
registerEmailTemplate('claim-filed', async (env, p): Promise<MailMessage[]> => {
  const claim = await env.DB.prepare('select id, order_id as "orderId", message from claims where id = ?').bind(String(p.claimId ?? '')).first<{ id: string; orderId: string; message: string | null }>();
  if (!claim) return [];
  const order = await loadOrder(env.DB, claim.orderId);
  if (!order) return [];
  const lines = await orderLines(env.DB, order.id);
  const facts = await claimFacts(env.DB, order);
  const covered = coveredLines(order, lines);
  const left = Math.max(0, order.totalMinor - (await refundedSoFar(env.DB, order.id)));
  // The amount POST /refund { reason: 'guarantee' } refunds without an amount (defaultRefund), so the email and the call agree.
  const refund = defaultRefund(order, lines, 'guarantee', left);
  const mail = claimFiledEmail({
    orderId: order.id, number: order.number, message: claim.message,
    saved: formatMinor(Math.max(0, facts.savedMinor ?? 0), order.currency),
    price: formatMinor(covered.reduce((a, l) => a + l.amountMinor, 0), order.currency),
    refund: refund === null ? null : formatMinor(refund, order.currency),
    mixed: lines.length > 1,
    savingChecked: claimEligibility({ ...order, ...facts }, lines, Date.now()).savingChecked,
    weeks: facts.measuredWeeks,
    guaranteeDays: order.guaranteeDays,
  });
  return adminAddresses(env).map((to) => ({ to, subject: mail.subject, html: mail.html, text: mail.text, tags: ['admin', 'claim-filed'] }));
});

// To the admins: a refund stopped for a person.
registerEmailTemplate('refund-attention', async (env, p): Promise<MailMessage[]> => {
  const r = await loadRefund(env.DB, String(p.refundId ?? ''));
  if (!r) return [];
  const order = await loadOrder(env.DB, r.orderId);
  if (!order) return [];
  const reason = ATTENTION_REASONS.find((x) => x === p.reason) ?? 'credit-note';
  const money = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) ? formatMinor(v, order.currency) : null);
  const mail = refundAttentionEmail({
    orderId: order.id, refundId: r.id, number: order.number, amount: formatMinor(r.amountMinor, order.currency), reason,
    expected: money(p.expectedMinor), holdedTotal: money(p.holdedTotalMinor),
    // C1: read now, so a credit note posted after Stripe's failure was reported is named too.
    creditNote: r.holdedCreditNoteId ? { number: r.steps.creditNote?.number ?? null } : null,
    creditNoteMaybe: !r.holdedCreditNoteId && r.steps.creditStartedAt !== undefined,
  });
  return adminAddresses(env).map((to) => ({ to, subject: mail.subject, html: mail.html, text: mail.text, tags: ['admin', 'refund-attention'] }));
});

// To the admins (C2): Stripe reports a refund failed that matches no refund row of ours.
registerEmailTemplate('stripe-refund-unmatched', async (env, p): Promise<MailMessage[]> => {
  const currency = String(p.currency ?? 'USD').toUpperCase() as Order['currency'];
  const minor = typeof p.amountMinor === 'number' && Number.isInteger(p.amountMinor) && p.amountMinor >= 0 ? p.amountMinor : 0;
  const mail = refundUnmatchedEmail({
    stripeRefundId: String(p.stripeRefundId ?? ''), paymentIntent: typeof p.paymentIntent === 'string' ? p.paymentIntent : null, amount: formatMinor(minor, currency),
  });
  return adminAddresses(env).map((to) => ({ to, subject: mail.subject, html: mail.html, text: mail.text, tags: ['admin', 'stripe-refund-unmatched'] }));
});

// To the admins: Stripe reports more refunded on a charge than the site started (a refund made in the dashboard).
registerEmailTemplate('stripe-refund-outside', async (env, p): Promise<MailMessage[]> => {
  const orderId = typeof p.orderId === 'string' ? p.orderId : null;
  const order = orderId ? await loadOrder(env.DB, orderId) : null;
  const currency = (order?.currency ?? String(p.currency ?? 'USD').toUpperCase()) as Order['currency'];
  const minor = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : 0);
  const mail = outsideRefundEmail({
    orderId: order?.id ?? null, number: order?.number ?? null, chargeId: String(p.chargeId ?? ''),
    refunded: formatMinor(minor(p.refundedMinor), currency), ours: formatMinor(minor(p.oursMinor), currency),
  });
  return adminAddresses(env).map((to) => ({ to, subject: mail.subject, html: mail.html, text: mail.text, tags: ['admin', 'stripe-refund-outside'] }));
});
