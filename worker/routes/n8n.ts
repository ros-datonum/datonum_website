// The n8n API connection (plan 3, Task 15), mounted at /api/n8n behind requireFeature('n8n'); the inputs route below is
// mounted under /api/orders behind both `orders` and `n8n`. Every request to the client's n8n goes through guardedGet
// (worker/lib/n8nGuard.ts) via worker/lib/n8n.ts. The API key is sealed (worker/lib/n8n.ts) and never returned or logged.
//   GET    /api/n8n                     -> { connected, url, connectedAt, lastSync, syncing, pendingDisconnect }
//   PUT    /api/n8n { url, apiKey }     -> tests the key with GET /api/v1/workflows?limit=1, stores it sealed, queues the
//                                         first sync: { connected: true, url, syncId } (url as stored)
//   POST   /api/n8n/sync                -> 202 { syncId }; one queued sync per account (P1): while one is queued this
//                                         answers its id and queues nothing
//   DELETE /api/n8n                     -> { deleted: true } now, or { deleted: false } while an active order uses n8n
//                                         data (the key goes when the last such order ends, worker/lib/orders.ts)
//   GET    /api/n8n/executions?workflowId= -> { executions: [{ id, startedAt }] }, the last 50 of one synced workflow
//   POST   /api/orders/:id/inputs/from-n8n/check { executionIds }
//          -> { executions: [{ id, size, items, hints, tooLarge }] }: what the send would store, with the personal-data
//          hints, before anything is stored (QA40); stores and records nothing
//   POST   /api/orders/:id/inputs/from-n8n { executionIds, confirmNoPersonalData: true }
//          -> { files: [{ id, execution, name, items }], items, skipped }: reads the executions again and saves each one's
//          input data as an input file (the settings' maxFileMb at most, with its n8n execution id), the same status rule and first-upload
//          path as uploads, `orders.uses_n8n`, `inputs_sent` (source n8n). Executions already stored on the order are
//          skipped (`skipped`), so a retry stores and counts nothing twice. Reading is bounded at 45 s (504, nothing stored).
// Connect and sync share 10 per hour per account; the executions list and the check 60 per hour together; the send takes
// one slot of the shared upload limit (60 per hour). Without N8N_KEY_SECRET every route but DELETE answers 503 `unavailable`; a stored
// key that does not open (wrong secret) is 503 too, and stays stored.
// Errors: 400 bad_request | bad_n8n_url { reason } | n8n_key | confirm_required | not_on_order, 401, 404 not_found,
// 409 not_connected | not_n8n | not_accepting_inputs, 413 too_large, 429 too_many, 502 n8n_unreachable { reason }, 503,
// 504 n8n_unreachable { reason: 'timeout' } (the execution read's deadline, PICK_DEADLINE_MS).
import { Hono, type Context } from 'hono';
import type { AppEnv, Env } from '../env';
import { publish, publishAdmin } from '../lib/bus';
import { reserveKeySlot } from '../lib/codes';
import { readLimited } from '../lib/facts';
import { fail, json } from '../lib/http';
import { randomId } from '../lib/ids';
import { cancelJobs, enqueue } from '../lib/jobs';
import { KeyOpenError, executionInput, failureReason, loadConnection, openKey, recentExecutions, sealKey, testConnection, usable } from '../lib/n8n';
import { parseN8nUrl } from '../lib/n8nGuard';
import { loadOwnOrder, orderInputs, type OrderStatus } from '../lib/orders';
import { ACTIVE_STATUSES } from '../lib/orderStatus';
import { requireUser } from '../lib/session';
import { countInputs, firstInputs, UPLOAD_LIMIT } from './files';
import { INPUT_STATUSES, countItems, maxUploadBytes, personalDataHints } from '../../src/lib/orderView';
import { currentSettings } from '../lib/settings';
import type { Settings } from '../../src/lib/settings';

export const n8n = new Hono<AppEnv>();
export const n8nInputs = new Hono<AppEnv>();

