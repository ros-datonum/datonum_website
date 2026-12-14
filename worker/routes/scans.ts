import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { reserveNetworkSlot } from '../lib/codes';
import { publishAdmin } from '../lib/bus';
import { MAX_FACTS_BODY, MAX_FACTS_ITEMS, factStatement, readLimited } from '../lib/facts';
import { fail, json } from '../lib/http';
import { classAFactsSchema, type ClassAFacts } from '../../src/lib/scanner/features';
import { clientHints } from '../platform/request';

// Class-A facts of one anonymous scan result (docs/data-catalogue.md A to C): numbers, booleans and allowlisted enums computed in
// the browser (src/lib/scanner/features.ts). No session, no IP, no file, node or workflow names.
export const scans = new Hono<AppEnv>();

/** V10: 30 requests per 10 minutes per network. */
export const ANON_LIMIT = 30;
export const ANON_WINDOW_MS = 10 * 60_000;

scans.post('/anonymous', async (c) => {
  const hints = clientHints(c.req.raw);
  if (Number(c.req.header('content-length') ?? 0) > MAX_FACTS_BODY) return fail(c, 413, 'too_large');
  const slot = await reserveNetworkSlot(c.env, 'anon-scan', hints.ip, ANON_LIMIT, ANON_WINDOW_MS);
  if (!slot.ok) {
    c.header('Retry-After', String(slot.retryAfter));
    return json(c, { error: 'too_many', retryAfter: slot.retryAfter }, 429);
  }
  const text = await readLimited(c.req.raw, MAX_FACTS_BODY);
  if (text === null) return fail(c, 413, 'too_large');
  let b: unknown;
  try { b = JSON.parse(text); } catch { return fail(c, 400, 'bad_request'); }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return fail(c, 400, 'bad_request');
  const keys = Object.keys(b);
  const list = (b as { facts?: unknown }).facts;
  if (keys.length !== 1 || keys[0] !== 'facts' || !Array.isArray(list) || list.length < 1 || list.length > MAX_FACTS_ITEMS) return fail(c, 400, 'bad_request');
  const facts: ClassAFacts[] = [];
  for (const item of list) {
    const r = classAFactsSchema.safeParse(item);
    if (!r.success || r.data.outcome.source !== 'anonymous') return fail(c, 400, 'bad_request');
    facts.push(r.data);
  }
  // A signed-in visitor's workflows are saved with their own facts; storing these as well would count the scan twice, and an
  // account that objected must leave nothing behind.
  if (c.get('user')) return c.body(null, 204);
  const now = Date.now();
  await c.env.DB.batch(facts.map((f) => factStatement(c.env, now, { facts: f, source: 'anonymous', country: hints.country, userId: null, workflowId: null, settingsV: null })));
  publishAdmin({ type: 'admin', change: 'scan' });
  return c.body(null, 204);
});
