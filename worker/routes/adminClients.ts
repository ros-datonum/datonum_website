// Clients (plan 4, Task 13): the back office's Clients list and client page, mounted in adminCore (admin only, no feature flag).
//   GET   /clients?filter=clients|all&q=&before=   -> { rows: ClientRow[], next }   50 per page, newest account first
//   GET   /clients/:userId                          -> ClientDetail (one account: contact, sign-in, billing, n8n, spend, totals, tabs)
//   PATCH /clients/:userId { note }                 -> { note }   users.admin_note (at most 2000 characters); publishes `client`
//   POST  /clients/:userId/opt-out                  -> { changed }   records an unsubscribe received by email (idempotent); publishes `client`
//   GET   /invoices/:orderId.pdf, /credit-notes/:refundId.pdf   the Holded document as the owner downloads it (404 when none)
// `clients` is an account with at least one paid order (a refunded one counts: it was paid); `all` is every account. `q` is taken
// literally (LIKE wildcards escaped, bound as a value) against the email, the company and the billing name. A row's company is
// the profile's, else the billing company name. The cursor is
// "createdAt,id". Totals are per currency; refunded leaves out a failed refund (steps->'failed' is set), counts one under way.
// "Open in Holded" (W6): one id per distinct orders.holded_contact_id of the account, as the account can have several contacts.
import type { Context } from 'hono';
import type { AppEnv } from '../env';
import { fail, HttpError, json } from '../lib/http';
import { HoldedError, holdedFor } from '../lib/holded';
import { marketingEligible, marketingState, optOut, type MarketingState } from '../lib/marketing';
import { publishAdmin } from '../lib/bus';
import { loadBilling } from '../lib/pricing';
import { readJsonBody, TOO_LARGE } from '../lib/jsonBody';
import { madridDate } from '../lib/workdays';

export const MAX_NOTE = 2000;
const PAGE = 50;
type Money = Record<string, number>;

export type ClientRow = {
  userId: string; email: string; name: string | null; company: string | null; createdAt: number; lastSeenAt: number | null;
  paidOrders: number; paidTotals: Money; marketing: MarketingState;
};

type RowDb = Omit<ClientRow, 'marketing'> & { consentAt: number | null; optedOutAt: number | null };