const HOUR_MS = 3_600_000;
/** Connects and syncs per account per hour, together. */
export const N8N_LIMIT = 10;
/** Execution lists per account per hour (each one is a request to the client's n8n). */
export const EXECUTIONS_LIMIT = 60;
const ACTIVE_SQL = ACTIVE_STATUSES.map((s) => `'${s}'`).join(', ');
/**
 * The sync job's dedupe key, one per connection (P1 within a connection, QA41): `n8n-sync:{userId}:{connectedAt}`. A
 * reconnect cancels the old connection's queued sync and queues its own, so a sync still running for the old connection
 * never hands back its id; that one stops at its next request (worker/lib/n8n.ts).
 */
const syncKey = (userId: string, connectedAt: number) => `n8n-sync:${userId}:${connectedAt}`;
/** Every sync job of the account, whatever connection (`cancelJobs` prefix). */
const syncPrefix = (userId: string) => `n8n-sync:${userId}:`;

/** No N8N_KEY_SECRET: the n8n routes are unavailable (the server keeps running). DELETE never needs the key. */
const needSecret = async (c: Context<AppEnv>, next: () => Promise<void>) => {
  if (!c.env.N8N_KEY_SECRET && c.req.method !== 'DELETE') return fail(c, 503, 'unavailable');
  await next();
};
n8n.use('*', needSecret);

const tooMany = (c: Context<AppEnv>, retryAfter: number) => {
  c.header('Retry-After', String(retryAfter));
  return json(c, { error: 'too_many', retryAfter }, 429);
};

/** An n8n failure as the API answers it: 400 for a refused URL or key, 502 for an n8n that did not answer as expected. */
export function n8nFailure(c: Context<AppEnv>, err: unknown): Response {
  const reason = failureReason(err);
  if (reason === null) throw err;
  if (reason === 'n8n_key') return fail(c, 400, 'n8n_key');
  const urlReasons = ['bad-url', 'not-https', 'port', 'userinfo', 'ip-literal', 'private-host', 'private-address', 'dns'];
  if (urlReasons.includes(reason)) return json(c, { error: 'bad_n8n_url', reason }, 400);
  return json(c, { error: 'n8n_unreachable', reason }, 502);
}

/** Opens the stored key; null (and the caller answers 503) when it does not open. Never logs the key. */
function openStored(env: Env, sealed: string): string | null {
  try {
    return openKey(env.N8N_KEY_SECRET, sealed);
  } catch (err) {
    if (!(err instanceof KeyOpenError)) throw err;
    console.error('n8n: a stored key could not be opened (N8N_KEY_SECRET changed?)');
    return null;
  }
}

const queuedSync = (db: Env['DB'], userId: string, connectedAt: number) =>
  db.prepare("select payload->>'syncId' as id from jobs where dedupe_key = ? and status = 'queued'").bind(syncKey(userId, connectedAt)).first<{ id: string }>();

n8n.get('/', requireUser(), async (c) => {
  const user = c.get('user')!;
  const conn = await loadConnection(c.env.DB, user.id);
  const live = usable(conn);
  return json(c, {
    connected: live,
    url: live ? conn.baseUrl : null,
    connectedAt: live ? conn.connectedAt : null,
    lastSync: live ? conn.lastSync : null,
    syncing: live ? !!(await queuedSync(c.env.DB, user.id, conn.connectedAt)) : false,
    pendingDisconnect: !!conn && conn.disconnectRequestedAt !== null,
  });
});

