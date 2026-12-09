// One-time prices, ex. VAT. EUR and GBP are unset until confirmed.
export const PRICES: Record<'S' | 'M' | 'L', { USD: number; EUR: number | null; GBP: number | null }> = {
  S: { USD: 199, EUR: null, GBP: null },
  M: { USD: 690, EUR: null, GBP: null },
  L: { USD: 1690, EUR: null, GBP: null },
};

// Volume discount by number of priced workflows.
export const DISCOUNTS = [{ from: 3, pct: 10 }, { from: 5, pct: 15 }]; // not confirmed
