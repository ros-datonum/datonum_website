// Scans and leads (plan 4, Task 10): GET /api/admin/scans, mounted in adminCore (admin only, no feature flag).
//   GET /scans?before=<cursor> -> { rows: ScanRow[], next: string | null }   50 per page, newest first by first-scan time
// Two kinds of row share one list: an account row (an account's saved workflows grouped: counts, sizes, whether the report was
// opened, its paid orders (a pending checkout is not an order here), its marketing state) and an anonymous row (one scan_facts row of source 'anonymous': no email, no visitor
// id, so never grouped). Account rows are keyed by the account's first workflow time, anonymous rows by the scan time. The cursor
// is "ts,key" (key: the account id, or `anon-<fact id>` zero-padded) so equal times never repeat or skip a row at a page edge.
// One query per page; `marketing` is marketingState() applied to the columns it reads, so there is one definition of it.
import type { Context } from 'hono';
import type { AppEnv } from '../env';
import { fail, json } from '../lib/http';
import { marketingEligible, marketingState, type MarketingState } from '../lib/marketing';
import { leadDraft, MAX_SUBJECT, MAX_TEXT, sendLeadEmail } from '../lib/leadEmail';
import { readJsonBody, TOO_LARGE } from '../lib/jsonBody';

export type ScanRow =
  | {
      kind: 'account'; userId: string; email: string; firstScanAt: number; workflows: number; hotspots: number; sizes: string[];
      /** null: the account objected to analytics, so "opened" is unknown. */
      reportOpened: boolean | null; orderNumbers: number[]; daysSinceFirstScan: number;
      marketing: MarketingState; canEmail: boolean; lastEmailedAt: number | null;
    }
  | { kind: 'anonymous'; id: string; at: number; workflows: 1; hotspots: number; size: string | null; country: string | null };

const PAGE = 50;
const DAY = 86_400_000;

type Db = {
  kind: 'account' | 'anonymous'; key: string; ts: number;
  email: string | null; workflows: number | null; hotspots: number | null; sizes: string[] | null; size: string | null; country: string | null;
  analyticsObjected: boolean | null; reportOpened: boolean | null; orderNumbers: number[] | null;
  consentAt: number | null; optedOutAt: number | null; lastSentAt: number | null; paid: boolean | null;
};

