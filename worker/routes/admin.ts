// Admin API (plan 3, Task 9), mounted at /api/admin behind requireFeature('orders'). Every route needs a session whose email
// passes isAdminEmail; anyone else (signed out, a client, a lookalike address) gets 404, never 401 or 403. No admin screen
// yet (plan 4): these are one-shot reads and writes; the screens refresh from stream events, never on a timer.
//   GET   /orders?tab=&status=&before=&id=  list, newest first, 100 a page (plan 4, Task 8): tab active | needs_me | measuring | done |
//                                        refunded | all (default; worker/lib/needsMe.ts), status one status, before the previous page's
//                                        `next` ("createdAt,number"), id one order. -> { orders: [{ ...fields, sizes, names, totalMinor,
//                                        inputsReceivedAt, needsMe, needsMeWhy, claimOpen, failedRefund, failedJob, withdrawalToSettle }], next }
//                                        q: search (order number, email, company or name, order file or workflow name)
//   GET   /quotes?userId=                one account's custom quotes, newest first (plan 4)
//   GET   /orders/:id/workflows/:wfId    the sanitized workflow export a line was ordered from, streamed (plan 4, Task 8)
//   POST  /jobs/:id/retry                {} -> { jobId } a failed job queued again (same kind, payload, dedupe key); the failed one
//                                        marked handled (ruling T8-r1); 409 not_failed
//   POST  /jobs/:id/handled              { note? } -> { handled: true } a failed job dealt with by hand (T8-r1); 409 not_failed
//   GET   /orders/:id                    the whole order: lines, events, every file, testing, measurement, outcome rows, refunds, claims,
//                                        and the terms it was sold under (guaranteeDays, termsVersion, termsDate, termsLabel, plan 4);
//                                        inputs and each line's delivery resolved against the live settings for older rows (T3-m3),
//                                        each line's hotspots and saved export, the failed jobs, buyerKind, needsMe and needsMeWhy (Task 8)
//   GET   /orders/:id/files/:fileId      any stored file of the order, streamed
//   POST  /orders/:id/status             { to: 'in_progress' | 'delivered' | 'done', note? } (refunds and cancels: below and Task 11)
//                                        (delivered → done: the never-live close, 14+ days after delivery with a note; the fallback for
//                                        the `never-live-close` timer, through closeNeverLive, plan 3b Task 8)
//   POST  /orders/:id/refund             { amountMinor?, reason: 'guarantee' | 'partial' | 'cancelled' | 'no_inputs' | 'withdrawal' | 'other', note? }
//                                        -> { refundId, amountMinor } (Task 11, P30: default = what is left of the total, VAT included;
//                                        for `guarantee`, the covered fixes' net plus tax, QA36; 400 amount_required when none is covered,
//                                        and always for `withdrawal`: the admin sets the share, plan 3b Task 6; `newCreditNote: true`
//                                        is needed while a failed refund holds a credit note, else 409 failed_refund_has_credit_note
//                                        with its refundId, plan 3b Task 9: C1)
//   POST  /refunds/:refundId/retry       {} -> { refundId, amountMinor } (plan 3b Task 9, C1: a failed refund again, reusing its credit
//                                        note; 409 not_failed | already_retried | exceeds_remaining)
//   POST  /orders/:id/claim/close        { note } -> { status: 'rejected' } (QA34: the open guarantee claim closed without a refund)
//   POST  /orders/:id/deliverables       multipart: kind=fixed (.json) | report (.pdf) + one file, 8 MiB at most
//   POST  /orders/:id/testing            { testedOn, equalOn }
//   POST  /orders/:id/measurement        { weekBeforeMinor, runsBefore, weeks: [{ costMinor, runs }] }
//   POST  /orders/:id/spend-proof        { checked, monthlySpendMinor, provider }
//   POST  /orders/:id/hours              { hours }
//   POST  /orders/:id/fixes              { fixes: [{ ruleId, fixCode, applied }] }
//   POST  /orders/:id/reminder           email 4 again
//   POST  /orders/:id/withdraw           { receivedAt } -> { status: 'cancelled', refundId } (QB13: a private person's withdrawal that
//                                        came by email; receivedAt is epoch ms, not in the future and not before payment (400
//                                        bad_request); the window is checked at that time, 409 not_withdrawable outside it; the
//                                        same refund rules, acknowledgement and notices as the client's button)
//   PATCH /orders/:id                    { dueDate?, note? }
//   POST  /quotes                        { email, title, workflows, aiNodes, amountMinor, currency, deliveryDays, validUntil } -> 201 { quoteId }
//                                        (Task 13: a custom quote for an email; the account is made if needed; email 9 is queued with it)
// Every status change goes through transition() (order_events, actor `admin`), queues its client email in the same
// transaction and publishes the owner's `order` event after commit. The entries write the section F outcome rows after the
// request's own writes (worker/lib/outcomes.ts), never failing the request and never for an account that objected.
// Errors: 400 bad_request | note_required, 404 not_found, 409 invalid_transition | invalid_status | missing_deliverables |
// missing_testing | results_differ | no_measurement | too_early | not_accepting_files | not_waiting | no_account | not_paid |
// nothing_to_refund | exceeds_remaining | no_open_claim | failed_refund_has_credit_note | not_failed | already_retried, 413 too_large.
import { Hono, type Context } from 'hono';
import type { AppEnv, Env } from '../env';
import { adminOnly } from './adminCore';
import { needsMeWhySql, orderTabSql, panelFailedJobSql, ORDER_TABS, type NeedsMeCode, type OrderTab } from '../lib/needsMe';
import { publish, publishAdmin } from '../lib/bus';
import { recordEvent } from '../lib/facts';
import { readLimited } from '../lib/facts';
import { fail, HttpError, json } from '../lib/http';
import { randomId } from '../lib/ids';
import { enqueue, type JobKind } from '../lib/jobs';
import { loadMeasurement } from '../lib/orderEmails';
import { madridDate } from '../lib/workdays';
import { normalizeEmail } from '../lib/codes';
import { findOrCreateUser } from '../lib/users';
import { availableCurrencies } from '../../src/lib/quoteView';
import { formatLegalDate, LEGAL_PUBLISHED } from '../../src/config/legal';
import { currentSettings } from '../lib/settings';
import { closeNeverLive } from '../lib/neverLive';
import { withdrawOrderByEmail } from '../lib/withdrawal';
import { ALLOWED, lineDelivery, ORDER_COLUMNS, OrderNotFoundError, orderInputs, orderLines, sizeCounts, transition, TransitionError, type Order } from '../lib/orders';
import { ORDER_STATUSES, type OrderStatus } from '../lib/orderStatus';
import { replaceFixes, spendBand, upsertOutcome, type FixEntry } from '../lib/outcomes';
import { defaultRefund, failedWithCreditNote, loadRefund, queueRefund, queueRetry, refundedSoFar, REFUND_REASONS } from '../lib/refund';
import type { RefundReason } from '../lib/emails';
import { DELIVERABLE_MAX_BYTES, downloadFile, readUpload, sniffJson, sniffProof } from '../lib/uploads';
import { RULES } from '../../src/lib/scanner/features';
import { FIX_CODES, SPEND_PROVIDERS, buyerName, goLiveDeadline, savingView, type MeasurementInput, type FixCode, type SpendProvider } from '../../src/lib/orderView';

