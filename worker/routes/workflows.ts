import { Hono } from 'hono';
import type { AppEnv, Db } from '../env';
import { keyHash, parseWorkflowFiles, sanitizeWorkflow, workflowKey } from '../../src/lib/scanner/parse';
import { priceOf } from '../../src/lib/scanner/prices';
import type { ClassAFacts } from '../../src/lib/scanner/features';
import { scanWorkflow, type ScanResult } from '../../src/lib/scanner/scan';
import { formatPrice } from '../../src/lib/quoteView';
import type { Settings } from '../../src/lib/settings';
import { currentSettings } from '../lib/settings';
import { publish, publishAdmin } from '../lib/bus';
import { fullReportEmail, fullReportsEmail } from '../lib/emails';
import { factStatement, isObjected, readBrowserFacts, recordEvent, savedFacts } from '../lib/facts';
import { fail, json } from '../lib/http';
import { pepperHash } from '../lib/pepper';
import { clientHints } from '../platform/request';
import { randomId } from '../lib/ids';
import { MailError, mailerFor } from '../lib/mailer';
import { requireUser } from '../lib/session';
import { MAX_WORKFLOWS } from '../lib/workflowLimits';
import { RescanError, loadConnection, rescanFromN8n, usable } from '../lib/n8n';
import { reserveKeySlot } from '../lib/codes';
import { N8N_LIMIT, n8nFailure } from './n8n';

export const workflows = new Hono<AppEnv>();

const MAX_ITEMS = 50;
const MAX_BODY = 8 * 1024 * 1024;
const CURRENCIES = ['USD', 'EUR', 'GBP'] as const;
type Currency = (typeof CURRENCIES)[number];

/** Most workflows one account keeps (worker/lib/workflowLimits.ts, shared with the n8n sync). */
export { MAX_WORKFLOWS };

type Prices = Record<Currency, number | null>;

/** What the portal lists. `duplicateOf` is the id of an older row with the same content under another key (Ruling A). */
export type WorkflowRow = {
  id: string; name: string; source: string; fileName: string; nodes: number; aiNodes: number;
  size: string | null; hotspots: number; price: Prices; scannedAt: number; duplicateOf: string | null;
  /** Synced from n8n (Task 15): n8n changed it after its scan ("Changed in n8n after the scan. Scan again"). */
  n8nChanged: boolean;
  /** Synced from n8n: when the last sync read it (its runs), else null. */
  syncedAt: number | null;
};

type DbRow = {
  id: string; key: string; name: string; source: string | null; fileName: string | null; nodes: number | null; aiNodes: number | null;
  size: string | null; hotspots: number | null; scannedAt: number | null; createdAt: number; n8nChangedAt?: number | null; n8nRunsAt?: number | null;
};
// Postgres folds unquoted names to lower case: camelCase aliases are quoted.
const COLUMNS = 'id, key, name, source, file_name as "fileName", nodes, ai_nodes as "aiNodes", size, hotspots, scanned_at as "scannedAt", created_at as "createdAt", n8n_changed_at as "n8nChangedAt", n8n_runs_at as "n8nRunsAt"';

/** The size's price in every currency, from the live settings' `prices`; custom size and no-AI workflows have none. */
function pricesFor(size: string | null, prices: Settings['prices']): Prices {
  if (size === 'S' || size === 'M' || size === 'L') return { ...prices[size] };
  return { USD: null, EUR: null, GBP: null };
}

/**
 * For each row whose content hash matches an older row under a different key, the id of the oldest such row.
 * The same key never reaches here twice (unique per user), so equal hash with another key means "same workflow, other source".
 */
function duplicates(rows: DbRow[]): Map<string, string> {
  const byHash = new Map<string, DbRow[]>();
  for (const r of rows) {
    const h = keyHash(r.key);
    byHash.set(h, [...(byHash.get(h) ?? []), r]);
  }
  const out = new Map<string, string>();
  for (const group of byHash.values()) {
    if (group.length < 2) continue;
    const sorted = [...group].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
    for (const r of sorted.slice(1)) out.set(r.id, sorted[0]!.id);
  }
  return out;
}