n8n.put('/', requireUser(), async (c) => {
  const user = c.get('user')!;
  const text = await readLimited(c.req.raw, 16 * 1024);
  if (text === null) return fail(c, 413, 'too_large');
  let b: { url?: unknown; apiKey?: unknown };
  try {
    b = JSON.parse(text) as typeof b;
  } catch {
    return fail(c, 400, 'bad_request');
  }
  if (!b || typeof b.url !== 'string' || typeof b.apiKey !== 'string') return fail(c, 400, 'bad_request');
  const raw = b.url.trim();
  const apiKey = b.apiKey.trim();
  if (!raw || raw.length > 2000 || !apiKey || apiKey.length > 2000 || /[\s\u0000-\u001f]/.test(apiKey)) return fail(c, 400, 'bad_request');
  const slot = await reserveKeySlot(c.env, `n8n:${user.id}`, N8N_LIMIT, HOUR_MS);
  if (!slot.ok) return tooMany(c, slot.retryAfter);
  // The guard's own parse first: a refused URL never reaches the network.
  const u = parseN8nUrl(raw);
  if (!u.ok) return json(c, { error: 'bad_n8n_url', reason: u.reason }, 400);
  const baseUrl = u.origin + u.basePath;
  try {
    await testConnection(c.env, baseUrl, apiKey);
  } catch (err) {
    return n8nFailure(c, err);
  }
  const sealed = sealKey(c.env.N8N_KEY_SECRET, apiKey);
  const syncId = randomId();
  const now = Date.now();
  const queued = await c.env.DB.tx(async (db) => {
    await db.prepare(
      `insert into n8n_connections (user_id, base_url, key_sealed, connected_at) values (?, ?, ?, ?)
       on conflict (user_id) do update set base_url = excluded.base_url, key_sealed = excluded.key_sealed, connected_at = excluded.connected_at,
         disconnect_requested_at = null`,
    ).bind(user.id, baseUrl, sealed, now).run();
    // The old connection's sync (queued, or running and so still holding its key) is cancelled; this connection gets its own.
    await cancelJobs(db, syncPrefix(user.id));
    const job = await enqueue(db, 'n8n-sync', { userId: user.id, syncId, connectedAt: now }, { dedupeKey: syncKey(user.id, now) });
    return job ? syncId : ((await queuedSync(db, user.id, now))?.id ?? syncId);
  });
  return json(c, { connected: true, url: baseUrl, syncId: queued });
});

n8n.post('/sync', requireUser(), async (c) => {
  const user = c.get('user')!;
  const conn = await loadConnection(c.env.DB, user.id);
  if (!usable(conn)) return fail(c, 409, 'not_connected');
  if (openStored(c.env, conn.keySealed) === null) return fail(c, 503, 'unavailable');
  // One queued sync per account (P1): a second request while it waits or runs gets its id and queues nothing.
  const waiting = await queuedSync(c.env.DB, user.id, conn.connectedAt);
  if (waiting) return json(c, { syncId: waiting.id }, 202);
  const slot = await reserveKeySlot(c.env, `n8n:${user.id}`, N8N_LIMIT, HOUR_MS);
  if (!slot.ok) return tooMany(c, slot.retryAfter);
  const syncId = randomId();
  const id = await c.env.DB.tx(async (db) => {
    const job = await enqueue(db, 'n8n-sync', { userId: user.id, syncId, connectedAt: conn.connectedAt }, { dedupeKey: syncKey(user.id, conn.connectedAt) });
    return job ? syncId : ((await queuedSync(db, user.id, conn.connectedAt))?.id ?? syncId);
  });
  return json(c, { syncId: id }, 202);
});

n8n.delete('/', requireUser(), async (c) => {
  const user = c.get('user')!;
  // The connection row is locked first; onTransition locks it too before it looks for a pending disconnect, so an order
  // ending at the same moment either sees the request or is seen by it (the key is never left behind).
  const deleted = await c.env.DB.tx(async (db) => {
    const conn = await loadConnection(db, user.id, true);
    await cancelJobs(db, syncPrefix(user.id));
    if (!conn) return true;
    const active = await db.prepare(`select 1 as x from orders where user_id = ? and uses_n8n and status in (${ACTIVE_SQL}) limit 1`).bind(user.id).first();
    if (!active) {
      await db.prepare('delete from n8n_connections where user_id = ?').bind(user.id).run();
      return true;
    }
    // Privacy page: the key goes on disconnect or when the order ends, whichever comes later.
    await db.prepare('update n8n_connections set disconnect_requested_at = coalesce(disconnect_requested_at, ?) where user_id = ?').bind(Date.now(), user.id).run();
    return false;
  });
  publish(user.id, { type: 'n8n', phase: 'disconnected' });
  return json(c, { deleted });
});

/** A synced workflow of the caller: its n8n id and the instance it came from, or null. */
const n8nRowOf = (env: Env, userId: string, workflowId: string) =>
  env.DB.prepare('select n8n_id as "n8nId", n8n_origin as "origin" from workflows where id = ? and user_id = ? and n8n_id is not null')
    .bind(workflowId, userId).first<{ n8nId: string; origin: string | null }>();