export const admin = new Hono<AppEnv>();

/** Tells the admin screens (plan 4) an order changed: ids only, after the change committed. */
const touched = (orderId: string) => publishAdmin({ type: 'admin', change: 'order', orderId });

const notFound = (c: Context) => fail(c, 404, 'not_found');

admin.use('*', adminOnly);

const MAX_BODY = 16 * 1024;
const MAX_NOTE = 500;
const MAX_ADMIN_NOTE = 2000;
/** The statuses an admin may move an order into here; `measuring` is the client's ("It's live"), refunds and cancels are Task 11's. */
export const ADMIN_TARGETS: readonly OrderStatus[] = ['in_progress', 'delivered', 'done'];
/** Entries (testing, measurement, spend proof, hours, fixes) apply to a paid order, whatever its stage. */
const PAID: readonly OrderStatus[] = ['paid', 'data_requested', 'in_progress', 'delivered', 'measuring', 'done'];
/** Deliverables are uploaded or replaced from the start of the work until the order is done. */
const DELIVERY_STATUSES: readonly OrderStatus[] = ['in_progress', 'delivered', 'measuring'];
const MAX_WEEKS = 52;
const MAX_FIXES = 50;

const bad = (code = 'bad_request'): never => {
  throw new HttpError(400, code);
};
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const wholeNumber = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

/** The JSON object body: 413 over MAX_BODY (whatever Content-Length says), 400 when it is not a JSON object. */
async function body(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  const text = await readLimited(c.req.raw, MAX_BODY);
  if (text === null) throw new HttpError(413, 'too_large');
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return bad();
  }
  return isObject(v) ? v : bad();
}

const loadOrder = (env: Env, id: string) => env.DB.prepare(`select ${ORDER_COLUMNS} from orders where id = ?`).bind(id).first<Order>();

/** The order, or a 404 response. */
async function orderOr404(c: Context<AppEnv>): Promise<Order | Response> {
  return (await loadOrder(c.env, c.req.param('id')!)) ?? notFound(c);
}

/** The order for an entry: 404, or 409 `invalid_status` when it is not paid (or was cancelled or refunded). */
async function entryOrder(c: Context<AppEnv>): Promise<Order | Response> {
  const o = await orderOr404(c);
  if (o instanceof Response) return o;
  return PAID.includes(o.status) ? o : fail(c, 409, 'invalid_status');
}

/* ---------- reads ---------- */

/** Rows per page of the orders list. */
const PAGE = 100;

admin.get('/orders', async (c) => {
  const q = (k: string) => c.req.query(k);
  const s = q('status');
  if (s !== undefined && !ORDER_STATUSES.includes(s as OrderStatus)) return fail(c, 400, 'bad_request');
  const tab = (q('tab') ?? 'all') as OrderTab;
  if (!ORDER_TABS.includes(tab)) return fail(c, 400, 'bad_request');
  // The cursor is the last row's "createdAt,number": rows strictly older, the number breaking a tie on created_at.
  const before = q('before');
  const cursor = before === undefined ? null : /^(\d{1,16}),(\d{1,16})$/.exec(before);
  if (before !== undefined && !cursor) return fail(c, 400, 'bad_request');
  const id = q('id') ?? null;
  // ?q=: the order number (with or without '#'), the client's email, the buyer's company or name, an order file or workflow
  // name; case-insensitive, taken literally (LIKE wildcards escaped), bound as a value.
  const search = (q('q') ?? '').trim().slice(0, 200);
  const like = search ? `%${search.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%` : null;
  const num = /^#?\d{1,15}$/.test(search) ? search.replace('#', '') : null;
  const now = Date.now();
  const rows = (await c.env.DB.prepare(
    `select o.id, o.number, o.status, o.currency, o.net_minor as "netMinor", o.total_minor as "totalMinor", o.created_at as "createdAt", o.paid_at as "paidAt",
       o.due_date as "dueDate", o.delivered_at as "deliveredAt", o.inputs_received_at as "inputsReceivedAt", u.email,
       coalesce(o.billing_snapshot->>'companyName', o.billing_snapshot->>'fullName') as "companyName",
       array(select l.size from order_lines l where l.order_id = o.id order by l.id) as sizes,
       array(select l.name from order_lines l where l.order_id = o.id order by l.id) as names,
       ${needsMeWhySql('o', now)} as "needsMeWhy"
     from orders o left join users u on u.id = o.user_id
     where ${orderTabSql(tab, 'o', now)} and (?::text is null or o.status = ?) and (?::text is null or o.id = ?)
       and (?::bigint is null or (o.created_at, o.number) < (?::bigint, ?::bigint))
       and (?::text is null or o.number = ?::bigint or u.email ilike ? escape '\\'
         or o.billing_snapshot->>'companyName' ilike ? escape '\\' or o.billing_snapshot->>'fullName' ilike ? escape '\\'
         or exists (select 1 from order_files f where f.order_id = o.id and f.name ilike ? escape '\\')
         or exists (select 1 from order_lines l where l.order_id = o.id and l.name ilike ? escape '\\'))
     order by o.created_at desc, o.number desc limit ${PAGE + 1}`,
  ).bind(s ?? null, s ?? null, id, id, cursor?.[1] ?? null, cursor?.[1] ?? null, cursor?.[2] ?? null, like, num, like, like, like, like, like).all<AdminOrderRowDb>()).results;
  const page = rows.slice(0, PAGE);
  const last = rows.length > PAGE ? page[page.length - 1]! : null;
  return json(c, { orders: page.map(listRow), next: last ? `${last.createdAt},${last.number}` : null });
});