/** A stored row as the portal lists it: its stored size (the limits of its last scan), priced at the live settings. */
function toRow(r: DbRow, dup: Map<string, string>, prices: Settings['prices']): WorkflowRow {
  return {
    id: r.id, name: r.name, source: r.source ?? 'upload', fileName: r.fileName ?? r.name, nodes: r.nodes ?? 0, aiNodes: r.aiNodes ?? 0,
    size: r.size, hotspots: r.hotspots ?? 0, price: pricesFor(r.size, prices), scannedAt: r.scannedAt ?? r.createdAt, duplicateOf: dup.get(r.id) ?? null,
    n8nChanged: (r.n8nChangedAt ?? null) !== null, syncedAt: r.source === 'n8n' ? (r.n8nRunsAt ?? null) : null,
  };
}

async function accountRows(db: Db, userId: string): Promise<DbRow[]> {
  const { results } = await db.prepare(`select ${COLUMNS} from workflows where user_id = ?`).bind(userId).all<DbRow>();
  return results;
}

/** The size's price in the visitor's currency, from the live settings; a currency without a price falls back to USD. */
function priceText(size: 'S' | 'M' | 'L', currency: Currency, prices: Settings['prices']): string {
  const amount = prices[size][currency];
  return amount === null ? formatPrice(prices[size].USD as number, 'USD') : formatPrice(amount, currency);
}

/** Control characters (C0, DEL, C1) and bidi or zero-width format characters: never part of a file name we store or email. */
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
export const cleanFileName = (s: string): string => s.replace(HIDDEN, '').trim();

/** A new object name for every write: a failed save can then remove exactly what it wrote, and the old copy stays until the row points at the new one. */
const r2Key = (userId: string) => `u/${userId}/workflows/${randomId()}.json`;

/**
 * POST /api/workflows { items: [{ fileName, workflow }], source: 'upload', currency?, origin?: 'scan' | 'portal' }.
 * The API sanitizes and scans again. Only a save from the scan block (`origin: 'scan'`) sends the report email; a portal
 * upload, or a request that names no origin, sends none (Ruling AI).
 */
