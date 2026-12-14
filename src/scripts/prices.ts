// Static prices outside the islands (the step cards, the scan heading): every
// [data-price-size="S|M|L"] element and every [data-price-zero] ("$0") is rendered in USD by the
// server and follows the visitor's currency here (src/lib/currencyChoice.ts). A stored EUR or GBP
// is on <html data-currency> before paint (Base.astro), and base.css hides [data-price-pending]
// until this has rewritten it, so the USD amount never flashes.
import { currentCurrency, initCurrency, onCurrencyChange } from '../lib/currencyChoice';
import { formatPrice, type Size } from '../lib/quoteView';
import { DEFAULT_SETTINGS } from '../lib/settings';

/** Prices and the guarantee's spends (plan 4: the build's settings; Task 4 swaps in SITE_SETTINGS). */
const { prices: PRICES, guarantee: { minSpend: GUARANTEE_MIN_SPEND } } = DEFAULT_SETTINGS;
import type { Currency } from '../lib/scanner/summary';

function set(el: HTMLElement, text: string): void {
  if (el.textContent !== text) el.textContent = text;
  el.removeAttribute('data-price-pending');
}

function sync(c: Currency): void {
  document.querySelectorAll<HTMLElement>('[data-price-size]').forEach((el) => {
    const size = el.dataset.priceSize as Size;
    if (!PRICES[size]) return;
    const amount = PRICES[size][c];
    set(el, amount != null ? formatPrice(amount, c) : formatPrice(PRICES[size].USD, 'USD'));
  });
  // The guarantee's monthly spend per size: the same number in the visitor's currency.
  document.querySelectorAll<HTMLElement>('[data-price-guarantee]').forEach((el) => {
    const min = GUARANTEE_MIN_SPEND[el.dataset.priceGuarantee as Size];
    if (min != null) set(el, formatPrice(min, c));
  });
  document.querySelectorAll<HTMLElement>('[data-price-zero]').forEach((el) => set(el, formatPrice(0, c)));
}

onCurrencyChange(sync);
void initCurrency();
sync(currentCurrency());
