// Pure helpers for the pricing quote island (kept free of DOM so they can be unit-tested). Prices, sizes, delivery and the
// guarantee come from the settings passed in (plan 4): the API passes currentSettings(env), the browser the build's settings.
import { PRIVATE_NON_EU_RULE, SPANISH_VAT_PCT } from '../config/tax';
import { rangeText, type PublicSettings } from './settings';
import type { Currency } from './scanner/summary';

export type Size = 'S' | 'M' | 'L';
export const SIZES: Size[] = ['S', 'M', 'L'];
const ALL: Currency[] = ['USD', 'EUR', 'GBP'];

/** List prices by size and currency (whole units, ex. VAT), as the settings hold them. */
export type Prices = PublicSettings['prices'];

/** Currencies whose S, M and L prices are all set. USD is always first. */
export function availableCurrencies(prices: Prices): Currency[] {
  return ALL.filter((c) => SIZES.every((s) => prices[s][c] != null));
}

/** The currency to show: the preferred one if all its prices are set, otherwise USD. */
export function pickCurrency(preferred: Currency | null | undefined, prices: Prices): Currency {
  return preferred && availableCurrencies(prices).includes(preferred) ? preferred : 'USD';
}

/** "$1,690": en-US grouping, no decimals. */
export function formatPrice(amount: number, currency: Currency): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: 0, minimumFractionDigits: 0 }).format(amount);
}

/**
 * A monthly estimate made in USD list prices (the report's dollar view: the lead email's `{savingPerMonth}`), written in the
 * currency of the `size` price it stands next to. There are no exchange rates on the site: each currency's price is set in the
 * settings, so the estimate is converted at the rate those prices imply for that size (EUR price ÷ USD price). The estimate and
 * the price then share one currency, and their ratio (the payback) is the one the report shows in dollars. Whole units. USD, or
 * a size with no price in `currency`, gives the USD figure.
 */