type AdminOrderRowDb = { createdAt: number; number: number; sizes: string[]; names: string[]; needsMeWhy: NeedsMeCode[] } & Record<string, unknown>;

/** One list row: the stored fields, the line count, and the flags the "needs me" codes give. */
function listRow(r: AdminOrderRowDb) {
  const why = r.needsMeWhy ?? [];
  return {
    ...r, lines: r.sizes.length, needsMe: why.length > 0, needsMeWhy: why,
    claimOpen: why.includes('claim'), failedRefund: why.includes('refund_failed'),
    failedJob: why.includes('job_failed') || why.includes('close_failed'), withdrawalToSettle: why.includes('withdrawal'),
  };
}

admin.get('/orders/:id', async (c) => {
  const o = await orderOr404(c);
  if (o instanceof Response) return o;
  const { billingSnapshot, ...rest } = o;
  const user = o.userId ? await c.env.DB.prepare('select email from users where id = ?').bind(o.userId).first<{ email: string }>() : null;
  const events = (await c.env.DB.prepare('select at, actor, from_status as "from", to_status as "to", note from order_events where order_id = ? order by at, id').bind(o.id).all()).results;
  const files = (await c.env.DB.prepare('select id, kind, name, size, items, created_at as "createdAt", deleted_at as "deletedAt" from order_files where order_id = ? order by created_at, id').bind(o.id).all()).results;
  const measurement = await c.env.DB.prepare('select week_before_minor as "weekBeforeMinor", runs_before as "runsBefore", weeks, entered_at as "enteredAt" from measurements where order_id = ?').bind(o.id).first<Record<string, unknown>>();
  const outcome = await c.env.DB.prepare(
    `select hours_spent as "hoursSpent", inputs_tested as "inputsTested", inputs_equal as "inputsEqual", week_before_minor as "weekBeforeMinor", runs_before as "runsBefore",
       weeks_after as "weeksAfter", saved_minor as "savedMinor", guarantee_offered as "guaranteeOffered", claimed, refunded, spend_band as "spendBand",
       spend_provider as "spendProvider", country from order_outcomes where order_id = ?`,
  ).bind(o.id).first<Record<string, unknown>>();
  const fixes = (await c.env.DB.prepare('select rule_id as "ruleId", fix_code as "fixCode", applied from fix_outcomes where order_id = ? order by id').bind(o.id).all()).results;
  const m = await loadMeasurement(c.env, o.id);
  const refunds = (await c.env.DB.prepare(
    `select id, amount_minor as "amountMinor", reason, note, steps, stripe_refund_id as "stripeRefundId", holded_credit_note_id as "holdedCreditNoteId",
       created_at as "createdAt", finished_at as "finishedAt" from refunds where order_id = ? order by created_at, id`,
  ).bind(o.id).all()).results;
  const claims = (await c.env.DB.prepare('select id, at, message, status, closed_at as "closedAt", close_note as "closeNote" from claims where order_id = ? order by at, id').bind(o.id).all()).results;
  // The Terms the order was sold under (plan 4): version 0 is the built-in defaults, published on LEGAL_PUBLISHED; any other is
  // the settings save of that number (its values stay in settings_versions, so the Terms can be rebuilt).
  const saved = o.termsVersion > 0
    ? await c.env.DB.prepare('select saved_at as "savedAt" from settings_versions where version = ?').bind(o.termsVersion).first<{ savedAt: number | string }>()
    : null;
  const termsDate = o.termsVersion > 0 ? (saved ? madridDate(Number(saved.savedAt)) : null) : LEGAL_PUBLISHED;
  // T3-m3: lines and orders from before the terms were frozen read the live settings for delivery days and inputs, as the owner's view does.
  const settings = await currentSettings(c.env);
  const lines = await orderLines(c.env.DB, o.id);
  // Task 9: what the refund dialog shows, computed here so the browser never works out money: what is left to refund, and the
  // guarantee's default amount (the covered fixes, VAT included, capped at what is left; null when no line is covered).
  const leftMinor = Math.max(0, o.totalMinor - (await refundedSoFar(c.env.DB, o.id)));
  const refundable = { leftMinor, guaranteeMinor: leftMinor > 0 ? defaultRefund(o, lines, 'guarantee', leftMinor) : null };
  const wfIds = lines.map((l) => l.workflowId).filter((x): x is string => !!x);
  const hotspots = new Map(wfIds.length
    ? (await c.env.DB.prepare(`select id, hotspots from workflows where id in (${wfIds.map(() => '?').join(', ')})`).bind(...wfIds).all<{ id: string; hotspots: number }>()).results.map((w) => [w.id, w.hotspots] as const)
    : []);
  const why = (await c.env.DB.prepare(`select ${needsMeWhySql('o')} as why from orders o where o.id = ?`).bind(o.id).first<{ why: NeedsMeCode[] }>())?.why ?? [];
  // The saved (sanitized) workflow export behind each line, while it is kept: its file name and when it was saved.
  const exports = new Map(wfIds.length
    ? (await c.env.DB.prepare(`select id, coalesce(file_name, name) as "fileName", coalesce(scanned_at, created_at) as "savedAt", r2_key is not null as "hasFile" from workflows where id in (${wfIds.map(() => '?').join(', ')})`)
      .bind(...wfIds).all<{ id: string; fileName: string; savedAt: number; hasFile: boolean }>()).results.map((w) => [w.id, w] as const)
    : []);
  // T8-r1: the order's failed jobs that still need the admin, with the two actions (retry, mark handled).
  const jobs = (await c.env.DB.prepare(
    `select j.id, j.kind, coalesce(j.payload->>'template', j.payload->>'action') as what, j.last_error as "lastError", j.run_at as at
     from jobs j, orders o where o.id = ? and ${panelFailedJobSql('o')} order by j.id`,
  ).bind(o.id).all()).results;
  return json(c, {
    ...rest, termsDate, buyerKind: billingSnapshot.kind === 'private' ? 'private' : 'business', inputs: orderInputs(o, settings), needsMe: why.length > 0, needsMeWhy: why, termsLabel: `Terms version ${o.termsVersion}${termsDate ? ` of ${formatLegalDate(termsDate)}` : ''}`, email: user?.email ?? null, companyName: buyerName(billingSnapshot), billingEmail: billingSnapshot.billingEmail, country: billingSnapshot.country,
    lines: lines.map((l) => {
      const w = l.workflowId ? exports.get(l.workflowId) : undefined;
      return { ...l, delivery: lineDelivery(l, settings), hotspots: l.workflowId ? (hotspots.get(l.workflowId) ?? null) : null, export: w?.hasFile ? { fileName: w.fileName, savedAt: w.savedAt } : null };
    }), jobs, events, files, measurement, saving: m ? savingView(m, o.netMinor) : null, outcome, fixes, refunds, claims, refundable,
  });
});

