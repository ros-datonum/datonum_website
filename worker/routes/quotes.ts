// Quotes API (plan 3, Task 13), mounted at /api/quotes behind requireFeature('orders'). Owner only.
//   POST /api/quotes/:id/accept { acceptTerms: true, withdrawalConsent?, marketingOptOut?, termsVersion? }  -> 201 { orderId } (a pending_payment order priced at
//        the quote; the browser then calls POST /api/orders/:id/checkout). The price is never read from the body: any other field
//        is ignored. Plan 3b: a private person's billing row needs withdrawalConsent = WITHDRAWAL_CONSENT.version (stored on the
//        order); a business's is ignored. Plan 4, F-r2: termsVersion is the site build's SITE_SETTINGS.termsVersion; 409
//        terms_changed when it is not the live one (worker/lib/settings.ts checkTermsVersion).
// Errors: 400 terms_required | withdrawal_consent_required | country_not_served, 404 not_found (not yours, or no owner), 409 quote_accepted |
// billing_required | terms_changed, 410 quote_expired, 413 too_large, 503 unavailable | vies_unavailable (QA44: VIES did not answer for an EU VAT
// number; no order).
import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { fail, json } from '../lib/http';
import { readJsonBody, TOO_LARGE } from '../lib/jsonBody';
import { acceptQuote } from '../lib/quotes';
import { requireUser } from '../lib/session';

export const quotes = new Hono<AppEnv>();

/** The body is two small fields. */
const MAX_BODY = 4 * 1024;

quotes.post('/:id/accept', requireUser(), async (c) => {
  const b = await readJsonBody(c.req.raw, MAX_BODY);
  if (b === TOO_LARGE) return fail(c, 413, 'too_large');
  if (!b || typeof b !== 'object' || (b as Record<string, unknown>).acceptTerms !== true) return fail(c, 400, 'terms_required');
  const r = b as Record<string, unknown>;
  // `marketingOptOut: true`: the accept step's "Don't email me tips and offers" (plan 4, Task 11), as on POST /api/orders.
  return json(c, await acceptQuote(c.env, c.get('user')!.id, c.req.param('id'), r.withdrawalConsent, r.marketingOptOut === true, r.termsVersion), 201);
});
