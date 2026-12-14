// The n8n API connection (plan 3, Task 15): the sealed API key, the `n8n-sync` job and the reads of executions. Every
// request to the client's n8n goes through guardedGet (worker/lib/n8nGuard.ts, Task 14): own DNS checks, a pinned
// address, no redirects, 8 MiB and 10 s per response.
//
// The key: AES-256-GCM under HKDF-SHA256(N8N_KEY_SECRET, salt empty, info `datonum-n8n-key-v1`, 32 bytes), a fresh 12-byte
// IV for every write, stored as `v1.{iv}.{ciphertext}.{tag}` (base64url). It is opened only to make a request, never
// returned by an endpoint, never logged. A wrong secret fails closed: the key stays stored and nothing is sent.
//
// The sync (P18), one per connection at a time (dedupe key `n8n-sync:{userId}:{connectedAt}`, P1 within a connection, QA41;
// a reconnect cancels the old connection's queued sync): re-reads the connection (gone, disconnecting or replaced since:
// nothing happens; a run under way re-reads it before every request and stops, runSync), lists the workflows (pages of 100, at most 500), fetches
// each, sanitizes and scans it. Workflows with no AI nodes are counted (`noAi`) and not stored. AI workflows are upserted by
// (user_id, n8n_origin, n8n_id), the instance included (QA41),
// each in its own short transaction (the network calls are outside any transaction): a new one gets a row (source
// 'n8n'), the sanitized copy on the file volume and a scan_facts row (source 'n8n'); a stored one whose content changed
// is only marked `n8n_changed_at` ("Changed in n8n after the scan. Scan again"): its stored copy and scan stay as they
// are, so they always match, until "Scan again" fetches, stores and scans it together (rescanFromN8n, QA40). The account
// stops at MAX_WORKFLOWS (`too_many_workflows`). Then runs per month = executions in the last 30 days, at most
// MAX_RUNS_COUNTED per workflow (more: the cap is stored and `runsCapped` counts it), into workflows.n8n_runs_per_month (never runs_per_month, the client's own figure). The result goes to
// n8n_connections.last_sync; a failure halfway records `failed` with a reason and keeps what was written. Stream events
// (after each commit): `started`, `progress { done, total }` at most once per 10 workflows, then `done` or `failed`,
// then `workflows saved` when rows changed. Counts and reasons only: never a workflow name.
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import type { Db, Env } from '../env';
import { sanitizeWorkflow, workflowKey } from '../../src/lib/scanner/parse';
import { scanWorkflow, type N8nWorkflow, type ScanResult } from '../../src/lib/scanner/scan';
import { publish, publishAdmin } from './bus';
import { factStatement, isObjected, savedFacts } from './facts';
import { currentSettings } from './settings';
import type { Settings } from '../../src/lib/settings';
import { randomId } from './ids';
import { registerJob } from './jobs';
import { N8nGuardError, guardedGet } from './n8nGuard';
import { pepperHash } from './pepper';
import { MAX_WORKFLOWS } from './workflowLimits';

/* ---------- the sealed key ---------- */

const KEY_INFO = 'datonum-n8n-key-v1';
const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url');

/** A stored key that does not open (wrong N8N_KEY_SECRET, a changed value, an unknown version). Carries no detail. */
export class KeyOpenError extends Error {
  override name = 'KeyOpenError';
}

function aesKey(secret: string): Buffer {
  return Buffer.from(hkdfSync('sha256', Buffer.from(secret, 'utf8'), Buffer.alloc(0), Buffer.from(KEY_INFO, 'utf8'), 32));
}

/** Seals `plaintext` under `secret`: `v1.{iv}.{ciphertext}.{tag}`, a fresh random 12-byte IV every call. */
export function sealKey(secret: string, plaintext: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', aesKey(secret), iv);
  const ct = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
  return `v1.${b64u(iv)}.${b64u(ct)}.${b64u(c.getAuthTag())}`;
}