admin.get('/orders/:id/files/:fileId', async (c) => {
  const row = await c.env.DB.prepare('select name, file_key as "fileKey" from order_files where id = ? and order_id = ? and deleted_at is null')
    .bind(c.req.param('fileId'), c.req.param('id')).first<{ name: string; fileKey: string }>();
  return (row && (await downloadFile(c.env, row.name, row.fileKey))) || notFound(c);
});

// The sanitized workflow export a line was ordered from (keys, webhook URLs and pinned data removed when it was saved), streamed.
// 404 when the line has no workflow, the workflow was deleted or its file is gone.
admin.get('/orders/:id/workflows/:workflowId', async (c) => {
  const row = await c.env.DB.prepare(
    `select coalesce(w.file_name, w.name) as name, w.r2_key as "fileKey" from order_lines l join workflows w on w.id = l.workflow_id
     where l.order_id = ? and l.workflow_id = ? and w.r2_key is not null limit 1`,
  ).bind(c.req.param('id'), c.req.param('workflowId')).first<{ name: string; fileKey: string }>();
  return (row && (await downloadFile(c.env, row.name.endsWith('.json') ? row.name : `${row.name}.json`, row.fileKey))) || notFound(c);
});

/* ---------- failed jobs (ruling T8-r1) ---------- */

/** The order a job belongs to: its payload's orderId, or its refundId's order. */
async function jobOrder(db: Env['DB'], payload: Record<string, unknown>): Promise<string | null> {
  if (typeof payload.orderId === 'string') return payload.orderId;
  if (typeof payload.refundId === 'string') return (await db.prepare('select order_id as "orderId" from refunds where id = ?').bind(payload.refundId).first<{ orderId: string }>())?.orderId ?? null;
  return null;
}

type FailedJob = { id: number; kind: JobKind; payload: Record<string, unknown>; dedupeKey: string | null; status: string; handledAt: number | null };
const jobId = (c: Context) => (/^\d{1,15}$/.test(c.req.param('id') ?? '') ? Number(c.req.param('id')) : null);

// Retry: a new job with the same kind, payload and dedupe key, and the failed one marked handled ("retried as job N"), in one
// transaction. 404 unknown, 409 not_failed (not failed, or handled already).
admin.post('/jobs/:id/retry', async (c) => {
  const id = jobId(c);
  if (id === null) return notFound(c);
  const r = await c.env.DB.tx(async (db) => {
    const j = await db.prepare('select id, kind, payload, dedupe_key as "dedupeKey", status, handled_at as "handledAt", locked_until as "lockedUntil" from jobs where id = ? for update').bind(id).first<FailedJob & { lockedUntil: number | null }>();
    if (!j) return 'not_found' as const;
    if (j.status !== 'failed' || j.handledAt !== null) return 'not_failed' as const;
    // A job that failed by timeout keeps its lease (the abandoned handler may still run): the copy starts after it (T8-m1).
    const made = await enqueue(db, j.kind, j.payload, { runAt: Math.max(Date.now(), Number(j.lockedUntil ?? 0)), ...(j.dedupeKey ? { dedupeKey: j.dedupeKey } : {}) });
    await db.prepare('update jobs set handled_at = ?, handled_note = ? where id = ?')
      .bind(Date.now(), made ? `Retried as job ${made.id}` : 'Retried: the same job was already queued', id).run();
    return { jobId: made?.id ?? null, orderId: await jobOrder(db, j.payload) };
  });
  if (r === 'not_found') return notFound(c);
  if (typeof r === 'string') return fail(c, 409, r);
  if (r.orderId) touched(r.orderId);
  return json(c, { jobId: r.jobId });
});

// Mark handled: the admin dealt with the failure by hand; the job stays failed, with when and an optional note (≤ 500).
admin.post('/jobs/:id/handled', async (c) => {
  const b = await body(c);
  if (b.note !== undefined && (typeof b.note !== 'string' || b.note.length > MAX_NOTE)) return fail(c, 400, 'bad_request');
  const id = jobId(c);
  if (id === null) return notFound(c);
  const note = typeof b.note === 'string' && b.note.trim() ? b.note.trim() : null;
  const r = await c.env.DB.tx(async (db) => {
    const j = await db.prepare('select id, kind, payload, dedupe_key as "dedupeKey", status, handled_at as "handledAt" from jobs where id = ? for update').bind(id).first<FailedJob>();
    if (!j) return 'not_found' as const;
    if (j.status !== 'failed' || j.handledAt !== null) return 'not_failed' as const;
    await db.prepare('update jobs set handled_at = ?, handled_note = ? where id = ?').bind(Date.now(), note, id).run();
    return { orderId: await jobOrder(db, j.payload) };
  });
  if (r === 'not_found') return notFound(c);
  if (typeof r === 'string') return fail(c, 409, r);
  if (r.orderId) touched(r.orderId);
  return json(c, { handled: true });
});

