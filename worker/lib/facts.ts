// Data capture (docs/data-catalogue.md): class-A scan facts and funnel events. Nothing is stored that
// the catalogue does not list. A person who objected (`users.analytics_objected`, V9) gets no new facts or events.
import type { Db, Env } from '../env';
import { classAFactsSchema, extractFeatures, type ClassAFacts } from '../../src/lib/scanner/features';
import { PRICES_V } from '../../src/lib/scanner/prices';
import { SCANNER_V, scanWorkflow, type N8nWorkflow, type ScanResult } from '../../src/lib/scanner/scan';
import { pepperHash } from './pepper';
import type { Settings } from '../../src/lib/settings';

/** Kinds the browser may report through POST /api/events. Every other kind is written by a server route. */
export const CLIENT_EVENT_KINDS = ['report_opened', 'dollars_used', 'order_dialog_opened', 'custom_quote_requested'] as const;

export const MAX_FACTS_ITEMS = 50;
export const MAX_FACTS_BODY = 256 * 1024;

/**
 * Reads a request body as text and gives up with `null` once it passes `max` bytes: a declared length over the limit is
 * refused without reading, and a stream (no length, or a wrong one) is cut off as soon as it crosses the line.
 */
export async function readLimited(req: Request, max: number): Promise<string | null> {
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (declared > max) return null;
  if (!req.body) return '';
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    parts.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.byteLength; }
  return new TextDecoder().decode(all);
}

export async function isObjected(env: Env, userId: string, db: Db = env.DB): Promise<boolean> {
  const row = await db.prepare('select analytics_objected as o from users where id = ?').bind(userId).first<{ o: boolean }>();
  return row?.o === true;
}

type FactInput = {
  facts: ClassAFacts;
  source: 'anonymous' | 'upload' | 'n8n';
  country: string | null;
  userId: string | null;
  workflowId: string | null;
  /** Already peppered; used instead of the browser's instance hash when the API carries it over from an earlier scan. */
  instanceHash?: string | null;
  /**
   * The settings version the scan's sizes came from (`scan_facts.settings_v`): the server's current version for a saved or
   * n8n scan, null for an anonymous one (W8: the browser's limits are the build's, not a known version).
   */
  settingsV: number | null;
};

/**
 * One scan_facts row. The browser's unpeppered hashes are replaced by HMAC(CODE_PEPPER, hash) in the columns and removed
 * from the stored JSON; `source` and `country` are set here, never taken from the sender.
 */
export function factStatement(env: Env, now: number, i: FactInput) {
  const { hashes, ...rest } = i.facts;
  const stored = { ...rest, outcome: { ...rest.outcome, source: i.source, country: i.country } };
  const content = pepperHash(env.CODE_PEPPER, hashes.content);
  const instance = i.instanceHash !== undefined ? i.instanceHash : pepperHash(env.CODE_PEPPER, hashes.instance);
  return env.DB.prepare(
    'insert into scan_facts (created_at, source, features_v, scanner_v, prices_v, content_hash, instance_hash, user_id, workflow_id, country, facts, settings_v) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?)',
  ).bind(now, i.source, stored.featuresV, stored.scannerV, stored.pricesV, content, instance, i.userId, i.workflowId, i.country, JSON.stringify(stored), i.settingsV);
}

/** The two facts that need the raw export (errorWorkflowSet, instance hash), as the browser sent them (AG2). */
export type RawExportHints = { errorWorkflowSet: boolean; instanceHash: string | null };

/** Validates browser facts sent with a saved workflow; null for none, `'invalid'` when they fail classAFactsSchema. */
export function readBrowserFacts(v: unknown): ClassAFacts | null | 'invalid' {
  if (v === undefined || v === null) return null;
  const r = classAFactsSchema.safeParse(v);
  return r.success ? r.data : 'invalid';
}

/**
 * Facts of a saved workflow (AG2): everything is extracted again from the stored sanitized copy and its scan. The sanitized
 * copy has no `settings` or `meta`, so `errorWorkflowSet` and the instance hash come from `hints` (the validated browser
 * facts, or the earlier row on a rescan). The content hash is the API's own. `sitePrices`: the live settings' prices (payback).
 */
export function savedFacts(
  wf: N8nWorkflow, result: ScanResult,
  o: {
    source: 'upload' | 'n8n'; currency: 'USD' | 'EUR' | 'GBP'; page: 'portal' | 'home'; country: string | null; runsPerMonth?: number | null; errorWorkflowSet: boolean;
    sitePrices: Settings['prices'];
  },
): ClassAFacts {
  const f = extractFeatures(wf, result, {
    pricesV: PRICES_V, scannerV: SCANNER_V, sitePrices: o.sitePrices, currency: o.currency, page: o.page, source: o.source, country: o.country,
    ...(o.runsPerMonth ? { runsPerMonth: o.runsPerMonth } : {}),
  });
  f.workflow.errorWorkflowSet = o.errorWorkflowSet;
  return f;
}

export { scanWorkflow };

/**
 * Writes a funnel event unless the account objected. Never throws: analytics must not break a request. An event about an
 * order whose account was deleted keeps no link to that order (order_id null, no `orderId` in props).
 * Inside a transaction pass its `db` (P5): the event then commits or rolls back with it (on PGlite an `env.DB` statement
 * inside `tx` would wait forever). There it runs under a savepoint, so a failed insert (an unknown order id, say) is
 * undone on its own and does not abort the caller's transaction. `db` is `env.DB` or the Db of an open transaction.
 */
export async function recordEvent(
  env: Env,
  e: { kind: string; userId: string | null; workflowId?: string | null; orderId?: string | null; props?: Record<string, string | number | boolean | null> },
  db: Db = env.DB,
): Promise<void> {
  const inTx = db !== env.DB;
  let saved = false;
  try {
    if (inTx) {
      await db.prepare('savepoint record_event').run();
      saved = true;
    }
    if (!(e.userId && (await isObjected(env, e.userId, db)))) {
      let orderId = e.orderId ?? null;
      let props = e.props ?? {};
      // An order whose account is gone (paid after deletion, QA38): the event keeps no link to it, column or props.
      if (orderId) {
        const o = await db.prepare('select user_id as "userId" from orders where id = ?').bind(orderId).first<{ userId: string | null }>();
        if (o && o.userId === null) {
          orderId = null;
          const { orderId: _drop, ...rest } = props;
          props = rest;
        }
      }
      await db.prepare('insert into funnel_events (at, user_id, workflow_id, order_id, kind, props) values (?, ?, ?, ?, ?, ?::jsonb)')
        .bind(Date.now(), e.userId, e.workflowId ?? null, orderId, e.kind, JSON.stringify(props)).run();
    }
    if (saved) await db.prepare('release savepoint record_event').run();
  } catch (err) {
    if (saved) {
      await db.prepare('rollback to savepoint record_event').run()
        .then(() => db.prepare('release savepoint record_event').run())
        .catch(() => undefined);
    }
    console.error('event not recorded', e.kind, err instanceof Error ? err.name : 'error');
  }
}