export async function listScans(c: Context<AppEnv>): Promise<Response> {
  const before = c.req.query('before');
  const cursor = before === undefined ? null : /^(\d{1,16}),([A-Za-z0-9-]{1,64})$/.exec(before);
  if (before !== undefined && !cursor) return fail(c, 400, 'bad_request');
  const now = Date.now();
  const rows = (await c.env.DB.prepare(
    `with keys as (
       select w.user_id as key, 'account' as kind, min(w.created_at) as ts, null::bigint as fid from workflows w group by w.user_id
       union all
       select 'anon-' || lpad(f.id::text, 20, '0'), 'anonymous', f.created_at, f.id from scan_facts f where f.source = 'anonymous'
     ), page as (
       select * from keys
        where ?::bigint is null or ts < ?::bigint or (ts = ?::bigint and key collate "C" < ?::text collate "C")
        order by ts desc, key collate "C" desc limit ${PAGE + 1}
     )
     select p.kind, p.key, p.ts,
       u.email, u.analytics_objected as "analyticsObjected",
       u.marketing_consent_at as "consentAt", u.marketing_opted_out_at as "optedOutAt", u.marketing_last_sent_at as "lastSentAt",
       case when p.kind = 'account' then exists (select 1 from orders o where o.user_id = u.id and o.paid_at is not null) end as paid,
       case when p.kind = 'account' then (select count(*)::int from workflows w where w.user_id = p.key) end as workflows,
       case when p.kind = 'account' then (select coalesce(sum(w.hotspots), 0)::int from workflows w where w.user_id = p.key)
            when jsonb_typeof(f.facts->'outcome'->'hotspots') = 'array' then jsonb_array_length(f.facts->'outcome'->'hotspots')
            else 0 end as hotspots,
       case when p.kind = 'account' then array(select w.size from workflows w where w.user_id = p.key and w.size is not null order by w.created_at, w.id) end as sizes,
       nullif(f.facts->'workflow'->>'size', 'none') as size, f.country,
       case when p.kind = 'account' then exists (select 1 from funnel_events e where e.user_id = p.key and e.kind = 'report_opened') end as "reportOpened",
       case when p.kind = 'account' then array(
         select distinct o.number from order_lines l join orders o on o.id = l.order_id join workflows w on w.id = l.workflow_id
          where w.user_id = p.key and o.paid_at is not null order by o.number) end as "orderNumbers"
     from page p left join users u on p.kind = 'account' and u.id = p.key left join scan_facts f on f.id = p.fid
     order by p.ts desc, p.key collate "C" desc`,
  ).bind(cursor?.[1] ?? null, cursor?.[1] ?? null, cursor?.[1] ?? null, cursor?.[2] ?? null).all<Db>()).results;

  const page = rows.slice(0, PAGE);
  const out: ScanRow[] = page.map((r) => {
    if (r.kind === 'anonymous') {
      return { kind: 'anonymous', id: r.key, at: r.ts, workflows: 1, hotspots: r.hotspots ?? 0, size: r.size, country: r.country };
    }
    const marketing = marketingState({ consentAt: r.consentAt, optedOutAt: r.optedOutAt }, r.paid === true);
    return {
      kind: 'account', userId: r.key, email: r.email ?? '', firstScanAt: r.ts, workflows: r.workflows ?? 0, hotspots: r.hotspots ?? 0, sizes: r.sizes ?? [],
      reportOpened: r.analyticsObjected ? null : r.reportOpened === true, orderNumbers: (r.orderNumbers ?? []).map(Number),
      daysSinceFirstScan: Math.max(0, Math.floor((now - r.ts) / DAY)), marketing, canEmail: marketingEligible(marketing), lastEmailedAt: r.lastSentAt,
    };
  });
  const last = rows.length > PAGE ? page[page.length - 1]! : null;
  return json(c, { rows: out, next: last ? `${last.ts},${last.key}` : null });
}

/**
 * GET /leads/:userId/email -> { to, subject, text, marketing, lastSentAt }: the settings template filled for this account.
 * 404 no such account, 403 not_eligible (opted out, or never consented and no paid order).
 */
export async function leadEmailDraft(c: Context<AppEnv>): Promise<Response> {
  const d = await leadDraft(c.env, c.req.param('userId')!);
  if (!d) return fail(c, 404, 'not_found');
  if (!marketingEligible(d.marketing)) return fail(c, 403, 'not_eligible');
  return json(c, d);
}

/**
 * POST /leads/:userId/email { subject, text, confirmRepeat? } -> { ok: true } | 400 bad_request | 403 not_eligible
 * | 409 sent_recently { lastSentAt } (one went within 24 h and no confirmRepeat) | 502 send_failed (nothing recorded).
 */
export async function sendLeadEmailRoute(c: Context<AppEnv>): Promise<Response> {
  const body = await readJsonBody(c.req.raw, 32 * 1024);
  if (body === TOO_LARGE) return fail(c, 413, 'too_large');
  const b = body as { subject?: unknown; text?: unknown; confirmRepeat?: unknown } | null;
  const subject = typeof b?.subject === 'string' ? b.subject.trim() : '';
  const text = typeof b?.text === 'string' ? b.text : '';
  if (!subject || subject.length > MAX_SUBJECT || /[\r\n]/.test(subject) || !text.trim() || text.length > MAX_TEXT || (b?.confirmRepeat !== undefined && b.confirmRepeat !== true)) {
    return fail(c, 400, 'bad_request');
  }
  const r = await sendLeadEmail(c.env, c.req.param('userId')!, { subject, text, confirmRepeat: b?.confirmRepeat === true });
  if (r.ok) return json(c, { ok: true });
  return r.error === 'sent_recently' ? json(c, { error: r.error, lastSentAt: r.lastSentAt }, 409) : fail(c, r.status, r.error);
}
