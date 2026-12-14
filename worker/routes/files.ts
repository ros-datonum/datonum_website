// Order uploads and downloads (plan 3, Task 8), mounted under /api/orders behind requireFeature('orders'). Owner only: another
// account's order is a 404, like a missing one.
//   POST /api/orders/:id/inputs        multipart: one file (.json, .csv, .txt) + confirmNoPersonalData=true
//                                      -> { file: { id, name, items } }; only while data_requested or in_progress (P14/P25)
//   POST /api/orders/:id/inputs/done   { fileIds } -> { files, items }; records `inputs_sent` (source upload) for the files
//                                      not counted before (order_files.counted_at), so a repeat records nothing
//   POST /api/orders/:id/spend-proof   multipart: one file (.pdf, .png, .jpg) -> { file: { id, name } }; an order with an S or
//                                      M line that carries the guarantee, from pending_payment until delivery (P15, QA28)
//   GET  /api/orders/:id/files/:fileId the file as an attachment. Deliverables (`fixed`, `report`) only once the order is
//                                      delivered; the client's own inputs and proofs always; removed files never (P24)
// Uploads: one file per request, at most the settings' `inputs.maxFileMb` (maxUploadBytes, read on each request). The body is
// read as it streams in and cut off past the cap,
// whatever Content-Length says (nginx and the server's bodyLimit stay at 9 MiB above this). The extension is checked and
// the content sniffed (JSON parses; CSV and TXT are UTF-8 text; PDF, PNG and JPG by their magic bytes). File keys are made
// of ids only (`u/{userId}/orders/{orderId}/inputs/{fileId}.{ext}`, `.../spend-proof/{fileId}.{ext}`; deliverables, written
// by the admin in Task 9, under `.../delivery/`), so the user prefix removes them with the account. The client's file name
// is kept only as a display field, cleaned. 60 uploads per hour per account, both kinds together.
// Errors: 400 bad_request | bad_file | confirm_required, 401, 404 not_found, 409 not_accepting_inputs | not_accepting_proof |
// not_needed | too_many_files (a sixth spend proof), 413 too_large, 429 too_many.
import { Hono, type Context } from 'hono';
import type { AppEnv, Db } from '../env';
import { publish, publishAdmin } from '../lib/bus';
import { reserveKeySlot } from '../lib/codes';
import { readLimited, recordEvent } from '../lib/facts';
import { fail, json } from '../lib/http';
import { randomId } from '../lib/ids';
import { cancelJobs } from '../lib/jobs';
import { loadOwnOrder, orderLines, type OrderStatus } from '../lib/orders';
import { downloadFile, readUpload, sniffInput, sniffProof, attachment } from '../lib/uploads';
import { requireUser } from '../lib/session';
import { addWorkdays, dueDays, madridDate } from '../lib/workdays';
import { currentSettings } from '../lib/settings';
import { INPUT_STATUSES, MAX_PROOF_FILES, PROOF_EXTS, PROOF_STATUSES, maxUploadBytes } from '../../src/lib/orderView';
import type { Settings } from '../../src/lib/settings';

export const files = new Hono<AppEnv>();

export { attachment };

/** Uploads per account per hour (inputs and spend proofs together). */
export const UPLOAD_LIMIT = 60;
const HOUR_MS = 3_600_000;
type Kind = 'input' | 'spend_proof';

/** Spend-proof files the order holds now (removed ones don't count). */
const proofCount = async (db: Db, orderId: string) =>
  Number((await db.prepare("select count(*) as n from order_files where order_id = ? and kind = 'spend_proof' and deleted_at is null").bind(orderId).first<{ n: number }>())?.n ?? 0);

/**
 * The first inputs of an order (an upload or a pick from n8n), inside the transaction that holds the order row lock: the
 * clock for delivery starts (R5, P25) and the reminder and day-60 timers stop. The due date uses the delivery days frozen on
 * each line when the order was created (T2-r2); a line from before takes those of the live settings (`delivery`, read by the
 * caller before the transaction). True when these were the first.
 */