n8n.get('/executions', requireUser(), async (c) => {
  const user = c.get('user')!;
  const workflowId = c.req.query('workflowId') ?? '';
  if (!workflowId || workflowId.length > 64) return fail(c, 400, 'bad_request');
  const row = await n8nRowOf(c.env, user.id, workflowId);
  if (!row) return fail(c, 404, 'not_found');
  const conn = await loadConnection(c.env.DB, user.id);
  if (!usable(conn)) return fail(c, 409, 'not_connected');
  // A workflow from another instance is not linked to this connection (QA41).
  if (row.origin !== conn.baseUrl) return fail(c, 404, 'not_found');
  const n8nId = row.n8nId;
  const apiKey = openStored(c.env, conn.keySealed);
  if (apiKey === null) return fail(c, 503, 'unavailable');
  const slot = await reserveKeySlot(c.env, `n8n-read:${user.id}`, EXECUTIONS_LIMIT, HOUR_MS);
  if (!slot.ok) return tooMany(c, slot.retryAfter);
  try {
    return json(c, { executions: await recentExecutions(c.env, conn.baseUrl, apiKey, n8nId) });
  } catch (err) {
    return n8nFailure(c, err);
  }
});

/**
 * The longest one check or send may spend reading executions (QA41): 45 s, under nginx's proxy_read_timeout (60 s), so the
 * client gets the 504 with the timeout words rather than nginx's own 504. `env.N8N_PICK_DEADLINE_MS` replaces it (tests).
 */
export const PICK_DEADLINE_MS = 45_000;

const EXECUTION_ID = /^[A-Za-z0-9_-]{1,64}$/;

type Pick = { orderId: string; ids: string[]; consent: boolean; baseUrl: string; apiKey: string; allowed: Set<string>; maxBytes: number; delivery: Settings['delivery'] };

/**
 * The validation the check and the send share: owner, the upload status rule, as many distinct execution ids as the order's
 * past inputs as sold (10–20 by default; orderInputs()), a usable connection whose key opens, and an order with
 * n8n workflows (their n8n ids are what each execution is checked against). The settings are read once per request; the
 * file cap and the delivery days (for lines from before the freeze) travel with the pick.
 */
async function readPick(c: Context<AppEnv>): Promise<Pick | Response> {
  const user = c.get('user')!;
  const orderId = c.req.param('id')!;
  const order = await loadOwnOrder(c.env, user.id, orderId);
  if (!order) return fail(c, 404, 'not_found');
  if (!INPUT_STATUSES.includes(order.status)) return fail(c, 409, 'not_accepting_inputs');
  const text = await readLimited(c.req.raw, 16 * 1024);
  if (text === null) return fail(c, 413, 'too_large');
  let b: { executionIds?: unknown; confirmNoPersonalData?: unknown };
  try {
    b = JSON.parse(text) as typeof b;
  } catch {
    return fail(c, 400, 'bad_request');
  }
  const ids = b?.executionIds;
  const settings = await currentSettings(c.env);
  // The order's own past-inputs range, as sold (T2-r2; the live settings' for an order from before).
  const need = orderInputs(order, settings);
  if (!Array.isArray(ids) || ids.length < need.min || ids.length > need.max || !ids.every((x) => typeof x === 'string' && EXECUTION_ID.test(x))) return fail(c, 400, 'bad_request');
  if (new Set(ids).size !== ids.length) return fail(c, 400, 'bad_request');
  const conn = await loadConnection(c.env.DB, user.id);
  if (!usable(conn)) return fail(c, 409, 'not_connected');
  const apiKey = openStored(c.env, conn.keySealed);
  if (apiKey === null) return fail(c, 503, 'unavailable');
  // The n8n workflows on this order's lines from this connection's instance (QA41), checked here on the server: an
  // execution of any other workflow, or of another instance's, is refused.
  const allowed = new Set((await c.env.DB.prepare(
    `select w.n8n_id as "n8nId" from order_lines l join workflows w on w.id = l.workflow_id
     where l.order_id = ? and w.user_id = ? and w.n8n_id is not null and w.n8n_origin = ?`,
  ).bind(orderId, user.id, conn.baseUrl).all<{ n8nId: string }>()).results.map((r) => r.n8nId));
  if (!allowed.size) return fail(c, 409, 'not_n8n');
  return {
    orderId, ids: ids as string[], consent: b.confirmNoPersonalData === true, baseUrl: conn.baseUrl, apiKey, allowed,
    maxBytes: maxUploadBytes(settings), delivery: settings.delivery,
  };
}

