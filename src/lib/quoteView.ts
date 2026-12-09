// Pure helpers for the pricing quote island (kept free of DOM so they can be unit-tested).
import { PRICES } from '../config/pricing';
import type { Currency } from './scanner/summary';

export type Size = 'S' | 'M' | 'L';
export const SIZES: Size[] = ['S', 'M', 'L'];
const ALL: Currency[] = ['USD', 'EUR', 'GBP'];

/** Currencies whose S, M and L prices are all set. USD is always first. */
export function availableCurrencies(prices = PRICES): Currency[] {
  return ALL.filter((c) => SIZES.every((s) => prices[s][c] != null));
}

/** The currency to show: the preferred one if all its prices are set, otherwise USD. */
export function pickCurrency(preferred: Currency | null | undefined, prices = PRICES): Currency {
  return preferred && availableCurrencies(prices).includes(preferred) ? preferred : 'USD';
}

/** "$1,690": en-US grouping, no decimals. */
export function formatPrice(amount: number, currency: Currency): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: 0, minimumFractionDigits: 0 }).format(amount);
}

/** Copy from board Concept-6-Combined (renderVals: fits, scope). */
export const SIZE_COPY: Record<Size, { range: string; fits: string; scope: string }> = {
  S: { range: '0–2 AI nodes', fits: 'S fits one AI step that costs more than it should.', scope: '0–2 AI nodes · 1 workflow' },
  M: {
    range: '3–6 AI nodes',
    fits: 'M fits an AI Agent with tools, or a chain of AI steps. If your workflow has an agent with tools, this is most likely your size.',
    scope: '3–6 AI nodes · 1 workflow',
  },
  L: { range: '7–15 AI nodes', fits: 'L fits several agents or connected workflows.', scope: '7–15 AI nodes · up to [n] connected workflows' },
};
