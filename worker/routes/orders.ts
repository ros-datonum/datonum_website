// Orders API (plan 3, Task 5), mounted behind requireFeature('orders'). Owner only; the browser never sends a price.
//   POST /api/orders/quote { workflowIds, currency, statedMonthlySpend? }               -> ServerQuote (never calls VIES)
//   POST /api/orders { workflowIds, currency, statedMonthlySpend?, acceptTerms: true } -> 201 { orderId } in pending_payment
// `currency` must be the billing row's (QA19). Any other body field (price, amount, guarantee…) is ignored.
// Errors: 400 bad_request | bad_currency | currency_mismatch | not_orderable |
// terms_required, 404 not_found (a workflow that is not the caller's), 409 billing_required, 413 too_large (over 16 KiB).
// Payment (Task 6) adds the checkout and the order reads.
import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { fail, json } from '../lib/http';
import { readLimited } from '../lib/facts';
import { createOrder } from '../lib/orders';
import { parseQuoteInput, serverQuote } from '../lib/pricing';
import { requireUser } from '../lib/session';

export const orders = new Hono<AppEnv>();

/** Bodies are a few ids and two numbers. */
const MAX_BODY = 16 * 1024;

const TOO_LARGE = Symbol('too_large');

/** The parsed body; `too_large` past MAX_BODY whatever Content-Length says (the read stops there); null when not JSON. */
async function body(req: Request): Promise<unknown> {
  const text = await readLimited(req, MAX_BODY);
  if (text === null) return TOO_LARGE;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// One request per change in the order dialog; QuoteError answers its own status through app.onError.
orders.post('/quote', requireUser(), async (c) => {
  const b = await body(c.req.raw);
  if (b === TOO_LARGE) return fail(c, 413, 'too_large');
  const input = parseQuoteInput(b);
  return json(c, await serverQuote(c.env, c.get('user')!.id, input));
});

orders.post('/', requireUser(), async (c) => {
  const b = await body(c.req.raw);
  if (b === TOO_LARGE) return fail(c, 413, 'too_large');
  if (!b || typeof b !== 'object' || (b as Record<string, unknown>).acceptTerms !== true) return fail(c, 400, 'terms_required');
  const input = parseQuoteInput(b);
  return json(c, await createOrder(c.env, c.get('user')!.id, input), 201);
});