export async function firstInputs(
  db: Db, orderId: string, o: { receivedAt: number | null; quoteId: string | null }, now: number, delivery: Settings['delivery'],
): Promise<boolean> {
  if (o.receivedAt !== null) return false;
  const quote = o.quoteId ? await db.prepare('select delivery_days as d from quotes where id = ?').bind(o.quoteId).first<{ d: number | null }>() : null;
  const due = addWorkdays(madridDate(now), dueDays({ lines: await orderLines(db, orderId), quoteDeliveryDays: quote?.d ?? null }, delivery));
  await db.prepare('update orders set inputs_received_at = ?, due_date = coalesce(due_date, ?) where id = ?').bind(now, due, orderId).run();
  await cancelJobs(db, `inputs:${orderId}:`);
  return true;
}

/**
 * The counted-once path (QA30): marks the order's input files `ids` counted, only those not counted before, and records
 * one `inputs_sent` event for them with the transaction's `db` (P5). Returns what it counted.
 */
export async function countInputs(
  env: AppEnv['Bindings'], db: Db, userId: string, orderId: string, ids: string[], source: 'upload' | 'n8n',
): Promise<{ files: number; items: number }> {
  const marks = ids.map(() => '?').join(', ');
  const fresh = (await db.prepare(
    `update order_files set counted_at = ? where order_id = ? and kind = 'input' and counted_at is null and id in (${marks}) returning id, items`,
  ).bind(Date.now(), orderId, ...ids).all<{ id: string; items: number | null }>()).results;
  const items = fresh.reduce((a, f) => a + (f.items ?? 0), 0);
  if (fresh.length) await recordEvent(env, { kind: 'inputs_sent', userId, orderId, props: { orderId, files: fresh.length, items, source } }, db);
  return { files: fresh.length, items };
}

/**
 * The common path of both uploads: owner, status, rate limit, body, then the file on the volume and its row in one
 * transaction with the order locked (the status checked again there, so a cancel in between wins and the file goes again).
 */
