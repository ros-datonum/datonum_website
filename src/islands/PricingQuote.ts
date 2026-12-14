// <pricing-quote>: size preview (S/M/L) and currency for the homepage quote.
// The server renders size M in USD; this element only updates text that is already there.
// Currency: the shared choice in src/lib/currencyChoice.ts (stored switch, else /api/geo, else
// USD; a stored choice is already on <html data-currency> before paint). The switch buttons ([data-cur]) render only when more than one currency is set; a pick
// here is remembered and moves every other price on the page with it.
import type { Currency } from '../lib/scanner/summary';
import { chooseCurrency, currentCurrency, initCurrency, onCurrencyChange } from '../lib/currencyChoice';
import { SIZES, formatPrice, hasGuarantee, privatePriceLine, sizeCopy, type Size } from '../lib/quoteView';
import { DEFAULT_SETTINGS } from '../lib/settings';

/** Prices, sizes and delivery (plan 4: the build's settings; Task 4 swaps in SITE_SETTINGS). */
const SETTINGS = DEFAULT_SETTINGS;
const SIZE_COPY = sizeCopy(SETTINGS);
const PRICES = SETTINGS.prices;

class PricingQuote extends HTMLElement {
  private size: Size = 'M';
  private currency: Currency = 'USD';

  connectedCallback(): void {
    const initial = this.querySelector<HTMLElement>('[data-size-btn][aria-pressed="true"]')?.dataset.sizeBtn as Size | undefined;
    if (initial && SIZES.includes(initial)) this.size = initial;
    this.querySelectorAll<HTMLButtonElement>('[data-size-btn]').forEach((b) =>
      b.addEventListener('click', () => this.setSize(b.dataset.sizeBtn as Size)),
    );
    this.querySelectorAll<HTMLButtonElement>('[data-cur]').forEach((b) =>
      b.addEventListener('click', () => chooseCurrency(b.dataset.cur as Currency)),
    );
    onCurrencyChange((c) => {
      this.currency = c;
      this.render();
    });
    void initCurrency();
    this.currency = currentCurrency();
    this.render();
  }

  private setSize(size: Size): void {
    if (!SIZES.includes(size)) return;
    this.size = size;
    this.render();
  }

  private render(): void {
    const copy = SIZE_COPY[this.size];
    const price = formatPrice(PRICES[this.size][this.currency] ?? PRICES[this.size].USD, this.currency);
    this.querySelectorAll<HTMLButtonElement>('[data-size-btn]').forEach((b) =>
      b.setAttribute('aria-pressed', String(b.dataset.sizeBtn === this.size)),
    );
    this.querySelectorAll<HTMLButtonElement>('[data-cur]').forEach((b) =>
      b.setAttribute('aria-pressed', String(b.dataset.cur === this.currency)),
    );
    this.setText('[data-q="size"]', this.size);
    this.setText('[data-q="fits"]', copy.fits);
    this.setText('[data-q="scope"]', copy.scope);
    this.setText('[data-q="delivery"]', copy.delivery);
    this.setText('[data-q="price"]', price);
    this.setText('[data-q="private"]', privatePriceLine(this.size, this.currency, PRICES));
    this.setText('[data-q="zero"]', formatPrice(0, this.currency));
    this.querySelectorAll('[data-price-pending]').forEach((el) => el.removeAttribute('data-price-pending'));
    const g = hasGuarantee(this.size, SETTINGS);
    this.querySelectorAll<HTMLElement>('[data-g]').forEach((el) => (el.hidden = (el.dataset.g === 'on') !== g));
  }

  private setText(selector: string, text: string): void {
    this.querySelectorAll<HTMLElement>(selector).forEach((el) => {
      if (el.textContent !== text) el.textContent = text;
    });
  }
}

if (!customElements.get('pricing-quote')) customElements.define('pricing-quote', PricingQuote);
