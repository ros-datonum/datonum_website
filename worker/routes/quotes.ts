// Quotes API (plan 3, Task 13), mounted at /api/quotes behind requireFeature('orders'). Owner only.
//   POST /api/quotes/:id/accept { acceptTerms: true, withdrawalConsent? }  -> 201 { orderId } (a pending_payment order priced at
//        the quote; the browser then calls POST /api/orders/:id/checkout). The price is never read from the body: any other field
//        is ignored. Plan 3b: a private person's billing row needs withdrawalConsent = WITHDRAWAL_CONSENT.version (stored on the
//        order); a business's is ignored.
// Errors: 400 terms_required | withdrawal_consent_required, 404 not_found (not yours, or no owner), 409 quote_accepted |
// billing_required, 410 quote_expired, 413 too_large, 503 unavailable | vies_unavailable (QA44: VIES did not answer for an EU VAT
// number; no order).
import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { readLimited } from '../lib/facts';
import { fail, json } from '../lib/http';
import { acceptQuote } from '../lib/quotes';
import { requireUser } from '../lib/session';

export const quotes = new Hono<AppEnv>();

/** The body is two small fields. */
const MAX_BODY = 4 * 1024;

quotes.post('/:id/accept', requireUser(), async (c) => {
  const text = await readLimited(c.req.raw, MAX_BODY);
  if (text === null) return fail(c, 413, 'too_large');
  let b: unknown = null;
  try {
    b = text ? JSON.parse(text) : null;
  } catch {
    b = null;
  }
  if (!b || typeof b !== 'object' || (b as Record<string, unknown>).acceptTerms !== true) return fail(c, 400, 'terms_required');
  const withdrawalConsent = (b as Record<string, unknown>).withdrawalConsent;
  return json(c, await acceptQuote(c.env, c.get('user')!.id, c.req.param('id'), withdrawalConsent), 201);
});
