// Pure helpers for the pricing quote island (kept free of DOM so they can be unit-tested).
import { DELIVERY_DAYS, GUARANTEE_MIN_SPEND, PRICES } from '../config/pricing';
import { PRIVATE_NON_EU_RULE, SPANISH_VAT_PCT } from '../config/tax';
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

/**
 * An order, invoice or email amount in minor units (cents/pence): whole amounts as formatPrice ("$690"), otherwise two
 * decimals ("$179.10"). Every order amount goes through this; formatPrice stays for list prices (P23).
 */
export function formatMinor(minor: number, currency: Currency): string {
  if (minor % 100 === 0) return formatPrice(minor / 100, currency);
  return new Intl.NumberFormat('en-US', { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(minor / 100);
}

/** A major-unit amount (a list price, a monthly spend) in minor units, as an integer. */
export const toMinor = (major: number): number => Math.round(major * 100);

/** A list price plus Spanish VAT, in minor units: rounded per line, as taxForLines does for one line. */
const grossMinor = (major: number): number => toMinor(major) + Math.round((toMinor(major) * SPANISH_VAT_PCT) / 100);

/** What an individual pays for one workflow of this size, VAT included, in minor units. */
export const privateGrossMinor = (size: Size, currency: Currency): number => grossMinor(PRICES[size][currency] ?? PRICES[size].USD);

/** "Individuals: $240.79 incl. 21% VAT" for an amount in minor units; "Individuals in the EU: …" once non-EU individuals are not subject to Spanish VAT. */
export const privateLine = (minor: number, currency: Currency): string =>
  `${PRIVATE_NON_EU_RULE === 'not-subject' ? 'Individuals in the EU' : 'Individuals'}: ${formatMinor(minor, currency)} incl. ${SPANISH_VAT_PCT}% VAT`;

/** The price card's muted line for one size. */
export const privatePriceLine = (size: Size, currency: Currency): string => privateLine(privateGrossMinor(size, currency), currency);

/** The scan total's muted line: the gross of each priced line, summed (the same per-line rounding as the order). */
export const privateTotalLine = (listPrices: readonly number[], currency: Currency): string =>
  privateLine(listPrices.reduce((sum, p) => sum + grossMinor(p), 0), currency);

/** Copy from board Concept-6-Combined (renderVals: fits, scope), plus the delivery time. */
export const SIZE_COPY: Record<Size, { range: string; fits: string; scope: string; delivery: string }> = {
  S: { range: '0–2 AI nodes', fits: 'S fits one AI step that costs more than it should.', scope: '0–2 AI nodes · 1 workflow', delivery: `${DELIVERY_DAYS.S} working days` },
  M: {
    range: '3–6 AI nodes',
    fits: 'M fits an AI Agent with tools, or a chain of AI steps. If your workflow has an agent with tools, this is most likely your size.',
    scope: '3–6 AI nodes · 1 workflow',
    delivery: `${DELIVERY_DAYS.M} working days`,
  },
  L: { range: '7–15 AI nodes', fits: 'L fits several agents or connected workflows.', scope: '7–15 AI nodes', delivery: `${DELIVERY_DAYS.L} working days` },
};

/** "5 working days for S, 10 for M and 14–21 for L" (FAQ and llms.txt). */
export const DELIVERY_LINE = `${DELIVERY_DAYS.S} working days for S, ${DELIVERY_DAYS.M} for M and ${DELIVERY_DAYS.L} for L`;

/** Sizes the 90-day payback guarantee covers (S and M). */
export const hasGuarantee = (size: string | null | undefined): boolean =>
  (size === 'S' || size === 'M' || size === 'L') && GUARANTEE_MIN_SPEND[size] != null;

/** The monthly model spend (in USD, or the same number in EUR or GBP) the guarantee needs for this size; null when the size has none. */
export const guaranteeMinSpend = (size: string | null | undefined): number | null =>
  size === 'S' || size === 'M' || size === 'L' ? GUARANTEE_MIN_SPEND[size] : null;

/**
 * Whether the guarantee applies, from a dollar estimate: the size has one and the estimated monthly model spend
 * (the "before" figure, a lower bound of total spend) is at or above its threshold. No estimate (null): not shown as covered.
 */
export function guaranteeCovered(size: string | null | undefined, monthlySpendUsd: number | null): boolean {
  const min = guaranteeMinSpend(size);
  return min !== null && monthlySpendUsd !== null && Math.round(monthlySpendUsd) >= min;
}

/** "90-day payback guarantee if you spend $1,000+ a month on models" for S and M, in the visitor's currency; null for L. */
export function guaranteeIfLine(size: string | null | undefined, currency: Currency): string | null {
  const min = guaranteeMinSpend(size);
  return min === null ? null : `90-day payback guarantee if you spend ${formatPrice(min, currency)}+ a month on models`;
}

/** The short label next to a price in the scan result: "90-day guarantee from $1,000/mo"; null for L. */
export function guaranteeFromLabel(size: string | null | undefined, currency: Currency): string | null {
  const min = guaranteeMinSpend(size);
  return min === null ? null : `90-day guarantee from ${formatPrice(min, currency)}/mo`;
}

const spend = (s: Size) => `${formatPrice(GUARANTEE_MIN_SPEND[s] ?? 0, 'USD')}+`;
const REFUND = 'If the fix doesn’t save its price in 90 days, we refund it.';
/** The guarantee in one wording for the price card, the scan result and the other short mentions. */
export const GUARANTEE = {
  title: '90-day payback guarantee on S and M.',
  /** The covered item on the report's fix card and on an order line that carries the guarantee. */
  label: '90-day payback guarantee',
  /** The promise itself, the first sentence of `body` (the order dialog shows it under the lines). */
  refund: REFUND,
  body: `${REFUND} It applies when you spend ${spend('S')} a month on models for S, or ${spend('M')} for M (or the same in EUR or GBP). L has no payback guarantee.`,
  /** The scan result footnote: the same conditions, without the L sentence. */
  condition: `It applies when you spend ${spend('S')} a month on models for S, or ${spend('M')} for M (or the same in EUR or GBP).`,
  none: 'No payback guarantee on L.',
};
