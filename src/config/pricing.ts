// One-time prices, ex. VAT. EUR and GBP are unset until confirmed.
// Sizes count AI nodes: each AI step, its model, its memory, and one for its tool set
// (S 0–2, M 3–6, L 7–15, custom above). The scanner computes it as `sizePoints`.
export const PRICES: Record<'S' | 'M' | 'L', { USD: number; EUR: number | null; GBP: number | null }> = {
  S: { USD: 199, EUR: null, GBP: null },
  M: { USD: 690, EUR: null, GBP: null },
  L: { USD: 1690, EUR: null, GBP: null },
};

// Volume discount by number of priced workflows: 3–4 workflows −10%, 5+ −15%.
export const DISCOUNTS = [{ from: 3, pct: 10 }, { from: 5, pct: 15 }];
// While false, the scan shows the discount as "[−10%, to confirm]" and `npm run prelaunch` fails.
export const DISCOUNTS_CONFIRMED = true;
