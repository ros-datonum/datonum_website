import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { PRICES } from '../../src/config/pricing';
import { parseWorkflowFiles, sanitizeWorkflow, workflowKey } from '../../src/lib/scanner/parse';
import { scanWorkflow, type ScanResult } from '../../src/lib/scanner/scan';
import { formatPrice } from '../../src/lib/quoteView';
import { fullReportEmail } from '../lib/emails';
import { fail, json } from '../lib/http';
import { randomId } from '../lib/ids';
import { MailError, mailerFor } from '../lib/mailer';
import { requireUser } from '../lib/session';

export const workflows = new Hono<AppEnv>();

const MAX_ITEMS = 50;
const MAX_BODY = 8 * 1024 * 1024;
const CURRENCIES = ['USD', 'EUR', 'GBP'] as const;
type Currency = (typeof CURRENCIES)[number];

export type WorkflowRow = {
  id: string; key: string; name: string; source: string; fileName: string; nodes: number; aiNodes: number;
  size: string | null; hotspots: number; scannedAt: number; createdAt: number;
};

/** The size's price in the visitor's currency; a currency without a price falls back to USD. */
function priceText(size: 'S' | 'M' | 'L', currency: Currency): string {
  const amount = PRICES[size][currency];
  return amount === null ? formatPrice(PRICES[size].USD as number, 'USD') : formatPrice(amount, currency);
}

/** Control characters (C0, DEL, C1) and bidi or zero-width format characters: never part of a file name we store or email. */
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
export const cleanFileName = (s: string): string => s.replace(HIDDEN, '').trim();

const r2Key = (userId: string, id: string) => `u/${userId}/workflows/${id}.json`;

/** POST /api/workflows { items: [{ fileName, workflow }], source: 'upload', currency? }. The Worker sanitizes and scans again. */
workflows.post('/', requireUser(), async (c) => {
  if (Number(c.req.header('content-length') ?? 0) > MAX_BODY) return fail(c, 413, 'too_large');
  const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!b || typeof b !== 'object' || b.source !== 'upload') return fail(c, 400, 'bad_request');
  const currency = (b.currency === undefined ? 'USD' : b.currency) as Currency;
  if (!CURRENCIES.includes(currency)) return fail(c, 400, 'bad_request');
  if (!Array.isArray(b.items) || b.items.length < 1 || b.items.length > MAX_ITEMS) return fail(c, 400, 'bad_request');

  type Clean = { fileName: string; key: string; name: string; wf: ReturnType<typeof sanitizeWorkflow>; result: ScanResult };
  const clean: Clean[] = [];
  for (const raw of b.items as unknown[]) {
    const it = raw as { fileName?: unknown; workflow?: unknown } | null;
    if (!it || typeof it.fileName !== 'string' || it.fileName.length > 400) return fail(c, 400, 'bad_request');
    const fileName = cleanFileName(it.fileName);
    if (!fileName || fileName.length > 200) return fail(c, 400, 'bad_request');
    if (!it.workflow || typeof it.workflow !== 'object' || Array.isArray(it.workflow)) return fail(c, 400, 'bad_request');
    const text = JSON.stringify(it.workflow);
    const [parsed] = parseWorkflowFiles([{ name: fileName, text, bytes: text.length }]);
    if (!parsed || !parsed.ok) return fail(c, 400, 'bad_request');
    try {
      const wf = sanitizeWorkflow(parsed.workflows[0]!);
      const name = (typeof wf.name === 'string' && wf.name.trim().slice(0, 200)) || fileName.replace(/\.json$/i, '');
      clean.push({ fileName, key: workflowKey(wf), name, wf, result: scanWorkflow(wf) });
    } catch {
      return fail(c, 400, 'bad_request');
    }
  }

  const user = c.get('user')!;
  const now = Date.now();
  const saved: WorkflowRow[] = [];
  const replaced: string[] = [];
  for (const w of clean) {
    const existing = await c.env.DB.prepare('select id, created_at as createdAt from workflows where user_id = ? and key = ?')
      .bind(user.id, w.key)
      .first<{ id: string; createdAt: number }>();
    const id = existing?.id ?? randomId();
    const key = r2Key(user.id, id);
    await c.env.FILES.put(key, JSON.stringify(w.wf), { httpMetadata: { contentType: 'application/json' } });
    const row: WorkflowRow = {
      id, key: w.key, name: w.name, source: 'upload', fileName: w.fileName, nodes: w.wf.nodes.length, aiNodes: w.result.sizePoints,
      size: w.result.size, hotspots: w.result.hotspots.length, scannedAt: now, createdAt: existing?.createdAt ?? now,
    };
    if (existing) {
      await c.env.DB.prepare('update workflows set name = ?, source = ?, file_name = ?, nodes = ?, ai_nodes = ?, size = ?, hotspots = ?, result_json = ?, r2_key = ?, scanned_at = ? where id = ? and user_id = ?')
        .bind(row.name, row.source, row.fileName, row.nodes, row.aiNodes, row.size, row.hotspots, JSON.stringify(w.result), key, now, id, user.id)
        .run();
      if (!replaced.includes(id)) replaced.push(id);
    } else {
      await c.env.DB.prepare('insert into workflows (id, user_id, key, name, source, file_name, nodes, ai_nodes, size, hotspots, result_json, r2_key, scanned_at, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(id, user.id, w.key, row.name, row.source, row.fileName, row.nodes, row.aiNodes, row.size, row.hotspots, JSON.stringify(w.result), key, now, now)
        .run();
    }
    const at = saved.findIndex((s) => s.id === id);
    if (at >= 0) saved[at] = row;
    else saved.push(row);
  }

  // Email 2: the full report, once per workflow row. The first saved workflow with hotspots that has not been emailed
  // yet gets it, then the row is stamped. A failed send leaves the row unstamped and never fails the save.
  for (const row of saved) {
    if (row.hotspots < 1) continue;
    const done = await c.env.DB.prepare('select report_emailed_at as at from workflows where id = ? and user_id = ?').bind(row.id, user.id).first<{ at: number | null }>();
    if (!done || done.at !== null) continue;
    try {
      const size = row.size as 'S' | 'M' | 'L' | 'custom';
      const mail = fullReportEmail({
        fileName: row.fileName, hotspots: row.hotspots, size, price: size === 'custom' ? '' : priceText(size, currency),
        reportUrl: `${c.env.SITE_URL}/account/report?id=${row.id}`, customUrl: `${c.env.SITE_URL}/custom`,
      });
      await mailerFor(c.env).send({ to: user.email, subject: mail.subject, html: mail.html, text: mail.text, tags: ['full-report'] });
      await c.env.DB.prepare('update workflows set report_emailed_at = ? where id = ? and user_id = ?').bind(Date.now(), row.id, user.id).run();
    } catch (err) {
      console.error('report email failed', err instanceof MailError ? err.status : 'unknown');
    }
    break;
  }
  return json(c, { saved, replaced });
});