type Read = { execution: string; text: string; size: number; items: number; hints: ('email' | 'phone')[] };
const enc = new TextEncoder();

/**
 * Reads every picked execution through the guard and builds the input file each would be: refused as a whole (`not_on_order`)
 * when one belongs to a workflow not on the order. Nothing is written here.
 */
async function readExecutions(c: Context<AppEnv>, p: Pick, ids: string[] = p.ids): Promise<Read[] | Response> {
  // The whole read is bounded (QA41): past the deadline (PICK_DEADLINE_MS) the request answers 504 with the timeout words
  // and no further request goes to n8n; nothing has been stored by then.
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'expired'>((resolve) => {
    timer = setTimeout(() => {
      expired = true;
      resolve('expired');
    }, c.env.N8N_PICK_DEADLINE_MS ?? PICK_DEADLINE_MS); // one-shot per request
  });
  try {
    const r = await Promise.race([readAll(c, p, ids, () => expired), deadline]);
    return r === 'expired' ? json(c, { error: 'n8n_unreachable', reason: 'timeout' }, 504) : r;
  } finally {
    clearTimeout(timer);
  }
}

async function readAll(c: Context<AppEnv>, p: Pick, ids: string[], expired: () => boolean): Promise<Read[] | Response> {
  const out: Read[] = [];
  for (const execution of ids) {
    if (expired()) return out;
    let input: Awaited<ReturnType<typeof executionInput>>;
    try {
      input = await executionInput(c.env, p.baseUrl, p.apiKey, execution);
    } catch (err) {
      if (failureReason(err) === 'too-large') return fail(c, 413, 'too_large');
      return n8nFailure(c, err);
    }
    if (!input.workflowId || !p.allowed.has(input.workflowId)) return fail(c, 400, 'not_on_order');
    const text = JSON.stringify({ execution, startedAt: input.startedAt, items: input.items }, null, 2);
    // The same hint as an upload (a warning, never a block); none for a file too large to send.
    const size = enc.encode(text).byteLength;
    out.push({ execution, text, size, items: countItems('json', text) ?? 0, hints: size > p.maxBytes ? [] : personalDataHints(text) });
  }
  return out;
}

/**
 * POST /api/orders/:id/inputs/from-n8n/check { executionIds } (QA40): what the send would store, before anything is stored.
 * Per execution its size, item count and personal-data hints (and whether it is over the upload cap). Stores nothing,
 * records nothing, takes no upload slot; counts against the execution lists' limit.
 */
n8nInputs.post('/:id/inputs/from-n8n/check', needSecret, requireUser(), async (c) => {
  const user = c.get('user')!;
  const p = await readPick(c);
  if (p instanceof Response) return p;
  const slot = await reserveKeySlot(c.env, `n8n-read:${user.id}`, EXECUTIONS_LIMIT, HOUR_MS);
  if (!slot.ok) return tooMany(c, slot.retryAfter);
  const read = await readExecutions(c, p);
  if (read instanceof Response) return read;
  return json(c, { executions: read.map((r) => ({ id: r.execution, size: r.size, items: r.items, hints: r.hints, tooLarge: r.size > p.maxBytes })) });
});

