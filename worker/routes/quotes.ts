// Quotes API (plan 3, Task 13), mounted at /api/quotes behind requireFeature('orders'). Owner only.
//   POST /api/quotes/:id/accept  -> 201 { orderId } (a pending_payment order priced at the quote; the browser then calls
//        POST /api/orders/:id/checkout). Any body is ignored: the browser never sends a price.
// Errors: 404 not_found (not yours, or no owner), 409 quote_accepted | billing_required, 410 quote_expired, 503 unavailable |
// vies_unavailable (QA44: VIES did not answer for an EU VAT number; no order).
import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { json } from '../lib/http';
import { acceptQuote } from '../lib/quotes';
import { requireUser } from '../lib/session';

export const quotes = new Hono<AppEnv>();

quotes.post('/:id/accept', requireUser(), async (c) => json(c, await acceptQuote(c.env, c.get('user')!.id, c.req.param('id')), 201));