workflows.post('/', requireUser(), async (c) => {
  if (Number(c.req.header('content-length') ?? 0) > MAX_BODY) return fail(c, 413, 'too_large');
  const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!b || typeof b !== 'object' || b.source !== 'upload') return fail(c, 400, 'bad_request');
  const currency = (b.currency === undefined ? 'USD' : b.currency) as Currency;
  if (!CURRENCIES.includes(currency)) return fail(c, 400, 'bad_request');
  if (b.origin !== undefined && b.origin !== 'scan' && b.origin !== 'portal') return fail(c, 400, 'bad_request');
  const origin = (b.origin ?? 'portal') as 'scan' | 'portal';
  if (!Array.isArray(b.items) || b.items.length < 1 || b.items.length > MAX_ITEMS) return fail(c, 400, 'bad_request');

  // The live settings, read once for the whole save: the sizes, the prices and the version stamped on the rows and facts.
  const settings = await currentSettings(c.env);
  type Clean = { fileName: string; key: string; name: string; wf: ReturnType<typeof sanitizeWorkflow>; result: ScanResult; hints: ClassAFacts | null };
  const clean: Clean[] = [];
  for (const raw of b.items as unknown[]) {
    const it = raw as { fileName?: unknown; workflow?: unknown; facts?: unknown } | null;
    if (!it || typeof it.fileName !== 'string' || it.fileName.length > 400) return fail(c, 400, 'bad_request');
    const fileName = cleanFileName(it.fileName);
    if (!fileName || fileName.length > 200) return fail(c, 400, 'bad_request');
    if (!it.workflow || typeof it.workflow !== 'object' || Array.isArray(it.workflow)) return fail(c, 400, 'bad_request');
    // AG2: the browser's class-A facts must pass the schema (no text); only two fields of them are used, below.
    const hints = readBrowserFacts(it.facts);
    // Ruling AP2: facts that fail the schema are dropped, not a reason to refuse the save.
    if (hints === 'invalid') console.error('browser facts dropped: failed the schema');
    const text = JSON.stringify(it.workflow);
    const [parsed] = parseWorkflowFiles([{ name: fileName, text, bytes: text.length }]);
    if (!parsed || !parsed.ok) return fail(c, 400, 'bad_request');
    try {
      const wf = sanitizeWorkflow(parsed.workflows[0]!);
      const name = (typeof wf.name === 'string' && wf.name.trim().slice(0, 200)) || fileName.replace(/\.json$/i, '');
      clean.push({ fileName, key: workflowKey(wf), name, wf, result: scanWorkflow(wf, settings.sizeLimits), hints: hints === 'invalid' ? null : hints });
    } catch {
      return fail(c, 400, 'bad_request');
    }
  }

  const user = c.get('user')!;
  const have = new Set((await accountRows(c.env.DB, user.id)).map((r) => r.key));
  const fresh = new Set(clean.map((w) => w.key).filter((k) => !have.has(k)));
  if (have.size + fresh.size > MAX_WORKFLOWS) return fail(c, 409, 'too_many_workflows');
  const now = Date.now();
  const hints = clientHints(c.req.raw);
  const objected = await isObjected(c.env, user.id);
  const saved: DbRow[] = [];
  const replaced: string[] = [];
  for (const w of clean) {
    const existing = await c.env.DB.prepare('select id, created_at as "createdAt", r2_key as "r2Key", runs_per_month as "runs" from workflows where user_id = ? and key = ?')
      .bind(user.id, w.key)
      .first<{ id: string; createdAt: number; r2Key: string | null; runs: number | null }>();
    const id = existing?.id ?? randomId();
    // The file first, under a new name; then the row. If the row fails (account deleted mid-save, the same key saved twice at
    // once), the new file is removed again and the old row and file stay as they were. After the row points at the new file,
    // the old one is removed. A replacement only updates the row it read (same id, same file key): if the row vanished or
    // another save moved it to another file in between, the new file is removed and the save answers 409 conflict (V13).
    const key = r2Key(user.id);
    await c.env.FILES.put(key, JSON.stringify(w.wf), { httpMetadata: { contentType: 'application/json' } });
    const row: DbRow = {
      id, key: w.key, name: w.name, source: 'upload', fileName: w.fileName, nodes: w.wf.nodes.length, aiNodes: w.result.sizePoints,
      size: w.result.size, hotspots: w.result.hotspots.length, scannedAt: now, createdAt: existing?.createdAt ?? now,
    };
    try {
      if (existing) {
        const res = await c.env.DB.prepare('update workflows set name = ?, source = ?, file_name = ?, nodes = ?, ai_nodes = ?, size = ?, hotspots = ?, result_json = ?, r2_key = ?, scanned_at = ?, settings_v = ? where id = ? and user_id = ? and r2_key is not distinct from ?')
          .bind(row.name, row.source, row.fileName, row.nodes, row.aiNodes, row.size, row.hotspots, JSON.stringify(w.result), key, now, settings.version, id, user.id, existing.r2Key)
          .run();
        if (res.meta.changes !== 1) {
          await c.env.FILES.delete(key).catch(() => {});
          return fail(c, 409, 'conflict');
        }
      } else {
        await c.env.DB.prepare('insert into workflows (id, user_id, key, name, source, file_name, nodes, ai_nodes, size, hotspots, result_json, r2_key, scanned_at, created_at, settings_v) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .bind(id, user.id, w.key, row.name, row.source, row.fileName, row.nodes, row.aiNodes, row.size, row.hotspots, JSON.stringify(w.result), key, now, now, settings.version)
          .run();
      }
    } catch (err) {
      await c.env.FILES.delete(key).catch(() => {});
      throw err;
    }
    // Class A and the funnel (data catalogue): facts are extracted again from the stored copy; none for an account that objected.
    if (!objected) {
      const hintsSet = w.hints !== null;
      const f = savedFacts(w.wf, w.result, {
        source: 'upload', currency, page: origin === 'scan' ? 'home' : 'portal', country: hints.country, runsPerMonth: existing?.runs ?? null,
        errorWorkflowSet: hintsSet ? w.hints!.workflow.errorWorkflowSet : false, sitePrices: settings.prices,
      });
      try {
        await factStatement(c.env, now, {
          facts: f, source: 'upload', country: hints.country, userId: user.id, workflowId: id, instanceHash: pepperHash(c.env.CODE_PEPPER, w.hints?.hashes.instance ?? null),
          settingsV: settings.version,
        }).run();
      } catch (err) {
        console.error('scan facts not recorded', err instanceof Error ? err.name : 'error');
      }
      await recordEvent(c.env, { kind: 'scan_done', userId: user.id, workflowId: id, props: { origin, size: w.result.size ?? 'none', hotspots: w.result.hotspots.length, aiNodes: w.result.sizePoints, replaced: !!existing } });
    }
    if (existing) {
      if (existing.r2Key && existing.r2Key !== key) await c.env.FILES.delete(existing.r2Key).catch(() => {});
      if (!replaced.includes(id)) replaced.push(id);
    }
    const at = saved.findIndex((s) => s.id === id);
    if (at >= 0) saved[at] = row;
    else saved.push(row);
  }

  // Email 2 (Ruling AI): one email for the whole save, covering every workflow of it that has hotspots and has not been
  // emailed yet. One workflow: its own report link. Several: the account page. Every covered row is stamped after the send.
  // A failed send leaves the rows unstamped and never fails the save.
  if (origin === 'scan') {
    const covered: DbRow[] = [];
    for (const row of saved) {
      if ((row.hotspots ?? 0) < 1) continue;
      const done = await c.env.DB.prepare('select report_emailed_at as at from workflows where id = ? and user_id = ?').bind(row.id, user.id).first<{ at: number | null }>();
      if (done && done.at === null) covered.push(row);
    }
    if (covered.length) {
      try {
        const sizeOf = (r: DbRow) => r.size as 'S' | 'M' | 'L' | 'custom';
        const customUrl = `${c.env.SITE_URL}/custom`;
        const one = covered[0]!;
        const mail = covered.length === 1
          ? fullReportEmail({
              fileName: one.fileName ?? one.name, hotspots: one.hotspots ?? 0, size: sizeOf(one), price: sizeOf(one) === 'custom' ? '' : priceText(sizeOf(one) as 'S' | 'M' | 'L', currency, settings.prices),
              reportUrl: `${c.env.SITE_URL}/account/report?id=${one.id}`, customUrl,
            })
          : fullReportsEmail({
              reports: covered.map((r) => ({ fileName: r.fileName ?? r.name, hotspots: r.hotspots ?? 0, size: sizeOf(r) })),
              accountUrl: `${c.env.SITE_URL}/account`, customUrl,
            });
        await mailerFor(c.env).send({ to: user.email, subject: mail.subject, html: mail.html, text: mail.text, tags: ['full-report'] });
        const at = Date.now();
        await c.env.DB.batch(covered.map((r) => c.env.DB.prepare('update workflows set report_emailed_at = ? where id = ? and user_id = ?').bind(at, r.id, user.id)));
      } catch (err) {
        console.error('report email failed', err instanceof MailError ? err.status : 'unknown');
      }
    }
  }
  const all = await accountRows(c.env.DB, user.id);
  // Live update (Task 3): the account's other open pages refetch the list. `count` is the account's workflows now.
  if (saved.length) {
    publish(user.id, { type: 'workflows', change: 'saved', count: all.length });
    publishAdmin({ type: 'admin', change: 'scan', userId: user.id });
  }
  const dup = duplicates(all);
  return json(c, { saved: saved.map((r) => ({ ...toRow(r, dup, settings.prices), key: r.key })), replaced });
});