const likeOf = (q: string) => `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
const PAID = 'o.user_id = u.id and o.paid_at is not null';
/** SQL on `users u`: the account is a client (at least one paid order). The Clients list's default filter and the nav badge. */
export const PAYING_CLIENT = `exists (select 1 from orders o where ${PAID})`;

export async function listClients(c: Context<AppEnv>): Promise<Response> {
  const filter = c.req.query('filter') ?? 'clients';
  if (filter !== 'clients' && filter !== 'all') return fail(c, 400, 'bad_request');
  const before = c.req.query('before');
  const cursor = before === undefined ? null : /^(\d{1,16}),([A-Za-z0-9_-]{1,64})$/.exec(before);
  if (before !== undefined && !cursor) return fail(c, 400, 'bad_request');
  const search = (c.req.query('q') ?? '').trim().slice(0, 200);
  const like = search ? likeOf(search) : null;
  const rows = (await c.env.DB.prepare(
    `select u.id as "userId", u.email, u.name, coalesce(nullif(u.company, ''), b.company_name) as company, u.created_at as "createdAt", u.last_seen_at as "lastSeenAt",
       u.marketing_consent_at as "consentAt", u.marketing_opted_out_at as "optedOutAt",
       (select count(*)::int from orders o where ${PAID}) as "paidOrders",
       (select coalesce(jsonb_object_agg(t.currency, t.total), '{}'::jsonb)
          from (select o.currency, sum(o.total_minor)::bigint as total from orders o where ${PAID} group by o.currency) t) as "paidTotals"
     from users u left join billing b on b.user_id = u.id
     where (?::text = 'all' or ${PAYING_CLIENT})
       and (?::bigint is null or u.created_at < ?::bigint or (u.created_at = ?::bigint and u.id collate "C" < ?::text collate "C"))
       and (?::text is null or u.email ilike ? escape '\\' or u.company ilike ? escape '\\'
         or b.company_name ilike ? escape '\\' or b.full_name ilike ? escape '\\')
     order by u.created_at desc, u.id collate "C" desc limit ${PAGE + 1}`,
  ).bind(filter, cursor?.[1] ?? null, cursor?.[1] ?? null, cursor?.[1] ?? null, cursor?.[2] ?? null, like, like, like, like, like).all<RowDb>()).results;
  const page = rows.slice(0, PAGE);
  const out: ClientRow[] = page.map(({ consentAt, optedOutAt, ...r }) => ({
    ...r, paidTotals: r.paidTotals ?? {}, marketing: marketingState({ consentAt, optedOutAt }, r.paidOrders > 0),
  }));
  const last = rows.length > PAGE ? page[page.length - 1]! : null;
  return json(c, { rows: out, next: last ? `${last.createdAt},${last.userId}` : null });
}

const moneyOf = (rows: { currency: string; n: number | string }[]): Money => Object.fromEntries(rows.map((r) => [r.currency, Number(r.n)]));

/** GET /clients/:userId. 404 for an account that does not exist. */
export async function clientDetail(c: Context<AppEnv>): Promise<Response> {
  const id = c.req.param('userId')!;
  const db = c.env.DB;
  const u = await db.prepare(
    `select id as "userId", email, name, company, created_at as "createdAt", last_seen_at as "lastSeenAt", admin_note as "adminNote",
       marketing_consent_at as "consentAt", marketing_consent_version as "consentVersion", marketing_opted_out_at as "optedOutAt",
       marketing_last_sent_at as "lastSentAt", email_activity as "activityOn", email_activity_at as "activityAt" from users where id = ?`,
  ).bind(id).first<{
    userId: string; email: string; name: string | null; company: string | null; createdAt: number; lastSeenAt: number | null; adminNote: string | null;
    consentAt: number | null; consentVersion: string | null; optedOutAt: number | null; lastSentAt: number | null; activityOn: boolean; activityAt: number | null;
  }>();
  if (!u) return fail(c, 404, 'not_found');

  const providers = (await db.prepare('select distinct provider from identities where user_id = ? order by provider').bind(id).all<{ provider: string }>()).results.map((r) => r.provider);
  const emailCode = !!(await db.prepare("select 1 as x from email_codes where purpose = 'sign-in' and used_at is not null and lower(email) = lower(?) limit 1").bind(u.email).first());
  const b = await loadBilling(db, id);
  const n8nRow = await db.prepare('select base_url as "baseUrl", connected_at as "connectedAt", last_sync_at as "lastSyncAt" from n8n_connections where user_id = ?').bind(id).first();
  const spend = await db.prepare(
    `select spend_proof_monthly_minor as "monthlyMinor", spend_provider as provider, currency, number as "orderNumber", paid_at as "paidAt"
       from orders where user_id = ? and paid_at is not null and spend_proof_checked is true and spend_proof_monthly_minor is not null
       order by paid_at desc, number desc limit 1`,
  ).bind(id).first();
  const paid = (await db.prepare('select currency, sum(total_minor)::bigint as n from orders where user_id = ? and paid_at is not null group by currency').bind(id).all<{ currency: string; n: number }>()).results;
  const refunded = (await db.prepare(
    `select o.currency, sum(r.amount_minor)::bigint as n from refunds r join orders o on o.id = r.order_id
      where o.user_id = ? and r.steps->'failed' is null group by o.currency`,
  ).bind(id).all<{ currency: string; n: number }>()).results;
  const holdedContacts = (await db.prepare(
    'select distinct holded_contact_id as c from orders where user_id = ? and holded_contact_id is not null order by holded_contact_id',
  ).bind(id).all<{ c: string }>()).results.map((r) => r.c);

  const orders = (await db.prepare(
    `select o.id, o.number, o.status, o.currency, o.total_minor as "totalMinor", o.paid_at as "paidAt",
       array(select l.name from order_lines l where l.order_id = o.id order by l.id) as names,
       array(select l.size from order_lines l where l.order_id = o.id order by l.id) as sizes
     from orders o where o.user_id = ? and o.paid_at is not null order by o.paid_at desc, o.number desc`,
  ).bind(id).all()).results;
  const workflows = (await db.prepare(
    `select w.id, w.name, w.source, w.hotspots, w.size, w.created_at as "createdAt",
       case when (select analytics_objected from users where id = w.user_id) then null
            else exists (select 1 from funnel_events e where e.workflow_id = w.id and e.kind = 'report_opened') end as "reportOpened",
       (select o.number from order_lines l join orders o on o.id = l.order_id where l.workflow_id = w.id and o.paid_at is not null
         order by o.paid_at desc limit 1) as "orderNumber"
     from workflows w where w.user_id = ? order by w.created_at desc, w.id limit 200`,
  ).bind(id).all()).results;
  const invoices = (await db.prepare(
    `select holded_invoice_number as number, paid_at as "paidAt", status, total_minor as "totalMinor", currency, id as "orderId", number as "orderNumber"
       from orders where user_id = ? and holded_invoice_number is not null and paid_at is not null order by paid_at desc, number desc`,
  ).bind(id).all<{ paidAt: number } & Record<string, unknown>>()).results.map(({ paidAt, ...r }) => ({ ...r, date: madridDate(paidAt) }));
  const creditNotes = (await db.prepare(
    `select r.steps->'creditNote'->>'number' as number, r.id as "refundId", r.amount_minor as "amountMinor", coalesce(r.finished_at, r.created_at) as at,
       o.currency, o.id as "orderId", o.number as "orderNumber"
     from refunds r join orders o on o.id = r.order_id
     where o.user_id = ? and r.holded_credit_note_id is not null and r.steps->'creditNote'->>'number' is not null
     order by r.created_at desc, r.id`,
  ).bind(id).all()).results;
  const quotes = (await db.prepare(
    `select id, title, workflows, amount_minor as "amountMinor", currency, valid_until as "validUntil", created_at as "createdAt", accepted_order_id as "acceptedOrderId"
       from quotes where user_id = ? order by created_at desc, id`,
  ).bind(id).all()).results;

  const state = marketingState({ consentAt: u.consentAt, optedOutAt: u.optedOutAt }, paid.length > 0);
  return json(c, {
    user: { id: u.userId, email: u.email, name: u.name, company: u.company, createdAt: u.createdAt, lastSeenAt: u.lastSeenAt, adminNote: u.adminNote ?? '' },
    signIn: { providers, emailCode },
    billing: b,
    n8n: n8nRow ?? null,
    spend: spend ?? null,
    totals: { paid: moneyOf(paid), refunded: moneyOf(refunded) },
    holdedContacts,
    marketing: { state, canEmail: marketingEligible(state), consentAt: u.consentAt, consentVersion: u.consentVersion, optedOutAt: u.optedOutAt, lastSentAt: u.lastSentAt },
    // Email activity (batch 4, item 5): on, and since when (the time it was last turned on); off.
    emailActivity: { on: u.activityOn, since: u.activityOn ? u.activityAt : null },
    orders, workflows, invoices, creditNotes, quotes,
  });
}

/** PATCH /clients/:userId { note }: 200 { note } | 400 bad_request (not a string, or over 2000 characters) | 404. */
export async function saveClientNote(c: Context<AppEnv>): Promise<Response> {
  const body = await readJsonBody(c.req.raw, 16 * 1024);
  if (body === TOO_LARGE) return fail(c, 413, 'too_large');
  const note = (body as { note?: unknown } | null)?.note;
  if (typeof note !== 'string' || note.length > MAX_NOTE) return fail(c, 400, 'bad_request');
  const id = c.req.param('userId')!;
  const stored = note.trim() === '' ? null : note;
  const r = await c.env.DB.prepare('update users set admin_note = ? where id = ?').bind(stored, id).run();
  if (!r.meta.changes) return fail(c, 404, 'not_found');
  publishAdmin({ type: 'admin', change: 'client', userId: id });
  return json(c, { note: stored ?? '' });
}

/** POST /clients/:userId/opt-out: records an unsubscribe the person sent by email. 200 { changed } (idempotent) | 404. */
export async function recordClientOptOut(c: Context<AppEnv>): Promise<Response> {
  const id = c.req.param('userId')!;
  const u = await c.env.DB.prepare('select 1 as x from users where id = ?').bind(id).first();
  if (!u) return fail(c, 404, 'not_found');
  return json(c, { changed: await optOut(c.env.DB, id, Date.now()) });
}

const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 60);
const UNAVAILABLE = 'The document could not be loaded from Holded. Try again in a minute.';

async function pdfResponse(c: Context<AppEnv>, kind: 'invoice' | 'creditnote', docId: string, label: string): Promise<Response> {
  let pdf: Uint8Array;
  try {
    pdf = await holdedFor(c.env).pdf(kind, docId);
  } catch (err) {
    if (err instanceof HoldedError) console.error(`holded ${kind} pdf failed (${err.status})`);
    else if (!(err instanceof HttpError)) throw err;
    return fail(c, 503, 'unavailable', UNAVAILABLE);
  }
  return new Response(pdf as Uint8Array<ArrayBuffer>, {
    headers: {
      'content-type': 'application/pdf',
      'content-disposition': `attachment; filename="${kind === 'invoice' ? 'invoice' : 'credit-note'}-${safeName(label)}.pdf"`,
      'x-content-type-options': 'nosniff',
    },
  });
}

const stripPdf = (s: string): string | null => (s.endsWith('.pdf') ? s.slice(0, -4) : null);

/** GET /invoices/:orderId.pdf: the order's Holded invoice. 404 when the order has none. */
export async function adminInvoicePdf(c: Context<AppEnv>): Promise<Response> {
  const orderId = stripPdf(c.req.param('file')!);
  const o = orderId && await c.env.DB.prepare('select holded_invoice_id as "docId", holded_invoice_number as number from orders where id = ?').bind(orderId).first<{ docId: string | null; number: string | null }>();
  if (!o || !o.docId || !o.number) return fail(c, 404, 'not_found');
  return pdfResponse(c, 'invoice', o.docId, o.number);
}

/** GET /credit-notes/:refundId.pdf: the refund's Holded credit note. 404 when the refund has none. */
export async function adminCreditNotePdf(c: Context<AppEnv>): Promise<Response> {
  const refundId = stripPdf(c.req.param('file')!);
  const r = refundId && await c.env.DB.prepare("select holded_credit_note_id as \"docId\", steps->'creditNote'->>'number' as number from refunds where id = ?").bind(refundId).first<{ docId: string | null; number: string | null }>();
  if (!r || !r.docId || !r.number) return fail(c, 404, 'not_found');
  return pdfResponse(c, 'creditnote', r.docId, r.number);
}
