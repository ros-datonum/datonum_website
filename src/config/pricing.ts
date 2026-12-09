// One-time prices, ex. VAT. EUR and GBP are unset until confirmed.
export const PRICES: Record<'S' | 'M' | 'L', { USD: number; EUR: number | null; GBP: number | null }> = {
  S: { USD: 199, EUR: null, GBP: null },
  M: { USD: 690, EUR: null, GBP: null },
  L: { USD: 1690, EUR: null, GBP: null },
};

// Volume discount by number of priced workflows.
export const DISCOUNTS = [{ from: 3, pct: 10 }, { from: 5, pct: 15 }];
// Set to true once Ros confirms DISCOUNTS. While false the scan shows the discount as
// "[−10%, to confirm]" and `npm run prelaunch` fails.
export const DISCOUNTS_CONFIRMED = false;

// AI size points vs plain AI nodes — owner decision, see PRODUCT.md Open decisions.
// The copy says "0–2 / 3–6 / 7–15 AI nodes", but the scanner sizes a workflow by size points
// (each root AI node + its models + its memory + 1 for a tool set). `npm run prelaunch` fails
// while this is false.
export const SIZE_UNIT_CONFIRMED = false;
