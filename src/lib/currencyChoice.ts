// The visitor's currency, shared by everything that shows a price: the pricing quote card, the
// step prices (src/scripts/prices.ts) and the scan result. Browser only.
// Order: the switch on the price card (remembered in localStorage 'currency'), else the country
// from /api/geo (not remembered), else USD. A currency is used only when all its prices are set.
// The current value lives on <html data-currency>, so every island reads the same one; a change
// fires CURRENCY_EVENT on window with the currency as `detail`. An inline script in Base.astro
// puts a stored choice there before paint, so the first render is already in that currency.
import { currencyFor } from './currency';
import { availableCurrencies, pickCurrency as pick } from './quoteView';
import { DEFAULT_SETTINGS } from './settings';
import type { Currency } from './scanner/summary';

/** The list prices the browser offers currencies from: the build's settings (plan 4, Task 4 swaps in SITE_SETTINGS). */
const PRICES = DEFAULT_SETTINGS.prices;
const pickCurrency = (c: Currency | null | undefined): Currency => pick(c, PRICES);

export const STORE_KEY = 'currency';
export const CURRENCY_EVENT = 'datonum:currency';

const isCurrency = (v: unknown): v is Currency => v === 'USD' || v === 'EUR' || v === 'GBP';

export function storedCurrency(): Currency | null {
  try {
    const v = localStorage.getItem(STORE_KEY);
    return isCurrency(v) ? v : null;
  } catch {
    return null;
  }
}

export function currentCurrency(): Currency {
  const v = document.documentElement.dataset.currency;
  return pickCurrency(isCurrency(v) ? v : storedCurrency());
}

function apply(c: Currency): void {
  const next = pickCurrency(c);
  if (document.documentElement.dataset.currency === next) return;
  document.documentElement.dataset.currency = next;
  window.dispatchEvent(new CustomEvent<Currency>(CURRENCY_EVENT, { detail: next }));
}

/** The visitor picked a currency: use it everywhere and remember it. */
export function chooseCurrency(c: Currency): void {
  try {
    localStorage.setItem(STORE_KEY, pickCurrency(c));
  } catch {
    /* storage unavailable: the choice lasts for this page view */
  }
  apply(c);
}

export function onCurrencyChange(fn: (c: Currency) => void): void {
  window.addEventListener(CURRENCY_EVENT, (e) => fn((e as CustomEvent<Currency>).detail));
}

let geo: Promise<void> | null = null;

/**
 * Sets the starting currency once per page: the stored choice, or else the one for the visitor's
 * country. Safe to call from every island; /api/geo is asked at most once.
 */
export function initCurrency(): Promise<void> {
  if (geo) return geo;
  const stored = storedCurrency();
  if (stored) apply(stored);
  if (stored || availableCurrencies(PRICES).length < 2) return (geo = Promise.resolve());
  geo = (async () => {
    try {
      const res = await fetch('/api/geo', { headers: { accept: 'application/json' } });
      if (!res.ok) return;
      const { country } = (await res.json()) as { country?: unknown };
      // A choice made while /api/geo was answering wins.
      if (typeof country === 'string' && !storedCurrency()) apply(currencyFor(country));
    } catch {
      /* geo unreachable: stay on USD */
    }
  })();
  return geo;
}