/* ---------- status ---------- */

admin.post('/orders/:id/status', async (c) => {
  const b = await body(c);
  const to = b.to;
  if (typeof to !== 'string' || !ORDER_STATUSES.includes(to as OrderStatus)) return fail(c, 400, 'bad_request');
  if (b.note !== undefined && (typeof b.note !== 'string' || b.note.length > MAX_NOTE)) return fail(c, 400, 'bad_request');
  const note = typeof b.note === 'string' && b.note.trim() ? b.note.trim() : undefined;
  const target = to as OrderStatus;
  const orderId = c.req.param('id')!;
  if (!(await loadOrder(c.env, orderId))) return notFound(c);

  const r = await c.env.DB.tx(async (db) => {
    const o = await db.prepare(`select ${ORDER_COLUMNS} from orders where id = ? for update`).bind(orderId).first<Order>();
    if (!o) throw new OrderNotFoundError(orderId);
    if (!ADMIN_TARGETS.includes(target) || !ALLOWED[o.status].includes(target)) throw new TransitionError(o.status, target);
    let measured = false;
    if (target === 'delivered') {
      const kinds = (await db.prepare("select distinct kind from order_files where order_id = ? and kind in ('fixed', 'report') and deleted_at is null").bind(orderId).all<{ kind: string }>()).results;
      if (kinds.length < 2) throw new HttpError(409, 'missing_deliverables');
      if (o.testedOn === null || o.equalOn === null) throw new HttpError(409, 'missing_testing');
      // P40: the fixed copy must give the same results on every input tested.
      if (o.equalOn !== o.testedOn) throw new HttpError(409, 'results_differ');
    } else if (target === 'done' && o.status === 'measuring') {
      const m = await db.prepare('select weeks from measurements where order_id = ?').bind(orderId).first<{ weeks: unknown[] | string }>();
      const weeks = typeof m?.weeks === 'string' ? (JSON.parse(m.weeks) as unknown[]) : m?.weeks;
      if (!weeks?.length) throw new HttpError(409, 'no_measurement');
      measured = true;
    } else if (target === 'done') {
      // PF2: delivered, never put live: done only after goLiveDeadline (the end of the Madrid day 14 days on, QB8), with a reason. This is the fallback for a
      // never-live-close timer that failed for good (plan 3b, Task 8): the same helper, the same client email.
      if (o.deliveredAt === null || Date.now() <= goLiveDeadline(o.deliveredAt)) throw new HttpError(409, 'too_early');
      if (!note) throw new HttpError(400, 'note_required');
      await closeNeverLive(c.env, db, orderId, 'admin', note);
      return { userId: o.userId, netMinor: o.netMinor, measured };
    }
    const after = await transition(db, orderId, target, 'admin', note);
    // The funnel event (catalogue section E), in this transaction (P5); the never-live close records it in closeNeverLive.
    if (target === 'delivered' || target === 'done') {
      const lines = await orderLines(db, orderId);
      await recordEvent(c.env, {
        kind: target, userId: o.userId, orderId,
        props: {
          orderId, lines: lines.length, ...sizeCounts(lines), netMinor: after.netMinor, currency: after.currency,
          guaranteeOffered: lines.some((l) => l.guaranteeOffered),
        },
      }, db);
    }
    if (o.userId && target === 'delivered') await enqueue(db, 'email', { template: 'order-delivered', orderId }, { dedupeKey: `email:order-delivered:${orderId}` });
    if (o.userId && measured) await enqueue(db, 'email', { template: 'order-result', orderId }, { dedupeKey: `email:order-result:${orderId}` });
    return { userId: o.userId, netMinor: after.netMinor, measured };
  });
  if (r.userId) publish(r.userId, { type: 'order', orderId, status: target, change: 'status' });
  touched(orderId);
  if (r.measured) {
    const m = await loadMeasurement(c.env, orderId);
    if (m) await upsertOutcome(c.env, orderId, { savedMinor: savingView(m, r.netMinor).savedMinor });
  }
  return json(c, { status: target });
});

/* ---------- deliverables ---------- */

const DELIVERABLE_EXT = { fixed: 'json', report: 'pdf' } as const;

