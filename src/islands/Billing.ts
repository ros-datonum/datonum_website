// <billing-form>: the billing details form on Invoices and billing (board Portal). Loads GET /api/billing once, on the portal
// shell's first live signal, then again on a `billing` event or after a reconnect (never on a timer); saves with PUT /api/billing.
// The currency line follows the chosen country in the browser (same rule as the API: src/lib/currency.ts). Copy: src/lib/billingView.ts.
import { ApiError, getBilling, saveBilling, type Billing, type BillingInput } from '../lib/api';
import { COPY, countryOptions, currencyLine, saveError, taxLine, type FieldKey } from '../lib/billingView';
import { onLive } from '../lib/live';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

class BillingForm extends HTMLElement {
  private billing: Billing | null = null;
  private loaded: 'loading' | 'ready' | 'error' = 'loading';
  private saving = false;
  private fetching: Promise<void> | null = null;
  private again = false;

  private $<T extends HTMLElement>(sel: string): T | null {
    return this.querySelector<T>(sel);
  }

  connectedCallback(): void {
    this.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.save();
    });
    this.addEventListener('input', () => this.sync());
    this.addEventListener('change', () => this.sync());
    this.addEventListener('click', (e) => {
      const t = (e.target as HTMLElement).closest<HTMLElement>('[data-retry],[data-discard]');
      if (t?.hasAttribute('data-retry')) {
        this.loaded = 'loading';
        this.draw();
        void this.load();
      } else if (t?.hasAttribute('data-discard')) this.draw();
    });
    // The portal shell opens the stream and sends the first `reconnect` on its first hello: that is this page's first load.
    // After that, a `billing` event or a reconnect reloads, unless the visitor has unsaved edits or a save is running.
    onLive((sig) => {
      if (sig.type !== 'reconnect' && sig.type !== 'billing') return;
      if (this.loaded !== 'ready' || (!this.saving && !this.dirty())) void this.load();
    });
  }

  private load(): Promise<void> {
    if (this.fetching) {
      this.again = true;
      return this.fetching;
    }
    this.fetching = this.loadOnce().finally(() => {
      this.fetching = null;
      if (this.again) {
        this.again = false;
        void this.load();
      }
    });
    return this.fetching;
  }

  private async loadOnce(): Promise<void> {
    try {
      this.billing = await getBilling();
      this.loaded = 'ready';
    } catch (err) {
      if (err instanceof ApiError && err.code === 'signed_out') return; // the portal shell sends the visitor to /sign-in
      this.loaded = 'error';
    }
    this.draw();
  }

  private status(text: string, error = false): void {
    const el = this.$('[data-status]');
    if (!el) return;
    el.hidden = !text;
    el.classList.toggle('err', error);
    el.textContent = text;
  }

  private field(name: FieldKey): HTMLInputElement | HTMLSelectElement | null {
    return this.querySelector<HTMLInputElement | HTMLSelectElement>(`[name="${name}"]`);
  }

  private values(): BillingInput {
    const v = (n: FieldKey) => (this.field(n)?.value ?? '').trim();
    return {
      companyName: v('companyName'), vatId: v('vatId'), billingEmail: v('billingEmail'), country: v('country'),
      addressLine1: v('addressLine1'), addressLine2: v('addressLine2'), city: v('city'), postcode: v('postcode'), region: v('region'),
    };
  }

  private original(): BillingInput {
    const b = this.billing;
    return {
      companyName: b?.companyName ?? '', vatId: b?.vatId ?? '', billingEmail: b?.billingEmail ?? '', country: b?.country ?? '',
      addressLine1: b?.addressLine1 ?? '', addressLine2: b?.addressLine2 ?? '', city: b?.city ?? '', postcode: b?.postcode ?? '', region: b?.region ?? '',
    };
  }

  private dirty(): boolean {
    if (!this.$('form')) return false;
    const now = this.values();
    const was = this.original();
    return (Object.keys(now) as FieldKey[]).some((k) => (now[k] ?? '') !== (was[k] ?? ''));
  }

  /** The save button and the currency line follow the form. */
  private sync(): void {
    const form = this.$<HTMLFormElement>('form');
    if (!form) return;
    const dirty = this.dirty();
    const save = form.querySelector<HTMLButtonElement>('[data-save]');
    const discard = form.querySelector<HTMLButtonElement>('[data-discard]');
    if (save) save.disabled = !dirty || this.saving;
    if (discard) discard.disabled = !dirty;
    const line = this.$('[data-currency]');
    if (line) line.textContent = currencyLine(this.values().country);
  }

  private async save(): Promise<void> {
    if (this.saving || !this.dirty()) return;
    this.saving = true;
    this.sync();
    this.clearErrors();
    const input = this.values();
    // Empty optional fields are sent as missing: the API stores null.
    const body: BillingInput = { ...input };
    for (const k of ['vatId', 'addressLine2', 'region'] as const) if (!body[k]) delete body[k];
    try {
      this.billing = await saveBilling(body);
      this.saving = false;
      this.draw('companyName');
      this.status(COPY.saved);
    } catch (err) {
      this.saving = false;
      const e = saveError(err instanceof ApiError ? err.code : 'network');
      this.sync();
      this.status(e.text, true);
      if (e.field) {
        const f = this.field(e.field);
        f?.setAttribute('aria-invalid', 'true');
        f?.focus();
      }
    }
  }

  private clearErrors(): void {
    for (const f of this.querySelectorAll('[aria-invalid]')) f.removeAttribute('aria-invalid');
    this.status('');
  }

  /* ---------- rendering ---------- */

  private draw(focus?: FieldKey): void {
    const host = this.$('[data-form]');
    if (!host) return;
    const keep = focus ?? ((host.querySelector(':focus') as HTMLElement | null)?.getAttribute('name') as FieldKey | null) ?? null;
    host.innerHTML = this.html();
    this.sync();
    if (keep) this.field(keep)?.focus();
  }

  private html(): string {
    if (this.loaded === 'loading') return `<p class="loading">${COPY.loading}</p>`;
    if (this.loaded === 'error') {
      return `<p class="note err" role="alert">${esc(COPY.loadFailed)} <button type="button" class="linkbtn" data-retry>${COPY.tryAgain}</button></p>`;
    }
    const o = this.original();
    const input = (name: FieldKey, label: string, o2: { auto?: string; type?: string; optional?: boolean; hint?: string; max?: number } = {}) => {
      const hint = o2.hint ? `<small class="hint" id="h-${name}">${esc(o2.hint)}</small>` : '';
      return `<div class="field"><label for="f-${name}">${label}${o2.optional ? ` <span class="opt">${COPY.optional}</span>` : ''}</label>
        <input class="inp" id="f-${name}" name="${name}" type="${o2.type ?? 'text'}" autocomplete="${o2.auto ?? 'off'}" maxlength="${o2.max ?? 200}" value="${esc(o[name] ?? '')}"${o2.hint ? ` aria-describedby="h-${name}"` : ''}>${hint}</div>`;
    };
    const countries = countryOptions()
      .map((c) => `<option value="${c.code}"${c.code === o.country ? ' selected' : ''}>${esc(c.name)}</option>`)
      .join('');
    const tax = this.billing ? `<p class="hint tax" data-tax>${esc(taxLine(this.billing))}</p>` : '';
    return `<form class="card pad" novalidate aria-labelledby="bill-h">
      <div class="card-head"><div><h2 id="bill-h">${COPY.title}</h2><p class="sub">${COPY.sub}</p></div>
        <div class="acts"><button type="button" class="btn ghost sm" data-discard disabled>Discard</button><button type="submit" class="btn bp sm" data-save disabled>${COPY.save}</button></div></div>
      <div class="two">
        ${input('companyName', COPY.company, { auto: 'organization' })}
        ${input('vatId', COPY.vatId, { optional: true, hint: COPY.vatHint, max: 60 })}
      </div>
      ${input('billingEmail', COPY.email, { auto: 'email', type: 'email', max: 254 })}
      <div class="two">
        <div class="field"><label for="f-country">${COPY.country}</label>
          <select class="inp" id="f-country" name="country" autocomplete="country" aria-describedby="h-currency"><option value=""${o.country ? '' : ' selected'} disabled>${COPY.countryPlaceholder}</option>${countries}</select>
          <small class="hint" id="h-currency" data-currency>${esc(currencyLine(o.country))}</small></div>
        ${input('region', COPY.region, { auto: 'address-level1', optional: true })}
      </div>
      ${input('addressLine1', COPY.line1, { auto: 'address-line1' })}
      ${input('addressLine2', COPY.line2, { auto: 'address-line2', optional: true })}
      <div class="two">
        ${input('city', COPY.city, { auto: 'address-level2' })}
        ${input('postcode', COPY.postcode, { auto: 'postal-code', max: 40 })}
      </div>
      ${tax}
    </form>`;
  }
}

if (!customElements.get('billing-form')) customElements.define('billing-form', BillingForm);