export function estimateIn(usd: number, size: Size, currency: Currency, prices: Prices): string {
  const own = prices[size][currency];
  const base = prices[size].USD;
  if (currency === 'USD' || own == null || !base) return formatPrice(Math.round(usd), 'USD');
  return formatPrice(Math.round((usd * own) / base), currency);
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
export const privateGrossMinor = (size: Size, currency: Currency, prices: Prices): number => grossMinor(prices[size][currency] ?? prices[size].USD);

/** "Individuals: $240.79 incl. 21% VAT" for an amount in minor units; "Individuals in the EU: …" once non-EU individuals are not subject to Spanish VAT. */
export const privateLine = (minor: number, currency: Currency): string =>
  `${PRIVATE_NON_EU_RULE === 'not-subject' ? 'Individuals in the EU' : 'Individuals'}: ${formatMinor(minor, currency)} incl. ${SPANISH_VAT_PCT}% VAT`;

/** The price card's muted line for one size. */
export const privatePriceLine = (size: Size, currency: Currency, prices: Prices): string => privateLine(privateGrossMinor(size, currency, prices), currency);

/** The scan total's muted line: the gross of each priced line, summed (the same per-line rounding as the order). */
export const privateTotalLine = (listPrices: readonly number[], currency: Currency): string =>
  privateLine(listPrices.reduce((sum, p) => sum + grossMinor(p), 0), currency);

type SizeSettings = Pick<PublicSettings, 'sizeLimits' | 'delivery'>;
type GuaranteeSettings = Pick<PublicSettings, 'guarantee'>;

/** The AI-node range of each size from the size limits: "0–2", "3–6", "7–15" by default. */
export function sizeRanges(limits: PublicSettings['sizeLimits']): Record<Size, string> {
  return { S: rangeText({ min: 0, max: limits.S }), M: rangeText({ min: limits.S + 1, max: limits.M }), L: rangeText({ min: limits.M + 1, max: limits.L }) };
}

/** Copy from board Concept-6-Combined (renderVals: fits, scope), plus the delivery time. */
export function sizeCopy(s: SizeSettings): Record<Size, { range: string; fits: string; scope: string; delivery: string }> {
  const r = sizeRanges(s.sizeLimits);
  const days = (size: Size) => `${rangeText(s.delivery[size])} working days`;
  return {
    S: { range: `${r.S} AI nodes`, fits: 'S fits one AI step that costs more than it should.', scope: `${r.S} AI nodes · 1 workflow`, delivery: days('S') },
    M: {
      range: `${r.M} AI nodes`,
      fits: 'M fits an AI Agent with tools, or a chain of AI steps. If your workflow has an agent with tools, this is most likely your size.',
      scope: `${r.M} AI nodes · 1 workflow`,
      delivery: days('M'),
    },
    L: { range: `${r.L} AI nodes`, fits: 'L fits several agents or connected workflows.', scope: `${r.L} AI nodes`, delivery: days('L') },
  };
}

/** "5 working days for S, 10 for M and 14–21 for L" (FAQ and llms.txt). */
export function deliveryLine(s: Pick<PublicSettings, 'delivery'>): string {
  return `${rangeText(s.delivery.S)} working days for S, ${rangeText(s.delivery.M)} for M and ${rangeText(s.delivery.L)} for L`;
}

/** "S", "S and M", "S, M and L". */
export const sizeList = (sizes: readonly Size[]): string => (sizes.length <= 2 ? sizes.join(' and ') : `${sizes.slice(0, -1).join(', ')} and ${sizes.at(-1)}`);

/** The sizes the payback guarantee covers (a minimum spend is set): S and M by default. */
export const guaranteedSizes = (s: GuaranteeSettings): Size[] => SIZES.filter((size) => s.guarantee.minSpend[size] != null);

/** Whether the payback guarantee covers this size (S and M by default). */
export const hasGuarantee = (size: string | null | undefined, s: GuaranteeSettings): boolean =>
  (size === 'S' || size === 'M' || size === 'L') && s.guarantee.minSpend[size] != null;

/** The monthly model spend (in USD, or the same number in EUR or GBP) the guarantee needs for this size; null when the size has none. */
export const guaranteeMinSpend = (size: string | null | undefined, s: GuaranteeSettings): number | null =>
  size === 'S' || size === 'M' || size === 'L' ? s.guarantee.minSpend[size] : null;

/**
 * Whether the guarantee applies, from a dollar estimate: the size has one and the estimated monthly model spend
 * (the "before" figure, a lower bound of total spend) is at or above its threshold. No estimate (null): not shown as covered.
 */
export function guaranteeCovered(size: string | null | undefined, monthlySpendUsd: number | null, s: GuaranteeSettings): boolean {
  const min = guaranteeMinSpend(size, s);
  return min !== null && monthlySpendUsd !== null && Math.round(monthlySpendUsd) >= min;
}

/** The sizes without a guarantee (no minimum spend): L by default. */
export const unguaranteedSizes = (s: GuaranteeSettings): Size[] => SIZES.filter((size) => s.guarantee.minSpend[size] == null);

/** "L has no payback guarantee." ("S and L have no payback guarantee."); empty when every size has one. */
export function withoutGuaranteeLine(s: GuaranteeSettings): string {
  const none = unguaranteedSizes(s);
  return none.length ? `${sizeList(none)} ${none.length === 1 ? 'has' : 'have'} no payback guarantee.` : '';
}

/**
 * "$300 or more a month on models for S, or $1,000 or more for M (or the same in EUR or GBP)": the spend each covered size needs.
 * `label` names a size in the sentence ("S", "an S fix"). Empty when no size has a guarantee.
 */
export function guaranteeSpendLine(s: GuaranteeSettings, label: (size: Size) => string = (size) => size): string {
  const covered = guaranteedSizes(s);
  if (!covered.length) return '';
  const parts = covered.map((size, i) => `${formatPrice(s.guarantee.minSpend[size] ?? 0, 'USD')} or more ${i === 0 ? 'a month on models ' : ''}for ${label(size)}`);
  return `${parts.join(', or ')} (or the same in EUR or GBP)`;
}

/** "16+ AI nodes in one workflow, or more than 10 workflows at once": where a custom quote starts. */
export const customSizeLine = (s: Pick<PublicSettings, 'sizeLimits'>): string =>
  `${s.sizeLimits.L + 1}+ AI nodes in one workflow, or more than ${s.sizeLimits.workflows} workflows at once`;

/** "90-day payback guarantee if you spend $1,000+ a month on models" for a covered size, in the visitor's currency; null otherwise. */
export function guaranteeIfLine(size: string | null | undefined, currency: Currency, s: GuaranteeSettings): string | null {
  const min = guaranteeMinSpend(size, s);
  return min === null ? null : `${s.guarantee.days}-day payback guarantee if you spend ${formatPrice(min, currency)}+ a month on models`;
}

/** The short label next to a price in the scan result: "90-day guarantee from $1,000/mo"; null for a size without one. */
export function guaranteeFromLabel(size: string | null | undefined, currency: Currency, s: GuaranteeSettings): string | null {
  const min = guaranteeMinSpend(size, s);
  return min === null ? null : `${s.guarantee.days}-day guarantee from ${formatPrice(min, currency)}/mo`;
}

/** The guarantee in one wording for the price card, the scan result and the other short mentions. */
export interface GuaranteeCopy {
  title: string;
  /** The covered item on the report's fix card and on an order line that carries the guarantee. */
  label: string;
  /** The promise itself, the first sentence of `body` (the order dialog shows it under the lines). */
  refund: string;
  body: string;
  /** The scan result footnote: the same conditions, without the sentence about the sizes it does not cover. */
  condition: string;
  /** The sizes without a guarantee ("No payback guarantee on L."); empty when every size has one. */
  none: string;
}

export function guaranteeCopy(s: GuaranteeSettings): GuaranteeCopy {
  const days = s.guarantee.days;
  const covered = guaranteedSizes(s);
  const uncovered = SIZES.filter((size) => !covered.includes(size));
  const spend = (size: Size) => `${formatPrice(s.guarantee.minSpend[size] ?? 0, 'USD')}+`;
  const refund = `If the fix doesn’t save its price in ${days} days, we refund it.`;
  const condition = covered.length
    ? `It applies when you spend ${covered.map((size, i) => (i === 0 ? `${spend(size)} a month on models for ${size}` : `${spend(size)} for ${size}`)).join(', or ')} (or the same in EUR or GBP).`
    : '';
  const without = uncovered.length ? `${sizeList(uncovered)} ${uncovered.length === 1 ? 'has' : 'have'} no payback guarantee.` : '';
  return {
    title: covered.length ? `${days}-day payback guarantee on ${sizeList(covered)}.` : 'No payback guarantee.',
    label: `${days}-day payback guarantee`,
    refund,
    body: [refund, condition, without].filter(Boolean).join(' '),
    condition,
    none: uncovered.length ? `No payback guarantee on ${sizeList(uncovered)}.` : '',
  };
}