// Its own middleware only: this app is mounted under /api/orders, where a `*` middleware would reach every order route.
n8nInputs.post('/:id/inputs/from-n8n', needSecret, requireUser(), async (c) => {
  const user = c.get('user')!;
  const p = await readPick(c);
  if (p instanceof Response) return p;
  if (!p.consent) return fail(c, 400, 'confirm_required');
  const orderId = p.orderId;
  const slot = await reserveKeySlot(c.env, `uploads:${user.id}`, UPLOAD_LIMIT, HOUR_MS);
  if (!slot.ok) return tooMany(c, slot.retryAfter);
  // Executions already stored on this order are skipped (QA41), so a retry never stores or counts one twice.
  const marks = p.ids.map(() => '?').join(', ');
  const stored = new Set((await c.env.DB.prepare(
    `select n8n_execution_id as id from order_files where order_id = ? and n8n_execution_id in (${marks})`,
  ).bind(orderId, ...p.ids).all<{ id: string }>()).results.map((r) => r.id));
  const todo = p.ids.filter((id) => !stored.has(id));
  if (!todo.length) return json(c, { files: [], items: 0, skipped: p.ids });
  // Read again (the check stored nothing), every one checked before anything is written.
  const read = await readExecutions(c, p, todo);
  if (read instanceof Response) return read;
  if (read.some((r) => r.size > p.maxBytes)) return fail(c, 413, 'too_large');
  type Made = { id: string; execution: string; name: string; text: string; items: number };
  const made: Made[] = read.map((r) => ({ id: randomId(), execution: r.execution, name: `execution-${r.execution}.json`, text: r.text, items: r.items }));

  const keyOf = (m: Made) => `u/${user.id}/orders/${orderId}/inputs/${m.id}.json`;
  const written: string[] = [];
  let r: { status: OrderStatus; first: boolean; items: number; inserted: Set<string> } | 'gone' | 'closed';
  try {
    for (const m of made) {
      await c.env.FILES.put(keyOf(m), m.text, { httpMetadata: { contentType: 'application/json' } });
      written.push(keyOf(m));
    }
    r = await c.env.DB.tx(async (db) => {
      const o = await db.prepare('select status, inputs_received_at as "receivedAt", quote_id as "quoteId" from orders where id = ? and user_id = ? for update')
        .bind(orderId, user.id).first<{ status: OrderStatus; receivedAt: number | null; quoteId: string | null }>();
      if (!o) return 'gone' as const;
      if (!INPUT_STATUSES.includes(o.status)) return 'closed' as const;
      const now = Date.now();
      // A send running beside this one may have stored an execution meanwhile (the order lock serialises the two; the
      // unique index is the backstop): such a row is not inserted and its file goes after commit.
      const inserted = new Set<string>();
      for (const m of made) {
        const row = await db.prepare(
          `insert into order_files (id, order_id, kind, name, file_key, size, items, created_at, n8n_execution_id) values (?, ?, 'input', ?, ?, ?, ?, ?, ?)
           on conflict do nothing returning id`,
        ).bind(m.id, orderId, m.name, keyOf(m), enc.encode(m.text).byteLength, m.items, now, m.execution).first<{ id: string }>();
        if (row) inserted.add(m.id);
      }
      if (!inserted.size) return { status: o.status, first: false, items: 0, inserted };
      await db.prepare('update orders set uses_n8n = true where id = ?').bind(orderId).run();
      const first = await firstInputs(db, orderId, o, now, p.delivery);
      const counted = await countInputs(c.env, db, user.id, orderId, [...inserted], 'n8n');
      return { status: o.status, first, items: counted.items, inserted };
    });
  } catch (err) {
    await c.env.FILES.delete(written).catch(() => undefined);
    throw err;
  }
  if (r === 'gone' || r === 'closed') {
    await c.env.FILES.delete(written).catch(() => undefined);
    return r === 'gone' ? fail(c, 404, 'not_found') : fail(c, 409, 'not_accepting_inputs');
  }
  const kept = made.filter((m) => r.inserted.has(m.id));
  const dropped = made.filter((m) => !r.inserted.has(m.id)).map(keyOf);
  if (dropped.length) await c.env.FILES.delete(dropped).catch(() => undefined);
  if (kept.length) publish(user.id, { type: 'order', orderId, status: r.status, change: 'files' });
  if (r.first) publishAdmin({ type: 'admin', change: 'inputs_received', orderId });
  const keptIds = new Set(kept.map((m) => m.execution));
  return json(c, {
    files: kept.map((m) => ({ id: m.id, execution: m.execution, name: m.name, items: m.items })), items: r.items,
    skipped: p.ids.filter((id) => !keptIds.has(id)),
  });
});