/** GET /api/workflows: every workflow of the account, oldest first. */
workflows.get('/', requireUser(), async (c) => {
  const rows = await accountRows(c.env.DB, c.get('user')!.id);
  const dup = duplicates(rows);
  rows.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  const { prices } = await currentSettings(c.env);
  return json(c, rows.map((r) => toRow(r, dup, prices)));
});

export const MAX_RUNS_PER_MONTH = 10_000_000;

type Detail = { runsPerMonth: number | null; agentModel: string | null; resultJson: string | null; r2Key: string | null; n8nRunsPerMonth: number | null; n8nRunsAt: number | null };
const DETAIL = 'runs_per_month as "runsPerMonth", agent_model as "agentModel", result_json as "resultJson", r2_key as "r2Key", n8n_runs_per_month as "n8nRunsPerMonth", n8n_runs_at as "n8nRunsAt"';

/** GET /api/workflows/:id: the row, its sanitized workflow, the stored scan and the saved dollar inputs. Owner only. */
workflows.get('/:id', requireUser(), async (c) => {
  const user = c.get('user')!;
  const rows = await accountRows(c.env.DB, user.id);
  const mine = rows.find((r) => r.id === c.req.param('id'));
  if (!mine) return fail(c, 404, 'not_found');
  const d = await c.env.DB.prepare(`select ${DETAIL} from workflows where id = ? and user_id = ?`).bind(mine.id, user.id).first<Detail>();
  const obj = d?.r2Key ? await c.env.FILES.get(d.r2Key) : null;
  if (!d || !obj || !d.resultJson) return fail(c, 404, 'not_found');
  let workflow: unknown;
  let result: unknown;
  try {
    workflow = await obj.json();
    result = JSON.parse(d.resultJson);
  } catch {
    return fail(c, 404, 'not_found');
  }
  // n8nRunsPerMonth: runs read from n8n executions (Task 15), shown when the client has not entered their own.
  return json(c, { ...toRow(mine, duplicates(rows), (await currentSettings(c.env)).prices), runsPerMonth: d.runsPerMonth, agentModel: d.agentModel, n8nRunsPerMonth: d.n8nRunsPerMonth, n8nRunsAt: d.n8nRunsAt, workflow, result });
});