/** Opens a value from sealKey. Throws KeyOpenError for anything that does not authenticate. */
export function openKey(secret: string, sealed: string): string {
  const parts = sealed.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') throw new KeyOpenError('unknown format');
  try {
    const [iv, ct, tag] = parts.slice(1).map((p) => Buffer.from(p, 'base64url'));
    if (iv!.length !== 12 || tag!.length !== 16) throw new Error('bad lengths');
    const d = createDecipheriv('aes-256-gcm', aesKey(secret), iv!);
    d.setAuthTag(tag!);
    return Buffer.concat([d.update(ct!), d.final()]).toString('utf8');
  } catch {
    throw new KeyOpenError('the key does not open');
  }
}

/* ---------- the connection row ---------- */

export type LastSync = {
  at: number; syncId: string; total: number; added: number; changed: number; noAi: number; failed: boolean; reason?: string;
  runsCapped?: number; listCapped?: boolean;
};

export type Connection = {
  baseUrl: string; keySealed: string | null; connectedAt: number; lastSync: LastSync | null; lastSyncAt: number | null; disconnectRequestedAt: number | null;
};

export function loadConnection(db: Db, userId: string, forUpdate = false): Promise<Connection | null> {
  return db.prepare(
    `select base_url as "baseUrl", key_sealed as "keySealed", connected_at as "connectedAt", last_sync as "lastSync", last_sync_at as "lastSyncAt",
       disconnect_requested_at as "disconnectRequestedAt" from n8n_connections where user_id = ?${forUpdate ? ' for update' : ''}`,
  ).bind(userId).first<Connection>();
}

/** The connection the client can use now: stored, with a key, and no disconnect asked for. */
export const usable = (c: Connection | null): c is Connection & { keySealed: string } => !!c && !!c.keySealed && c.disconnectRequestedAt === null;

/* ---------- requests to n8n ---------- */