async function upload(c: Context<AppEnv>, kind: Kind): Promise<Response> {
  const user = c.get('user')!;
  const orderId = c.req.param('id')!;
  const order = await loadOwnOrder(c.env, user.id, orderId);
  if (!order) return fail(c, 404, 'not_found');
  const allowed = kind === 'input' ? INPUT_STATUSES : PROOF_STATUSES;
  const closed = kind === 'input' ? 'not_accepting_inputs' : 'not_accepting_proof';
  if (!allowed.includes(order.status) || (kind === 'spend_proof' && order.deliveredAt !== null)) return fail(c, 409, closed);
  // The proof only counts for an S or M line that carries the guarantee (QA28); anything else has nothing to prove.
  if (kind === 'spend_proof' && !(await orderLines(c.env.DB, orderId)).some((l) => (l.size === 'S' || l.size === 'M') && l.guaranteeOffered)) return fail(c, 409, 'not_needed');
  // At most MAX_PROOF_FILES proofs per order (QA30); checked again under the order lock below.
  if (kind === 'spend_proof' && (await proofCount(c.env.DB, orderId)) >= MAX_PROOF_FILES) return fail(c, 409, 'too_many_files');
  const slot = await reserveKeySlot(c.env, `uploads:${user.id}`, UPLOAD_LIMIT, HOUR_MS);
  if (!slot.ok) {
    c.header('Retry-After', String(slot.retryAfter));
    return json(c, { error: 'too_many', retryAfter: slot.retryAfter }, 429);
  }
  const settings = await currentSettings(c.env);
  const up = await readUpload(c.req.raw, maxUploadBytes(settings));
  if ('code' in up) return fail(c, up.status, up.code);
  let items: number | null = null;
  if (kind === 'input') {
    items = sniffInput(up.ext, up.bytes);
    if (items === null) return fail(c, 400, 'bad_file');
    if (up.fields.get('confirmNoPersonalData') !== 'true') return fail(c, 400, 'confirm_required');
  } else if (!(PROOF_EXTS as readonly string[]).includes(up.ext) || !sniffProof(up.ext, up.bytes)) {
    return fail(c, 400, 'bad_file');
  }

  const fileId = randomId();
  const key = `u/${user.id}/orders/${orderId}/${kind === 'input' ? 'inputs' : 'spend-proof'}/${fileId}.${up.ext}`;
  await c.env.FILES.put(key, up.bytes);
  let r: { status: OrderStatus; first: boolean } | 'gone' | 'closed' | 'full';
  try {
    r = await c.env.DB.tx(async (db) => {
      const o = await db.prepare('select status, delivered_at as "deliveredAt", inputs_received_at as "receivedAt", quote_id as "quoteId" from orders where id = ? and user_id = ? for update')
        .bind(orderId, user.id).first<{ status: OrderStatus; deliveredAt: number | null; receivedAt: number | null; quoteId: string | null }>();
      if (!o) return 'gone' as const;
      if (!allowed.includes(o.status) || (kind === 'spend_proof' && o.deliveredAt !== null)) return 'closed' as const;
      if (kind === 'spend_proof' && (await proofCount(db, orderId)) >= MAX_PROOF_FILES) return 'full' as const;
      const now = Date.now();
      await db.prepare('insert into order_files (id, order_id, kind, name, file_key, size, items, created_at) values (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(fileId, orderId, kind, up.name, key, up.bytes.byteLength, items, now).run();
      if (kind !== 'input') return { status: o.status, first: false };
      return { status: o.status, first: await firstInputs(db, orderId, o, now, settings.delivery) };
    });
  } catch (err) {
    await c.env.FILES.delete(key).catch(() => undefined);
    throw err;
  }
  if (r === 'gone' || r === 'closed' || r === 'full') {
    await c.env.FILES.delete(key).catch(() => undefined);
    return r === 'gone' ? fail(c, 404, 'not_found') : fail(c, 409, r === 'full' ? 'too_many_files' : closed);
  }
  publish(user.id, { type: 'order', orderId, status: r.status, change: 'files' });
  if (r.first) publishAdmin({ type: 'admin', change: 'inputs_received', orderId });
  return json(c, { file: kind === 'input' ? { id: fileId, name: up.name, items } : { id: fileId, name: up.name } });
}

files.post('/:id/inputs', requireUser(), (c) => upload(c, 'input'));
files.post('/:id/spend-proof', requireUser(), (c) => upload(c, 'spend_proof'));

/** Files one "Send N inputs" covers at most (the dialog sends each file on its own, then this once). */
const MAX_DONE_FILES = UPLOAD_LIMIT;

files.post('/:id/inputs/done', requireUser(), async (c) => {
  const user = c.get('user')!;
  const orderId = c.req.param('id');
  const order = await loadOwnOrder(c.env, user.id, orderId);
  if (!order) return fail(c, 404, 'not_found');
  if (!INPUT_STATUSES.includes(order.status)) return fail(c, 409, 'not_accepting_inputs');
  const text = await readLimited(c.req.raw, 16 * 1024);
  if (text === null) return fail(c, 413, 'too_large');
  let ids: unknown;
  try {
    ids = (JSON.parse(text) as { fileIds?: unknown }).fileIds;
  } catch {
    return fail(c, 400, 'bad_request');
  }
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_DONE_FILES || !ids.every((x) => typeof x === 'string' && x.length <= 64)) return fail(c, 400, 'bad_request');
  const unique = [...new Set(ids as string[])];
  const marks = unique.map(() => '?').join(', ');
  const known = (await c.env.DB.prepare(
    `select id from order_files where order_id = ? and kind = 'input' and deleted_at is null and id in (${marks})`,
  ).bind(orderId, ...unique).all<{ id: string }>()).results;
  if (known.length !== unique.length) return fail(c, 400, 'bad_request');
  // Only files not counted before (QA30): a repeated "done" records nothing new. Marked and recorded in one transaction.
  const r = await c.env.DB.tx((db) => countInputs(c.env, db, user.id, orderId, unique, 'upload'));
  return json(c, r);
});

files.get('/:id/files/:fileId', requireUser(), async (c) => {
  const user = c.get('user')!;
  const order = await loadOwnOrder(c.env, user.id, c.req.param('id'));
  if (!order) return fail(c, 404, 'not_found');
  const row = await c.env.DB.prepare(
    `select name, file_key as "fileKey" from order_files
     where id = ? and order_id = ? and deleted_at is null and (kind in ('input', 'spend_proof') or ?)`,
  ).bind(c.req.param('fileId'), order.id, order.deliveredAt !== null).first<{ name: string; fileKey: string }>();
  const res = row ? await downloadFile(c.env, row.name, row.fileKey) : null;
  return res ?? fail(c, 404, 'not_found');
});