admin.post('/orders/:id/deliverables', async (c) => {
  const orderId = c.req.param('id')!;
  const order = await loadOrder(c.env, orderId);
  if (!order) return notFound(c);
  if (!DELIVERY_STATUSES.includes(order.status)) return fail(c, 409, 'not_accepting_files');
  if (!order.userId) return fail(c, 409, 'no_account');
  const up = await readUpload(c.req.raw, DELIVERABLE_MAX_BYTES);
  if ('code' in up) return fail(c, up.status, up.code);
  const kind = up.fields.get('kind');
  if (kind !== 'fixed' && kind !== 'report') return fail(c, 400, 'bad_request');
  const ext = DELIVERABLE_EXT[kind];
  if (up.ext !== ext || !(kind === 'fixed' ? sniffJson(up.bytes) : sniffProof('pdf', up.bytes))) return fail(c, 400, 'bad_file');

  const fileId = randomId();
  const key = `u/${order.userId}/orders/${orderId}/delivery/${kind}-${fileId}.${ext}`;
  await c.env.FILES.put(key, up.bytes);
  let r: { status: OrderStatus; old: string[] } | 'closed';
  try {
    r = await c.env.DB.tx(async (db) => {
      const o = await db.prepare('select status from orders where id = ? for update').bind(orderId).first<{ status: OrderStatus }>();
      if (!o || !DELIVERY_STATUSES.includes(o.status)) return 'closed' as const;
      const now = Date.now();
      // One live version per kind: the earlier file's row is marked removed, the file itself goes after commit.
      const old = (await db.prepare("update order_files set deleted_at = ? where order_id = ? and kind = ? and deleted_at is null returning file_key as \"fileKey\"")
        .bind(now, orderId, kind).all<{ fileKey: string }>()).results.map((x) => x.fileKey);
      await db.prepare('insert into order_files (id, order_id, kind, name, file_key, size, created_at) values (?, ?, ?, ?, ?, ?, ?)')
        .bind(fileId, orderId, kind, up.name, key, up.bytes.byteLength, now).run();
      return { status: o.status, old };
    });
  } catch (err) {
    await c.env.FILES.delete(key).catch(() => undefined);
    throw err;
  }
  if (r === 'closed') {
    await c.env.FILES.delete(key).catch(() => undefined);
    return fail(c, 409, 'not_accepting_files');
  }
  // Best effort: a file that stays behind is only unreferenced bytes under the account's prefix.
  if (r.old.length) await Promise.resolve(c.env.FILES.delete(r.old)).catch(() => undefined);
  if (r.status !== 'in_progress') publish(order.userId, { type: 'order', orderId, status: r.status, change: 'files' });
  touched(orderId);
  return json(c, { file: { id: fileId, kind, name: up.name } });
});

/* ---------- entries ---------- */

admin.post('/orders/:id/testing', async (c) => {
  const b = await body(c);
  if (!wholeNumber(b.testedOn, 1, 100_000) || !wholeNumber(b.equalOn, 0, 100_000) || b.equalOn > b.testedOn) return fail(c, 400, 'bad_request');
  const o = await entryOrder(c);
  if (o instanceof Response) return o;
  await c.env.DB.prepare('update orders set tested_on = ?, equal_on = ? where id = ?').bind(b.testedOn, b.equalOn, o.id).run();
  await upsertOutcome(c.env, o.id, { inputsTested: b.testedOn, inputsEqual: b.equalOn });
  touched(o.id);
  return json(c, { testedOn: b.testedOn, equalOn: b.equalOn });
});

function parseMeasurement(b: Record<string, unknown>): MeasurementInput {
  const weeks = b.weeks;
  if (!wholeNumber(b.weekBeforeMinor, 0, 1e12) || !wholeNumber(b.runsBefore, 1, 1e9) || !Array.isArray(weeks) || weeks.length < 1 || weeks.length > MAX_WEEKS) return bad();
  const clean = weeks.map((w) => {
    if (!isObject(w) || !wholeNumber(w.costMinor, 0, 1e12) || !wholeNumber(w.runs, 0, 1e9)) return bad();
    return { costMinor: w.costMinor as number, runs: w.runs as number };
  });
  return { weekBeforeMinor: b.weekBeforeMinor, runsBefore: b.runsBefore, weeks: clean };
}

admin.post('/orders/:id/measurement', async (c) => {
  const m = parseMeasurement(await body(c));
  const o = await entryOrder(c);
  if (o instanceof Response) return o;
  await c.env.DB.prepare(
    `insert into measurements (order_id, week_before_minor, runs_before, weeks, entered_at) values (?, ?, ?, ?::jsonb, ?)
     on conflict (order_id) do update set week_before_minor = excluded.week_before_minor, runs_before = excluded.runs_before, weeks = excluded.weeks, entered_at = excluded.entered_at`,
  ).bind(o.id, m.weekBeforeMinor, m.runsBefore, JSON.stringify(m.weeks), Date.now()).run();
  const s = savingView(m, o.netMinor);
  await upsertOutcome(c.env, o.id, { weekBeforeMinor: m.weekBeforeMinor, runsBefore: m.runsBefore, weeksAfter: m.weeks, savedMinor: s.savedMinor });
  // The owner's page reads the order again: the claim panel depends on the weeks entered (QA36).
  if (o.userId) publish(o.userId, { type: 'order', orderId: o.id, status: o.status, change: 'measurement' });
  touched(o.id);
  return json(c, { saving: s });
});

admin.post('/orders/:id/spend-proof', async (c) => {
  const b = await body(c);
  if (typeof b.checked !== 'boolean' || !wholeNumber(b.monthlySpendMinor, 0, 1e12) || !(SPEND_PROVIDERS as readonly unknown[]).includes(b.provider)) return fail(c, 400, 'bad_request');
  const o = await entryOrder(c);
  if (o instanceof Response) return o;
  const provider = b.provider as SpendProvider;
  await c.env.DB.prepare('update orders set spend_proof_checked = ?, spend_proof_monthly_minor = ?, spend_provider = ? where id = ?')
    .bind(b.checked, b.monthlySpendMinor, provider, o.id).run();
  // The outcome keeps the band and the provider only, and only for a proof that checked out.
  await upsertOutcome(c.env, o.id, { spendBand: b.checked ? spendBand(b.monthlySpendMinor) : null, spendProvider: b.checked ? provider : null });
  touched(o.id);
  return json(c, { checked: b.checked });
});

admin.post('/orders/:id/hours', async (c) => {
  const b = await body(c);
  // At most two decimals, and above zero once rounded (0.004 is not 0.00 hours).
  if (typeof b.hours !== 'number' || !Number.isFinite(b.hours) || b.hours > 200 || Math.abs(b.hours * 100 - Math.round(b.hours * 100)) > 1e-6 || Math.round(b.hours * 100) <= 0) return fail(c, 400, 'bad_request');
  const o = await entryOrder(c);
  if (o instanceof Response) return o;
  const hours = Math.round(b.hours * 100) / 100;
  await upsertOutcome(c.env, o.id, { hoursSpent: hours });
  touched(o.id);
  return json(c, { hours });
});