/** PATCH /api/workflows/:id { runsPerMonth?: 1..10,000,000 | null, agentModel?: a model with a list price | null }. */
workflows.patch('/:id', requireUser(), async (c) => {
  const user = c.get('user')!;
  const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!b || typeof b !== 'object' || Array.isArray(b)) return fail(c, 400, 'bad_request');
  const sets: string[] = [];
  const vals: unknown[] = [];
  if ('runsPerMonth' in b) {
    const v = b.runsPerMonth;
    if (v !== null && !(typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_RUNS_PER_MONTH)) return fail(c, 400, 'bad_request');
    sets.push('runs_per_month = ?');
    vals.push(v);
  }
  if ('agentModel' in b) {
    const v = b.agentModel;
    if (v !== null && (typeof v !== 'string' || v.length > 100 || !priceOf(v))) return fail(c, 400, 'bad_request');
    sets.push('agent_model = ?');
    vals.push(v === null ? null : priceOf(v)!.key);
  }
  if (!sets.length) return fail(c, 400, 'bad_request');
  const row = await owned(c, user.id, c.req.param('id'));
  if (!row) return fail(c, 404, 'not_found');
  await c.env.DB.prepare(`update workflows set ${sets.join(', ')} where id = ? and user_id = ?`).bind(...vals, row.id, user.id).run();
  const d = await c.env.DB.prepare(`select ${DETAIL} from workflows where id = ? and user_id = ?`).bind(row.id, user.id).first<Detail>();
  return json(c, { id: row.id, runsPerMonth: d!.runsPerMonth, agentModel: d!.agentModel });
});

type Owned = { id: string; r2Key: string | null; source: string | null; n8nId: string | null; n8nChangedAt: number | null; n8nOrigin: string | null };
const owned = (c: { env: AppEnv['Bindings'] }, userId: string, id: string) =>
  c.env.DB.prepare('select id, r2_key as "r2Key", source, n8n_id as "n8nId", n8n_changed_at as "n8nChangedAt", n8n_origin as "n8nOrigin" from workflows where id = ? and user_id = ?')
    .bind(id, userId).first<Owned>();

/** DELETE /api/workflows/:id: the row and its stored copy. Another account's id is a 404. */
workflows.delete('/:id', requireUser(), async (c) => {
  const user = c.get('user')!;
  const row = await owned(c, user.id, c.req.param('id'));
  if (!row) return fail(c, 404, 'not_found');
  if (row.r2Key) await c.env.FILES.delete(row.r2Key);
  await c.env.DB.prepare('delete from workflows where id = ? and user_id = ?').bind(row.id, user.id).run();
  const left = await c.env.DB.prepare('select count(*)::int as n from workflows where user_id = ?').bind(user.id).first<{ n: number }>();
  publish(user.id, { type: 'workflows', change: 'deleted', count: left?.n ?? 0 });
  publishAdmin({ type: 'admin', change: 'scan', userId: user.id });
  return c.body(null, 204);
});

/**
 * POST /api/workflows/:id/rescan: scans the stored copy again with the current rules. Sends no email. A workflow synced from
 * n8n that n8n changed after its scan ("Scan again", Task 15, QA40) is fetched from n8n instead: the new copy is stored and
 * scanned and the mark cleared together (rescanFromN8n); 409 `not_connected` without a usable connection, 503 without the
 * key secret, the n8n errors as the n8n routes answer them.
 */
