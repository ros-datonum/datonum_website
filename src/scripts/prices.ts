// Static prices outside the islands (the step cards): every [data-price-size="S|M|L"] element is
// rendered in USD by the server and follows the visitor's currency here (src/lib/currencyChoice.ts).
import { PRICES } from '../config/pricing';
import { currentCurrency, initCurrency, onCurrencyChange } from '../lib/currencyChoice';
import { formatPrice, type Size } from '../lib/quoteView';
import type { Currency } from '../lib/scanner/summary';

function sync(c: Currency): void {
  document.querySelectorAll<HTMLElement>('[data-price-size]').forEach((el) => {
    const size = el.dataset.priceSize as Size;
    const amount = PRICES[size]?.[c] ?? PRICES[size]?.USD;
    if (amount == null) return;
    const text = formatPrice(amount, PRICES[size][c] != null ? c : 'USD');
    if (el.textContent !== text) el.textContent = text;
  });
}

onCurrencyChange(sync);
void initCurrency();
sync(currentCurrency());