admin.post('/orders/:id/fixes', async (c) => {
  const b = await body(c);
  if (!Array.isArray(b.fixes) || b.fixes.length > MAX_FIXES) return fail(c, 400, 'bad_request');
  const fixes: FixEntry[] = b.fixes.map((f: unknown) => {
    if (!isObject(f) || !(RULES as readonly unknown[]).includes(f.ruleId) || !(FIX_CODES as readonly unknown[]).includes(f.fixCode) || typeof f.applied !== 'boolean') return bad();
    return { ruleId: f.ruleId as string, fixCode: f.fixCode as FixCode, applied: f.applied };
  });
  const o = await entryOrder(c);
  if (o instanceof Response) return o;
  await replaceFixes(c.env, o.id, fixes);
  touched(o.id);
  return json(c, { fixes: fixes.length });
});

/* ---------- reminder and due date ---------- */

admin.post('/orders/:id/reminder', async (c) => {
  const o = await orderOr404(c);
  if (o instanceof Response) return o;
  if (o.status !== 'data_requested' || o.inputsReceivedAt !== null || !o.userId) return fail(c, 409, 'not_waiting');
  // A second click while the first is still queued adds nothing; once it is sent, another can follow.
  await c.env.DB.tx((db) => enqueue(db, 'email', { template: 'inputs-reminder', orderId: o.id }, { dedupeKey: `email:inputs-reminder:${o.id}:manual` }));
  touched(o.id);
  return json(c, { queued: true });
});

const isMadridDate = (s: string): boolean => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  return !!m && new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!)).toISOString().slice(0, 10) === s;
};

admin.patch('/orders/:id', async (c) => {
  const b = await body(c);
  const hasDue = b.dueDate !== undefined;
  const hasNote = b.note !== undefined;
  if (!hasDue && !hasNote) return fail(c, 400, 'bad_request');
  if (hasDue && (typeof b.dueDate !== 'string' || !isMadridDate(b.dueDate))) return fail(c, 400, 'bad_request');
  if (hasNote && (typeof b.note !== 'string' || b.note.length > MAX_ADMIN_NOTE)) return fail(c, 400, 'bad_request');
  const o = await orderOr404(c);
  if (o instanceof Response) return o;
  const note = hasNote ? ((b.note as string).trim() || null) : o.adminNote;
  const dueDate = hasDue ? (b.dueDate as string) : o.dueDate;
  await c.env.DB.prepare('update orders set due_date = ?, admin_note = ? where id = ?').bind(dueDate, note, o.id).run();
  if (hasDue && o.userId) publish(o.userId, { type: 'order', orderId: o.id, status: o.status, change: 'due' });
  touched(o.id);
  return json(c, { dueDate, note });
});

/* ---------- refunds (Task 11, P30) ---------- */

// A refund of a paid order: the row and its `refund` job in one transaction with the order locked, so two refunds at once
// (two tabs, a client's cancel) never pass the total: 0 < amount ≤ total − the refunds not failed. Without an amount, the
// rest of the total, VAT included. A guarantee refund of an order that mixes S/M and L lines needs the amount (P30): the
// admin enters it. The runner (worker/lib/refund.ts) does Stripe, the credit note, the status and email 8.
admin.post('/orders/:id/refund', async (c) => {
  const b = await body(c);
  if (typeof b.reason !== 'string' || !(REFUND_REASONS as readonly string[]).includes(b.reason)) return fail(c, 400, 'bad_request');
  if (b.amountMinor !== undefined && !wholeNumber(b.amountMinor, 1, 1e12)) return fail(c, 400, 'bad_request');
  if (b.note !== undefined && (typeof b.note !== 'string' || b.note.length > MAX_NOTE)) return fail(c, 400, 'bad_request');
  if (b.newCreditNote !== undefined && b.newCreditNote !== true) return fail(c, 400, 'bad_request');
  const reason = b.reason as RefundReason;
  const note = typeof b.note === 'string' && b.note.trim() ? b.note.trim() : null;
  const orderId = c.req.param('id')!;
  if (!(await loadOrder(c.env, orderId))) return notFound(c);
  const r = await c.env.DB.tx(async (db) => {
    const o = await db.prepare(`select ${ORDER_COLUMNS} from orders where id = ? for update`).bind(orderId).first<Order>();
    if (!o) return 'gone' as const;
    if (o.paidAt === null || o.status === 'pending_payment') return 'not_paid' as const;
    // C1: a failed refund whose credit note exists is refunded again with its retry, which reuses that credit note. A new
    // refund here would issue a second one, so the admin must ask for it.
    if (b.newCreditNote !== true) {
      const held = await failedWithCreditNote(db, orderId);
      if (held) return { held };
    }
    const left = o.totalMinor - (await refundedSoFar(db, orderId));
    if (left <= 0) return 'nothing_to_refund' as const;
    // Without an amount: the rest of the total; for a guarantee refund, the covered fixes only (QA36).
    const amount = (b.amountMinor as number | undefined) ?? defaultRefund(o, await orderLines(db, orderId), reason, left);
    if (amount === null) return 'amount_required' as const;
    if (amount > left) return 'exceeds_remaining' as const;
    return { refundId: await queueRefund(db, orderId, amount, reason, note), amountMinor: amount };
  });
  if (r === 'gone') return notFound(c);
  if (r === 'amount_required') return fail(c, 400, r);
  if (typeof r === 'string') return fail(c, 409, r);
  if ('held' in r) return json(c, { error: 'failed_refund_has_credit_note', refundId: r.held }, 409);
  touched(orderId);
  return json(c, r);
});

