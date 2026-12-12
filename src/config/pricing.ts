// One-time prices, ex. VAT. EUR and GBP set by the owner on 9 Dec 2026: whole numbers near the
// ECB rate of that day (1 EUR = 1.0880 USD, 1 GBP ≈ 1.299 USD).
// Sizes count AI nodes: each AI step, its model, its memory, and one for its tool set
// (S 0–2, M 3–6, L 7–15, custom above). The scanner computes it as `sizePoints`.
export const PRICES: Record<'S' | 'M' | 'L', { USD: number; EUR: number | null; GBP: number | null }> = {
  S: { USD: 199, EUR: 179, GBP: 149 },
  M: { USD: 690, EUR: 639, GBP: 529 },
  L: { USD: 1690, EUR: 1549, GBP: 1299 },
};

// Volume discount by number of priced workflows: 3–4 workflows −10%, 5+ −15%.
export const DISCOUNTS = [{ from: 3, pct: 10 }, { from: 5, pct: 15 }];
// Confirmed by the owner on 9 Dec 2026. Set to false to show "to confirm" in the scan again.
export const DISCOUNTS_CONFIRMED = true;

// Delivery in working days, counted from the day we have the client's past inputs (owner, 9 Dec 2026).
export const DELIVERY_DAYS: Record<'S' | 'M' | 'L', string> = { S: '5', M: '10', L: '14–21' };

// 90-day payback guarantee (owner, 9 Dec 2026): S and M only, when the monthly model spend at the
// time of the order is at least this many USD (or the same in EUR or GBP). L has no guarantee.
// Terms of Service §9 has the full conditions.
export const GUARANTEE_MIN_SPEND: Record<'S' | 'M' | 'L', number | null> = { S: 300, M: 1000, L: null };

// Refunds (plan 3, R9): the copy promises the money back "within 5 working days" (board "[5]"). Stripe refunds at once on our
// side; the rest is the card network.
export const REFUND_DAYS = 5;