/** An n8n answer that is not the shape the public API documents. */
export class N8nShapeError extends Error {
  override name = 'N8nShapeError';
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** One page of a list endpoint: `{ data: [...], nextCursor }`. */
function readPage(v: unknown): { data: unknown[]; nextCursor: string | null } {
  if (!isObj(v) || !Array.isArray(v.data)) throw new N8nShapeError('not a page');
  const next = v.nextCursor;
  return { data: v.data, nextCursor: typeof next === 'string' && next ? next : null };
}

const idOf = (v: unknown): string | null => (typeof v === 'string' && v ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : null);

/** The reason a failed request is recorded and answered with: `n8n_key` for 401/403, else the guard's reason. */
export function failureReason(err: unknown): string | null {
  if (err instanceof N8nGuardError) return err.reason === 'bad-response' && (err.status === 401 || err.status === 403) ? 'n8n_key' : err.reason;
  if (err instanceof N8nShapeError) return 'bad-response';
  return null;
}

/** The connection test: one page of one workflow. */
export async function testConnection(env: Env, baseUrl: string, apiKey: string): Promise<void> {
  readPage(await guardedGet(env, baseUrl, '/api/v1/workflows?limit=1', apiKey));
}

/** Executions shown in the inputs dialog (the last 50 of one workflow). */
export const RECENT_EXECUTIONS = 50;

/** The last RECENT_EXECUTIONS executions of n8n workflow `n8nId`: id and start time only. */
export async function recentExecutions(env: Env, baseUrl: string, apiKey: string, n8nId: string): Promise<{ id: string; startedAt: number | null }[]> {
  const page = readPage(await guardedGet(env, baseUrl, `/api/v1/executions?workflowId=${encodeURIComponent(n8nId)}&limit=${RECENT_EXECUTIONS}`, apiKey));
  const out: { id: string; startedAt: number | null }[] = [];
  for (const e of page.data) {
    if (!isObj(e)) continue;
    const id = idOf(e.id);
    if (!id) continue;
    const t = typeof e.startedAt === 'string' ? Date.parse(e.startedAt) : NaN;
    out.push({ id, startedAt: Number.isFinite(t) ? t : null });
    if (out.length >= RECENT_EXECUTIONS) break;
  }
  return out;
}

/**
 * One execution's input data: the items the workflow's start nodes (the trigger: a node whose first run has no source)
 * put out, `json` only (no binary data, no item links). What later nodes did, the AI steps' answers included, is left out.
 */
export async function executionInput(env: Env, baseUrl: string, apiKey: string, executionId: string):
  Promise<{ workflowId: string | null; startedAt: string | null; items: unknown[] }> {
  const e = await guardedGet(env, baseUrl, `/api/v1/executions/${encodeURIComponent(executionId)}?includeData=true`, apiKey);
  if (!isObj(e)) throw new N8nShapeError('not an execution');
  const items: unknown[] = [];
  const runData = isObj(e.data) && isObj(e.data.resultData) && isObj(e.data.resultData.runData) ? e.data.resultData.runData : {};
  for (const runs of Object.values(runData)) {
    if (!Array.isArray(runs) || !isObj(runs[0])) continue;
    const first = runs[0];
    const src = first.source;
    if (!(src === null || src === undefined || (Array.isArray(src) && src.every((s) => s === null)))) continue;
    const main = isObj(first.data) && Array.isArray(first.data.main) ? first.data.main : [];
    for (const output of main) {
      if (!Array.isArray(output)) continue;
      for (const item of output) if (isObj(item) && 'json' in item) items.push(item.json);
    }
  }
  return { workflowId: idOf(e.workflowId), startedAt: typeof e.startedAt === 'string' ? e.startedAt.slice(0, 40) : null, items };
}

/* ---------- the sync ---------- */

/** Workflows per list page (n8n's public API). */
export const LIST_PAGE = 100;
/** Most workflows one sync reads. */
export const MAX_LISTED = 500;
/** Executions per page when counting runs (the public API's largest page). */
export const EXECUTIONS_PAGE = 250;
/** Runs counted per workflow at most: past it the cap is stored and flagged (`runsCapped`). Covers a one-minute schedule (43,200). */
export const MAX_RUNS_COUNTED = 50_000;
/** Runs per month: executions started in this window. */
export const RUNS_WINDOW_MS = 30 * 86_400_000;
/** A sync stops (`timeout`) once it has run this long, well inside the job runner's 120 s limit, so no second copy starts beside it. */
export const SYNC_BUDGET_MS = 100_000;
/** At most one `progress` event per this many workflows. */
export const PROGRESS_EVERY = 10;

class SyncStop extends Error {
  override name = 'SyncStop';
  constructor(readonly reason: string) {
    super(reason);
  }
}

type Stored = 'added' | 'changed' | 'same' | 'noAi' | 'full';

const sha256Hex = (s: string) => createHash('sha256').update(s).digest('hex');

/** The sanitized copy of a workflow n8n sent, or null when it is not a workflow (no nodes array of named, typed nodes). */
function sanitizedOf(raw: unknown, n8nId: string): N8nWorkflow | null {
  if (!isObj(raw) || !Array.isArray(raw.nodes) || !raw.nodes.every((n) => isObj(n) && typeof n.name === 'string' && typeof n.type === 'string')) return null;
  return sanitizeWorkflow({ ...(raw as N8nWorkflow), id: n8nId });
}

/**
 * The content key of a synced workflow: prefixed, so it never takes the key of an uploaded export of it (both rows stay;
 * the list marks the upload as the same workflow), and bound to the instance (QA41), so the same id and content on another
 * n8n is another row. `keyHash` (after the last colon) stays the content hash.
 */
const n8nKey = (origin: string, wf: N8nWorkflow) => `n8n:${sha256Hex(`origin:${origin}`).slice(0, 12)}:${workflowKey(wf)}`;
const nameOf = (wf: N8nWorkflow, n8nId: string) => (typeof wf.name === 'string' && wf.name.trim().slice(0, 200)) || n8nId;

/** Class-A facts of a stored n8n workflow (none for an account that objected), stamped with the scan's settings; never fails the caller. */
async function n8nFacts(
  env: Env, raw: Record<string, unknown>, wf: N8nWorkflow, result: ScanResult, userId: string, workflowId: string, at: number, scanned: Settings,
): Promise<void> {
  if (await isObjected(env, userId)) return;
  // Extracted from the sanitized copy and its scan; the two facts that need the raw workflow (errorWorkflowSet, the instance
  // hash) come from what n8n sent, as the browser sends them for an upload.
  const settings = isObj(raw.settings) ? raw.settings : {};
  const instanceId = isObj(raw.meta) && typeof raw.meta.instanceId === 'string' && raw.meta.instanceId ? raw.meta.instanceId : null;
  try {
    const f = savedFacts(wf, result, {
      source: 'n8n', currency: 'USD', page: 'portal', country: null, runsPerMonth: null,
      errorWorkflowSet: typeof settings.errorWorkflow === 'string' && settings.errorWorkflow.length > 0, sitePrices: scanned.prices,
    });
    await factStatement(env, at, {
      facts: f, source: 'n8n', country: null, userId, workflowId,
      instanceHash: instanceId ? pepperHash(env.CODE_PEPPER, sha256Hex(`instance:${instanceId}`)) : null, settingsV: scanned.version,
    }).run();
  } catch (err) {
    console.error('scan facts not recorded', err instanceof Error ? err.name : 'error');
  }
}

/**
 * One listed workflow. Stored already: its file and scan are never touched here, so they always match. When n8n's content
 * differs from the stored copy it is only marked (`n8n_changed_at`; "Scan again" fetches, stores and scans it together,
 * rescanFromN8n); when it matches again, the mark goes. New: sanitized and scanned; no AI nodes → counted, not stored; else
 * the file, then the row in one short transaction (cap checked there), then its scan facts.
 */
async function storeWorkflow(env: Env, userId: string, origin: string, n8nId: string, raw: unknown): Promise<Stored> {
  const wf = sanitizedOf(raw, n8nId);
  // Bound to the instance (QA41): the same id on another n8n is another workflow.
  const before = await env.DB.prepare('select id, key, n8n_changed_at as "changedAt" from workflows where user_id = ? and n8n_id = ? and n8n_origin = ?')
    .bind(userId, n8nId, origin).first<{ id: string; key: string; changedAt: number | null }>();
  if (before) {
    if (wf && n8nKey(origin, wf) === before.key) {
      if (before.changedAt !== null) await env.DB.prepare('update workflows set n8n_changed_at = null where id = ?').bind(before.id).run();
      return 'same';
    }
    const marked = await env.DB.prepare('update workflows set n8n_changed_at = ? where id = ? and n8n_changed_at is null').bind(Date.now(), before.id).run();
    return marked.meta.changes ? 'changed' : 'same';
  }
  if (!wf) return 'noAi';
  const live = await currentSettings(env);
  const result = scanWorkflow(wf, live.sizeLimits);
  if (result.size === null) return 'noAi';
  const key = n8nKey(origin, wf);
  const name = nameOf(wf, n8nId);
  const fileKey = `u/${userId}/workflows/${randomId()}.json`;
  await env.FILES.put(fileKey, JSON.stringify(wf), { httpMetadata: { contentType: 'application/json' } });
  const now = Date.now();
  let r: { kind: 'added'; id: string } | { kind: 'same' | 'full' };
  try {
    r = await env.DB.tx(async (db) => {
      const n = Number((await db.prepare('select count(*) as n from workflows where user_id = ?').bind(userId).first<{ n: number }>())?.n ?? 0);
      if (n >= MAX_WORKFLOWS) return { kind: 'full' as const };
      const id = randomId();
      // A sync running beside this one may have inserted it meanwhile (the unique index on (user_id, n8n_origin, n8n_id)): no
      // second row.
      const ins = await db.prepare(
        `insert into workflows (id, user_id, key, name, source, file_name, nodes, ai_nodes, size, hotspots, result_json, r2_key, scanned_at, created_at, n8n_id, n8n_origin, settings_v)
         values (?, ?, ?, ?, 'n8n', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) on conflict do nothing returning id`,
      ).bind(id, userId, key, name, name, wf.nodes.length, result.sizePoints, result.size, result.hotspots.length, JSON.stringify(result), fileKey, now, now, n8nId, origin, live.version)
        .first<{ id: string }>();
      return ins ? { kind: 'added' as const, id } : { kind: 'same' as const };
    });
  } catch (err) {
    await env.FILES.delete(fileKey).catch(() => undefined);
    throw err;
  }
  if (r.kind !== 'added') {
    await env.FILES.delete(fileKey).catch(() => undefined);
    return r.kind;
  }
  await n8nFacts(env, raw as Record<string, unknown>, wf, result, userId, r.id, now, live);
  return 'added';
}

/** "Scan again" on a synced workflow that n8n changed: why it could not be done. */
export class RescanError extends Error {
  override name = 'RescanError';
  constructor(readonly code: 'not_connected' | 'unavailable' | 'conflict' | 'other_instance') {
    super(code);
  }
}

/**
 * "Scan again" for a synced workflow n8n changed after its scan (Task 15, QA40): fetches it from n8n (guardedGet), then
 * stores the new sanitized copy, scans it and clears `n8n_changed_at` in one row update, so the stored file and the scan
 * always match. The old file goes after the row points at the new one. Records its scan facts. Throws RescanError, or the
 * guard's error for the caller to answer.
 */
export async function rescanFromN8n(env: Env, userId: string, row: { id: string; n8nId: string; n8nOrigin: string; r2Key: string | null }): Promise<ScanResult> {
  const c = await loadConnection(env.DB, userId);
  if (!usable(c)) throw new RescanError('not_connected');
  // A row synced from another instance is not linked to this connection (QA41): the caller scans its stored copy instead.
  if (c.baseUrl !== row.n8nOrigin) throw new RescanError('other_instance');
  let apiKey: string;
  try {
    if (!env.N8N_KEY_SECRET) throw new KeyOpenError('no secret');
    apiKey = openKey(env.N8N_KEY_SECRET, c.keySealed);
  } catch {
    console.error('n8n: a stored key could not be opened (N8N_KEY_SECRET missing or changed?)');
    throw new RescanError('unavailable');
  }
  const raw = await guardedGet(env, c.baseUrl, `/api/v1/workflows/${encodeURIComponent(row.n8nId)}`, apiKey);
  const wf = sanitizedOf(raw, row.n8nId);
  if (!wf) throw new N8nShapeError('not a workflow');
  const live = await currentSettings(env);
  const result = scanWorkflow(wf, live.sizeLimits);
  const name = nameOf(wf, row.n8nId);
  const fileKey = `u/${userId}/workflows/${randomId()}.json`;
  await env.FILES.put(fileKey, JSON.stringify(wf), { httpMetadata: { contentType: 'application/json' } });
  const now = Date.now();
  let changes = 0;
  try {
    changes = (await env.DB.prepare(
      `update workflows set key = ?, name = ?, file_name = ?, nodes = ?, ai_nodes = ?, size = ?, hotspots = ?, result_json = ?, r2_key = ?,
         scanned_at = ?, n8n_changed_at = null, settings_v = ? where id = ? and user_id = ? and r2_key is not distinct from ?`,
    ).bind(n8nKey(row.n8nOrigin, wf), name, name, wf.nodes.length, result.sizePoints, result.size, result.hotspots.length, JSON.stringify(result), fileKey, now, live.version, row.id, userId, row.r2Key)
      .run()).meta.changes;
  } catch (err) {
    await env.FILES.delete(fileKey).catch(() => undefined);
    throw err;
  }
  if (changes !== 1) {
    await env.FILES.delete(fileKey).catch(() => undefined);
    throw new RescanError('conflict');
  }
  if (row.r2Key && row.r2Key !== fileKey) await env.FILES.delete(row.r2Key).catch(() => undefined);
  await n8nFacts(env, raw as Record<string, unknown>, wf, result, userId, row.id, now, live);
  return result;
}

/** Executions of `n8nId` started since `since`, paging newest first; at MAX_RUNS_COUNTED it stops with `capped`. */
async function countRuns(get: (path: string) => Promise<unknown>, n8nId: string, since: number): Promise<{ runs: number; capped: boolean }> {
  let cursor: string | null = null;
  let runs = 0;
  for (;;) {
    const path = `/api/v1/executions?workflowId=${encodeURIComponent(n8nId)}&limit=${EXECUTIONS_PAGE}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const page = readPage(await get(path));
    let older = false;
    for (const e of page.data) {
      const t = isObj(e) && typeof e.startedAt === 'string' ? Date.parse(e.startedAt) : NaN;
      if (!Number.isFinite(t)) continue;
      if (t < since) {
        older = true;
        continue;
      }
      runs += 1;
      if (runs >= MAX_RUNS_COUNTED) return { runs: MAX_RUNS_COUNTED, capped: true };
    }
    if (older || !page.nextCursor) return { runs, capped: false };
    cursor = page.nextCursor;
  }
}

/** The same connection as `c`: same URL, same sealed key, same connect time (a reconnect makes a new one). */
const sameConnection = (a: Connection, b: Connection) => a.baseUrl === b.baseUrl && a.keySealed === b.keySealed && a.connectedAt === b.connectedAt;

/**
 * The `n8n-sync` job: see the file comment. Never throws for an n8n failure (it is recorded); a database error is retried.
 * `connectedAt` is the connection the job was queued for: a job queued before a reconnect does nothing (the reconnect
 * queued its own). Before every request to n8n the connection is read again (QA41): gone or disconnecting → the sync stops
 * at once with `failed: disconnected`; replaced by a reconnect → it stops without a word (the new connection's sync runs).
 */
export async function runSync(env: Env, userId: string, syncId: string, connectedAt: number | null = null): Promise<void> {
  const c = await loadConnection(env.DB, userId);
  if (!usable(c)) return;
  if (connectedAt !== null && c.connectedAt !== connectedAt) return;
  const started = Date.now();
  const stats = { total: 0, added: 0, changed: 0, noAi: 0 };
  let runsCapped = 0;
  let listCapped = false;
  let wrote = false;

  const finish = async (failed: boolean, reason?: string) => {
    const at = Date.now();
    const last: LastSync = {
      at, syncId, ...stats, failed, ...(reason ? { reason } : {}), ...(runsCapped ? { runsCapped } : {}), ...(listCapped ? { listCapped } : {}),
    };
    // Only onto the connection this sync ran for, never onto one made since.
    await env.DB.prepare('update n8n_connections set last_sync = ?::jsonb, last_sync_at = ? where user_id = ? and connected_at = ? and base_url = ?')
      .bind(JSON.stringify(last), at, userId, c.connectedAt, c.baseUrl).run();
    publish(userId, failed ? { type: 'n8n', phase: 'failed', reason: reason ?? 'error' } : { type: 'n8n', phase: 'done', ...stats });
    if (wrote) {
      const n = await env.DB.prepare('select count(*)::int as n from workflows where user_id = ?').bind(userId).first<{ n: number }>();
      publish(userId, { type: 'workflows', change: 'saved', count: n?.n ?? 0 });
      publishAdmin({ type: 'admin', change: 'scan', userId });
    }
  };

  let apiKey: string;
  try {
    if (!env.N8N_KEY_SECRET) throw new KeyOpenError('no secret');
    apiKey = openKey(env.N8N_KEY_SECRET, c.keySealed);
  } catch {
    // Fail closed: the key stays stored, nothing is sent. Logged without any detail of the key.
    console.error('n8n sync: the stored key could not be opened (N8N_KEY_SECRET missing or changed)');
    return finish(true, 'unavailable');
  }
  const base = c.baseUrl;
  /**
   * Every request to n8n goes through here: the time budget, then the connection read again (QA41), then guardedGet. A
   * disconnect (row gone, or a disconnect asked for) or a reconnect stops the sync before the next request.
   */
  const get = async (path: string): Promise<unknown> => {
    if (Date.now() - started > SYNC_BUDGET_MS) throw new SyncStop('timeout');
    const now = await loadConnection(env.DB, userId);
    if (!usable(now)) throw new SyncStop('disconnected');
    if (!sameConnection(now, c)) throw new SyncStop('reconnected');
    return guardedGet(env, base, path, apiKey);
  };
  publish(userId, { type: 'n8n', phase: 'started' });

  try {
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const page = readPage(await get(`/api/v1/workflows?limit=${LIST_PAGE}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`));
      for (const w of page.data) {
        const id = isObj(w) ? idOf(w.id) : null;
        if (id && !ids.includes(id)) ids.push(id);
      }
      cursor = page.nextCursor;
      if (ids.length >= MAX_LISTED) {
        listCapped = ids.length > MAX_LISTED || cursor !== null;
        ids.length = MAX_LISTED;
        break;
      }
    } while (cursor);
    stats.total = ids.length;

    const ai: string[] = [];
    let done = 0;
    for (const id of ids) {
      const raw = await get(`/api/v1/workflows/${encodeURIComponent(id)}`);
      const r = await storeWorkflow(env, userId, base, id, raw);
      if (r === 'full') throw new SyncStop('too_many_workflows');
      if (r === 'noAi') stats.noAi += 1;
      else {
        ai.push(id);
        if (r === 'added') (stats.added += 1), (wrote = true);
        if (r === 'changed') (stats.changed += 1), (wrote = true);
      }
      done += 1;
      if (done % PROGRESS_EVERY === 0 && done < ids.length) publish(userId, { type: 'n8n', phase: 'progress', done, total: ids.length });
    }

    const since = Date.now() - RUNS_WINDOW_MS;
    for (const id of ai) {
      const { runs, capped } = await countRuns(get, id, since);
      if (capped) runsCapped += 1;
      await env.DB.prepare('update workflows set n8n_runs_per_month = ?, n8n_runs_at = ? where user_id = ? and n8n_id = ? and n8n_origin = ?')
        .bind(runs, Date.now(), userId, id, base).run();
      wrote = true;
    }
  } catch (err) {
    // A reconnect: the new connection's own sync takes over; nothing is recorded or published for this one.
    if (err instanceof SyncStop && err.reason === 'reconnected') {
      if (wrote) {
        const n = await env.DB.prepare('select count(*)::int as n from workflows where user_id = ?').bind(userId).first<{ n: number }>();
        publish(userId, { type: 'workflows', change: 'saved', count: n?.n ?? 0 });
      publishAdmin({ type: 'admin', change: 'scan', userId });
      }
      return;
    }
    if (err instanceof SyncStop) return finish(true, err.reason);
    const reason = failureReason(err);
    if (reason) return finish(true, reason);
    console.error('n8n sync failed', err instanceof Error ? err.name : 'error');
    await finish(true, 'error').catch(() => undefined);
    throw err;
  }
  return finish(false);
}

registerJob('n8n-sync', (env, payload) =>
  runSync(env, String(payload.userId ?? ''), String(payload.syncId ?? ''), typeof payload.connectedAt === 'number' ? payload.connectedAt : null));