workflows.post('/:id/rescan', requireUser(), async (c) => {
  const user = c.get('user')!;
  const row = await owned(c, user.id, c.req.param('id'));
  // A row synced from another instance than the connected one is not n8n-linked (QA41): its stored copy is scanned below,
  // and the mark goes (the change cannot be fetched from here).
  let otherInstance = false;
  if (row && row.n8nId && row.n8nChangedAt !== null) {
    const conn = c.env.FEATURES?.n8n ? await loadConnection(c.env.DB, user.id) : null;
    if (!usable(conn)) return fail(c, 409, 'not_connected');
    otherInstance = conn.baseUrl !== row.n8nOrigin;
  }
  if (row && row.n8nId && row.n8nChangedAt !== null && !otherInstance) {
    // Fetching from n8n takes a slot of the shared connect and sync limit (10 per hour).
    const slot = await reserveKeySlot(c.env, `n8n:${user.id}`, N8N_LIMIT, 3_600_000);
    if (!slot.ok) {
      c.header('Retry-After', String(slot.retryAfter));
      return json(c, { error: 'too_many', retryAfter: slot.retryAfter }, 429);
    }
    let result: ScanResult;
    try {
      result = await rescanFromN8n(c.env, user.id, { id: row.id, n8nId: row.n8nId, n8nOrigin: row.n8nOrigin ?? '', r2Key: row.r2Key });
    } catch (err) {
      if (err instanceof RescanError) return err.code === 'unavailable' ? fail(c, 503, 'unavailable') : fail(c, 409, err.code === 'other_instance' ? 'not_connected' : err.code);
      return n8nFailure(c, err);
    }
    if (!(await isObjected(c.env, user.id))) {
      await recordEvent(c.env, { kind: 'scan_done', userId: user.id, workflowId: row.id, props: { origin: 'rescan', size: result.size ?? 'none', hotspots: result.hotspots.length, aiNodes: result.sizePoints, replaced: true } });
    }
    const rows = await accountRows(c.env.DB, user.id);
    publish(user.id, { type: 'workflows', change: 'rescanned', count: rows.length });
    publishAdmin({ type: 'admin', change: 'scan', userId: user.id });
    return json(c, toRow(rows.find((r) => r.id === row.id)!, duplicates(rows), (await currentSettings(c.env)).prices));
  }
  const obj = row?.r2Key ? await c.env.FILES.get(row.r2Key) : null;
  if (!row || !obj) return fail(c, 404, 'not_found');
  let result: ScanResult;
  let nodes: number;
  let wf: ReturnType<typeof sanitizeWorkflow>;
  const settings = await currentSettings(c.env);
  try {
    wf = sanitizeWorkflow((await obj.json()) as never);
    result = scanWorkflow(wf, settings.sizeLimits);
    nodes = wf.nodes.length;
  } catch {
    return fail(c, 404, 'not_found');
  }
  await c.env.DB.prepare(`update workflows set nodes = ?, ai_nodes = ?, size = ?, hotspots = ?, result_json = ?, scanned_at = ?, settings_v = ?${otherInstance ? ', n8n_changed_at = null' : ''} where id = ? and user_id = ?`)
    .bind(nodes, result.sizePoints, result.size, result.hotspots.length, JSON.stringify(result), Date.now(), settings.version, row.id, user.id)
    .run();
  if (!(await isObjected(c.env, user.id))) {
    // The export is gone, so the two facts that need it are carried over from the workflow's latest earlier row (AG2).
    const prev = await c.env.DB.prepare('select instance_hash as "instanceHash", (facts->\'workflow\'->>\'errorWorkflowSet\') = \'true\' as "errorSet" from scan_facts where workflow_id = ? order by id desc limit 1')
      .bind(row.id).first<{ instanceHash: string | null; errorSet: boolean }>();
    const meta = await c.env.DB.prepare('select runs_per_month as runs from workflows where id = ?').bind(row.id).first<{ runs: number | null }>();
    const hints = clientHints(c.req.raw);
    try {
      const source = row.source === 'n8n' ? 'n8n' : 'upload';
      const f = savedFacts(wf, result, {
        source, currency: 'USD', page: 'portal', country: hints.country, runsPerMonth: meta?.runs ?? null, errorWorkflowSet: prev?.errorSet === true, sitePrices: settings.prices,
      });
      await factStatement(c.env, Date.now(), { facts: f, source, country: hints.country, userId: user.id, workflowId: row.id, instanceHash: prev?.instanceHash ?? null, settingsV: settings.version }).run();
    } catch (err) {
      console.error('scan facts not recorded', err instanceof Error ? err.name : 'error');
    }
    await recordEvent(c.env, { kind: 'scan_done', userId: user.id, workflowId: row.id, props: { origin: 'rescan', size: result.size ?? 'none', hotspots: result.hotspots.length, aiNodes: result.sizePoints, replaced: true } });
  }
  const rows = await accountRows(c.env.DB, user.id);
  publish(user.id, { type: 'workflows', change: 'rescanned', count: rows.length });
  publishAdmin({ type: 'admin', change: 'scan', userId: user.id });
  const mine = rows.find((r) => r.id === row.id)!;
  return json(c, toRow(mine, duplicates(rows), settings.prices));
});
