// <pricing-quote>: size preview (S/M/L) and currency for the homepage quote.
// The server renders size M in USD; this element only updates text that is already there.
// Currency: /api/geo picks the default; on any failure, or when that currency's prices are
// not all set, USD is used. A manual switch appears only when more than one currency is set.
import { PRICES } from '../config/pricing';
import { currencyFor } from '../../worker/index';
import type { Currency } from '../lib/scanner/summary';
import { SIZES, SIZE_COPY, availableCurrencies, formatPrice, pickCurrency, type Size } from '../lib/quoteView';

const STORE_KEY = 'currency';

class PricingQuote extends HTMLElement {
  private size: Size = 'M';
  private currency: Currency = 'USD';

  connectedCallback(): void {
    const initial = this.querySelector<HTMLElement>('[data-size-btn][aria-pressed="true"]')?.dataset.sizeBtn as Size | undefined;
    if (initial && SIZES.includes(initial)) this.size = initial;
    this.querySelectorAll<HTMLButtonElement>('[data-size-btn]').forEach((b) =>
      b.addEventListener('click', () => this.setSize(b.dataset.sizeBtn as Size)),
    );
    this.currency = pickCurrency(this.stored());
    this.renderCurrencyControl();
    this.render();
    if (!this.stored()) void this.fromGeo();
  }

  private stored(): Currency | null {
    try {
      const v = localStorage.getItem(STORE_KEY);
      return v === 'USD' || v === 'EUR' || v === 'GBP' ? v : null;
    } catch {
      return null;
    }
  }

  private async fromGeo(): Promise<void> {
    if (availableCurrencies().length < 2) return; // nothing to choose between
    try {
      const res = await fetch('/api/geo', { headers: { accept: 'application/json' } });
      if (!res.ok) return;
      const { country } = (await res.json()) as { country?: unknown };
      if (typeof country !== 'string') return;
      this.currency = pickCurrency(currencyFor(country));
      this.renderCurrencyControl();
      this.render();
    } catch {
      /* geo unreachable (e.g. served by nginx): stay on USD */
    }
  }

  private setSize(size: Size): void {
    if (!SIZES.includes(size)) return;
    this.size = size;
    this.render();
  }

  private setCurrency(c: Currency): void {
    this.currency = pickCurrency(c);
    try {
      localStorage.setItem(STORE_KEY, this.currency);
    } catch {
      /* storage unavailable */
    }
    this.renderCurrencyControl();
    this.render();
  }

  /** One currency: a plain label. Several: a segmented switch. */
  private renderCurrencyControl(): void {
    const slot = this.querySelector<HTMLElement>('[data-currency]');
    if (!slot) return;
    const options = availableCurrencies();
    if (options.length < 2) {
      slot.replaceChildren();
      slot.removeAttribute('role');
      slot.removeAttribute('aria-label');
      slot.className = 'cur-label mono';
      slot.textContent = this.currency;
      return;
    }
    slot.className = 'cur-group';
    slot.setAttribute('role', 'group');
    slot.setAttribute('aria-label', 'Currency');
    slot.replaceChildren(
      ...options.map((c) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'seg';
        b.textContent = c;
        b.setAttribute('aria-pressed', String(c === this.currency));
        b.addEventListener('click', () => this.setCurrency(c));
        return b;
      }),
    );
  }

  private render(): void {
    const copy = SIZE_COPY[this.size];
    const price = formatPrice(PRICES[this.size][this.currency] ?? PRICES[this.size].USD, this.currency);
    this.querySelectorAll<HTMLButtonElement>('[data-size-btn]').forEach((b) =>
      b.setAttribute('aria-pressed', String(b.dataset.sizeBtn === this.size)),
    );
    this.setText('[data-q="size"]', this.size);
    this.setText('[data-q="fits"]', copy.fits);
    this.setText('[data-q="scope"]', copy.scope);
    this.setText('[data-q="price"]', price);
    this.setText('[data-q="zero"]', formatPrice(0, this.currency));
  }

  private setText(selector: string, text: string): void {
    this.querySelectorAll<HTMLElement>(selector).forEach((el) => {
      if (el.textContent !== text) el.textContent = text;
    });
  }
}

if (!customElements.get('pricing-quote')) customElements.define('pricing-quote', PricingQuote);
