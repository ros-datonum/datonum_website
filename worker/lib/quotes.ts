// Custom quotes (plan 3, Task 13). The admin prices a custom-size fix and creates the quote for an email (POST /api/admin/quotes,
// worker/routes/admin.ts; email 9 goes with it). The owner accepts it (POST /api/quotes/:id/accept, worker/routes/quotes.ts): one
// order with one `custom` line priced exactly at the quote, in the quote's currency (QA19), taxed by the billing treatment, written by
// the same insertOrder as a normal order; the browser then calls the normal checkout. The browser never sends a price.
import type { Env } from '../env';
import { optOut } from './marketing';
import { publish, publishAdmin } from './bus';
import { recordEvent } from './facts';
import { HttpError } from './http';
import { randomId } from './ids';
import { ensureVies, insertOrder, withdrawalConsentFor } from './orders';
import { currentSettings } from './settings';
import { loadBilling, refuseBlockedCountry, type BillingRow } from './pricing';
import { taxForLines, taxTreatment } from './tax';
import { madridDate } from './workdays';

export type QuoteRow = {
  id: string; userId: string | null; title: string; workflows: number | null; aiNodes: number | null; amountMinor: number;
  currency: 'USD' | 'EUR' | 'GBP'; deliveryDays: number | null; validUntil: string; createdAt: number; acceptedOrderId: string | null;
};
export const QUOTE_COLUMNS =
  'id, user_id as "userId", title, workflows, ai_nodes as "aiNodes", amount_minor as "amountMinor", currency, delivery_days as "deliveryDays", ' +
  'valid_until as "validUntil", created_at as "createdAt", accepted_order_id as "acceptedOrderId"';

/** P44: a quote is valid through the whole of its `valid_until` day (Madrid). */
export const quoteExpired = (q: Pick<QuoteRow, 'validUntil'>, now = Date.now()): boolean => madridDate(now) > q.validUntil;

/**
 * QB16: what the account pays for a quote of `amountMinor` with its billing row as it is now: the amount plus the per-line tax
 * (taxTreatment, taxForLines: the same as acceptQuote charges), and the treatment's rate. Null without a billing row.
 */
export function quoteGross(billing: BillingRow | null, amountMinor: number): { grossMinor: number; vatPct: number } | null {
  if (!billing) return null;
  const { ratePct } = taxTreatment({ kind: billing.kind, country: billing.country, vatId: billing.vatId, viesValid: billing.viesValid });
  return { grossMinor: amountMinor + taxForLines([amountMinor], ratePct).total, vatPct: ratePct };
}

function check(q: QuoteRow | null, userId: string): QuoteRow {
  // Owner only: another account's quote, and one whose account is gone (user_id null), are not found.
  if (!q || q.userId !== userId) throw new HttpError(404, 'not_found');
  if (q.acceptedOrderId) throw new HttpError(409, 'quote_accepted');
  if (quoteExpired(q)) throw new HttpError(410, 'quote_expired');
  return q;
}

/**
 * Accepts the owner's quote: a private person's consent to start at once (`withdrawalConsent`, plan 3b, as in createOrder), then
 * VIES (same rule as createOrder, before the transaction), then one transaction with the quote row
 * locked `for update` that re-checks it, writes the order, sets `accepted_order_id` and records `custom_quote_accepted`. Two accepts
 * at once leave one order and one 409 `quote_accepted`. Throws HttpError 404 | 409 `quote_accepted` | 409 `billing_required` | 410
 * `quote_expired` | 400 `withdrawal_consent_required` | 400 `country_not_served`. Publishes after commit: the order and `quotes accepted` to the owner, `quote_accepted` to the admins.
 */
/**
 * `marketingOptOut`: the accept step's "Don't email me tips and offers" box (plan 4); recorded in the order's transaction.
 * `termsVersion`: the Terms version the Orders page showed (F-r2); another live version is HttpError 409 `terms_changed`, no order.
 */
export async function acceptQuote(env: Env, userId: string, quoteId: string, withdrawalConsent?: unknown, marketingOptOut = false, termsVersion?: unknown): Promise<{ orderId: string }> {
  check(await env.DB.prepare(`select ${QUOTE_COLUMNS} from quotes where id = ? and user_id = ?`).bind(quoteId, userId).first<QuoteRow>(), userId);
  let billing = await loadBilling(env.DB, userId);
  if (!billing) throw new HttpError(409, 'billing_required');
  refuseBlockedCountry(billing);
  withdrawalConsentFor(billing, withdrawalConsent);
  billing = await ensureVies(env, userId, billing);
  // The row frozen on the order is the one ensureVies returns (read again after a VIES check): its kind decides the consent.
  const withdrawalConsentVersion = withdrawalConsentFor(billing, withdrawalConsent);
  // The terms frozen on the order (plan 4): the live settings at acceptance.
  const settings = await currentSettings(env);
  const orderId = randomId();
  await env.DB.tx(async (db) => {
    const q = check(await db.prepare(`select ${QUOTE_COLUMNS} from quotes where id = ? and user_id = ? for update`).bind(quoteId, userId).first<QuoteRow>(), userId);
    const tax = taxTreatment({ kind: billing!.kind, country: billing!.country, vatId: billing!.vatId, viesValid: billing!.viesValid });
    const { perLine, total: taxMinor } = taxForLines([q.amountMinor], tax.ratePct);
    await insertOrder(db, {
      orderId, userId, currency: q.currency, billing: billing!, quoteId: q.id, withdrawalConsentVersion, settings, seenTermsVersion: termsVersion,
      quote: {
        lines: [{
          workflowId: null, kind: 'custom', name: q.title, size: 'custom', unitMinor: q.amountMinor, amountMinor: q.amountMinor, taxMinor: perLine[0]!,
          guarantee: { minMinor: null, offered: false, basis: null, monthlyMinor: null },
          // The quote's delivery days, as before (T2-r2); none on the quote: dueDays() falls back as it did.
          delivery: q.deliveryDays ? { min: q.deliveryDays, max: q.deliveryDays } : null,
        }],
        subtotalMinor: q.amountMinor, netMinor: q.amountMinor, tax, taxMinor, totalMinor: q.amountMinor + taxMinor,
      },
    });
    await db.prepare('update quotes set accepted_order_id = ? where id = ?').bind(orderId, q.id).run();
    await recordEvent(env, { kind: 'custom_quote_accepted', userId, orderId, props: { quoteId: q.id, orderId, netMinor: q.amountMinor, currency: q.currency } }, db);
    if (marketingOptOut) await optOut(db, userId, Date.now());
  });
  publish(userId, { type: 'order', orderId, status: 'pending_payment', change: 'status' });
  publish(userId, { type: 'quotes', change: 'accepted' });
  publishAdmin({ type: 'admin', change: 'quote_accepted', orderId });
  return { orderId };
}
