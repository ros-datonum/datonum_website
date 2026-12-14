import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { CLIENT_EVENT_KINDS, readLimited, recordEvent } from '../lib/facts';
import { publishAdmin } from '../lib/bus';
import { fail } from '../lib/http';
import { requireUser } from '../lib/session';

/** Funnel events the browser reports (docs/data-catalogue.md E). Only `report_opened` and `dollars_used`; no free-form props. */
export const events = new Hono<AppEnv>();

events.post('/', requireUser(), async (c) => {
  const text = await readLimited(c.req.raw, 2048);
  if (text === null) return fail(c, 413, 'too_large');
  let b: unknown;
  try { b = JSON.parse(text); } catch { return fail(c, 400, 'bad_request'); }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return fail(c, 400, 'bad_request');
  const o = b as Record<string, unknown>;
  if (Object.keys(o).some((k) => k !== 'kind' && k !== 'workflowId')) return fail(c, 400, 'bad_request');
  if (typeof o.kind !== 'string' || !(CLIENT_EVENT_KINDS as readonly string[]).includes(o.kind)) return fail(c, 400, 'bad_request');
  const user = c.get('user')!;
  let workflowId: string | null = null;
  if (o.workflowId !== undefined) {
    if (typeof o.workflowId !== 'string' || o.workflowId.length > 64) return fail(c, 400, 'bad_request');
    const mine = await c.env.DB.prepare('select id from workflows where id = ? and user_id = ?').bind(o.workflowId, user.id).first<{ id: string }>();
    if (!mine) return fail(c, 404, 'not_found');
    workflowId = mine.id;
  }
  await recordEvent(c.env, { kind: o.kind, userId: user.id, workflowId });
  if (o.kind === 'report_opened') publishAdmin({ type: 'admin', change: 'scan', userId: user.id });
  return c.body(null, 204);
});