// C1 (plan 3b, Task 9): a refund Stripe failed is refunded again with its own credit note (queueRetry). One transaction: the
// order locked, then the failed row, so the retry, a second retry and any other refund of the order are serialised. 404 for an
// unknown refund; 409 not_failed (not marked failed), already_retried (retried before), exceeds_remaining (its amount is more
// than what is left of the total now).
admin.post('/refunds/:refundId/retry', async (c) => {
  const refundId = c.req.param('refundId')!;
  const r = await c.env.DB.tx(async (db) => {
    const found = await db.prepare('select order_id as "orderId" from refunds where id = ?').bind(refundId).first<{ orderId: string }>();
    if (!found) return 'not_found' as const;
    const o = await db.prepare(`select ${ORDER_COLUMNS} from orders where id = ? for update`).bind(found.orderId).first<Order>();
    const failed = o ? await loadRefund(db, refundId, true) : null;
    if (!o || !failed) return 'not_found' as const;
    if (!failed.steps.failed) return 'not_failed' as const;
    if (failed.steps.retriedBy) return 'already_retried' as const;
    if (failed.amountMinor > o.totalMinor - (await refundedSoFar(db, o.id))) return 'exceeds_remaining' as const;
    return { refundId: await queueRetry(db, failed), amountMinor: failed.amountMinor, orderId: o.id };
  });
  if (r === 'not_found') return notFound(c);
  if (typeof r === 'string') return fail(c, 409, r);
  touched(r.orderId);
  return json(c, { refundId: r.refundId, amountMinor: r.amountMinor });
});

/** Longest reason for closing a claim. */
const MAX_CLOSE_NOTE = 2000;

// QA34: the admin closes the open guarantee claim without a refund (a condition the site cannot check failed). One
// transaction with the order locked: the claim `rejected` with the reason, and an order_events note. No client email; the
// owner's page reads the order again on its `claim` event, and the client may file again while still eligible.
admin.post('/orders/:id/claim/close', async (c) => {
  const b = await body(c);
  if (b.note !== undefined && (typeof b.note !== 'string' || b.note.length > MAX_CLOSE_NOTE)) return fail(c, 400, 'bad_request');
  const note = typeof b.note === 'string' ? b.note.trim() : '';
  if (!note) return fail(c, 400, 'note_required');
  const orderId = c.req.param('id')!;
  if (!(await loadOrder(c.env, orderId))) return notFound(c);
  const r = await c.env.DB.tx(async (db) => {
    const o = await db.prepare('select status, user_id as "userId" from orders where id = ? for update').bind(orderId).first<{ status: OrderStatus; userId: string | null }>();
    if (!o) return 'gone' as const;
    const now = Date.now();
    const closed = await db.prepare("update claims set status = 'rejected', closed_at = ?, close_note = ? where order_id = ? and status = 'open' returning id")
      .bind(now, note, orderId).first<{ id: string }>();
    if (!closed) return 'no_open_claim' as const;
    await db.prepare("insert into order_events (order_id, at, actor, from_status, to_status, note) values (?, ?, 'admin', ?, ?, ?)")
      .bind(orderId, now, o.status, o.status, `Guarantee claim closed: ${note}`).run();
    return o;
  });
  if (r === 'gone') return notFound(c);
  if (r === 'no_open_claim') return fail(c, 409, r);
  if (r.userId) publish(r.userId, { type: 'order', orderId, status: r.status, change: 'claim' });
  touched(orderId);
  return json(c, { status: 'rejected' });
});

// QB13: terms §15 accepts a withdrawal by email, which no screen records. The admin enters when it reached us.
admin.post('/orders/:id/withdraw', async (c) => {
  const b = await body(c);
  const receivedAt = b.receivedAt;
  if (typeof receivedAt !== 'number' || !Number.isSafeInteger(receivedAt) || receivedAt <= 0 || receivedAt > Date.now()) return fail(c, 400, 'bad_request');
  return json(c, await withdrawOrderByEmail(c.env, c.req.param('id')!, receivedAt));
});

/* ---------- custom quotes (Task 13) ---------- */

// Plan 4: one account's custom quotes, newest first (the client page and the orders panel). userId is required.
admin.get('/quotes', async (c) => {
  const userId = c.req.query('userId');
  if (!userId) return fail(c, 400, 'bad_request');
  const quotes = (await c.env.DB.prepare(
    `select q.id, q.user_id as "userId", q.title, q.workflows, q.ai_nodes as "aiNodes", q.amount_minor as "amountMinor", q.currency,
       q.delivery_days as "deliveryDays", q.valid_until as "validUntil", q.created_at as "createdAt", q.accepted_order_id as "acceptedOrderId"
     from quotes q where q.user_id = ? order by q.created_at desc, q.id desc limit 200`,
  ).bind(userId).all()).results;
  return json(c, { quotes });
});

const MAX_TITLE = 120;
/** Stripe's largest charge: 99,999,999.99 in major units. */
const MAX_QUOTE_MINOR = 9_999_999_999;
const MAX_INT = 2_147_483_647;

admin.post('/quotes', async (c) => {
  const b = await body(c);
  const email = normalizeEmail(b.email);
  const title = typeof b.title === 'string' ? b.title.trim() : '';
  if (!email || !title || title.length > MAX_TITLE) return bad();
  if (!wholeNumber(b.workflows, 1, MAX_INT) || !wholeNumber(b.aiNodes, 1, MAX_INT)) return bad();
  if (!wholeNumber(b.amountMinor, 1, MAX_QUOTE_MINOR)) return bad();
  if (typeof b.currency !== 'string' || !(availableCurrencies((await currentSettings(c.env)).prices) as string[]).includes(b.currency)) return bad();
  if (!wholeNumber(b.deliveryDays, 1, 90)) return bad();
  if (typeof b.validUntil !== 'string' || !isMadridDate(b.validUntil) || b.validUntil < madridDate(Date.now())) return bad();
  const found = await findOrCreateUser(c.env, email);
  if (!found) return fail(c, 500, 'server_error');
  const quoteId = randomId();
  await c.env.DB.tx(async (db) => {
    await db.prepare(
      `insert into quotes (id, user_id, title, workflows, ai_nodes, amount_minor, currency, delivery_days, valid_until, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(quoteId, found.user.id, title, b.workflows, b.aiNodes, b.amountMinor, b.currency, b.deliveryDays, b.validUntil, Date.now()).run();
    await enqueue(db, 'email', { template: 'custom-quote', quoteId }, { dedupeKey: `email:quote:${quoteId}` });
  });
  publish(found.user.id, { type: 'quotes', change: 'created' });
  return json(c, { quoteId }, 201);
});
