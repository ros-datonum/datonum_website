// <billing-form>: the billing details form on Invoices and billing (board Portal). Loads GET /api/billing once, on the portal
// shell's first live signal, then again on a `billing` event or after a reconnect (never on a timer); saves with PUT /api/billing.
// The currency line follows the chosen country in the browser (same rule as the API: src/lib/currency.ts). Copy: src/lib/billingView.ts.
import { ApiError, getBilling, saveBilling, type Billing, type BillingInput } from '../lib/api';
import { COPY, countryChoice, currencyLine, privateHint, saveError, taxLine, type FieldKey } from '../lib/billingView';
import type { BuyerKind } from '../lib/orderView';
import { onLive } from '../lib/live';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

class BillingForm extends HTMLElement {
  private billing: Billing | null = null;
  private loaded: 'loading' | 'ready' | 'error' = 'loading';
  private saving = false;
  private fetching: Promise<void> | null = null;
  private again = false;
  /** The buyer the form shows: the saved row's, or the visitor's choice. The checkbox is the opt-in to 'private' (plan 3b). */
  private kind: BuyerKind = 'business';
  /** What the visitor typed, kept across a switch of buyer (a field that left the DOM keeps its text here). */
  private typed: Partial<Record<FieldKey, string>> = {};

  private $<T extends HTMLElement>(sel: string): T | null {
    return this.querySelector<T>(sel);
  }

  connectedCallback(): void {
    this.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.save();
    });
    this.addEventListener('input', () => this.sync());
    this.addEventListener('change', (e) => {
      const t = e.target as HTMLInputElement;
      if (t.name === 'individual') {
        this.remember();
        this.kind = t.checked ? 'private' : 'business';
        this.draw();
        return;
      }
      this.sync();
    });
    this.addEventListener('click', (e) => {
      const t = (e.target as HTMLElement).closest<HTMLElement>('[data-retry]');
      if (t?.hasAttribute('data-retry')) {
        this.loaded = 'loading';
        this.draw();
        void this.load();
      }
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
      this.kind = this.billing?.kind ?? 'business';
      this.typed = {};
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

  /** Saves what is in the form's fields into `typed`, before a redraw swaps them. */
  private remember(): void {
    for (const el of this.querySelectorAll<HTMLInputElement | HTMLSelectElement>('.inp[name]')) this.typed[el.name as FieldKey] = el.value;
  }

  /** The fields the form shows for the chosen buyer; the others are not in the DOM and are not sent. */
  private shown(): FieldKey[] {
    const base: FieldKey[] = ['billingEmail', 'country', 'addressLine1', 'addressLine2', 'city', 'postcode', 'region'];
    return this.kind === 'private' ? ['fullName', ...base] : ['companyName', 'vatId', ...base];
  }

  private values(): BillingInput {
    const v = (n: FieldKey) => (this.field(n)?.value ?? '').trim();
    return {
      kind: this.kind, companyName: v('companyName'), fullName: v('fullName'), vatId: v('vatId'), billingEmail: v('billingEmail'), country: v('country'),
      addressLine1: v('addressLine1'), addressLine2: v('addressLine2'), city: v('city'), postcode: v('postcode'), region: v('region'),
    };
  }

  /**
   * The saved row as the form shows it. A saved country the select no longer offers (one we do not sell to) shows as the
   * placeholder, so the form is not dirty on load and Save stays off until a country is picked.
   */
  private original(): BillingInput {
    const b = this.billing;
    return {
      kind: b?.kind ?? 'business', companyName: b?.companyName ?? '', fullName: b?.fullName ?? '', vatId: b?.vatId ?? '', billingEmail: b?.billingEmail ?? '',
      country: countryChoice(b?.country ?? '').country,
      addressLine1: b?.addressLine1 ?? '', addressLine2: b?.addressLine2 ?? '', city: b?.city ?? '', postcode: b?.postcode ?? '', region: b?.region ?? '',
    };
  }

  private dirty(): boolean {
    if (!this.$('form')) return false;
    const now = this.values();
    const was = this.original();
    return now.kind !== was.kind || this.shown().some((k) => (now[k] ?? '') !== (was[k] ?? ''));
  }

  /** The save button and the currency line follow the form. */
  private sync(): void {
    const form = this.$<HTMLFormElement>('form');
    if (!form) return;
    const dirty = this.dirty();
    const save = form.querySelector<HTMLButtonElement>('[data-save]');
    if (save) save.disabled = !dirty || this.saving;
    const line = this.$('[data-currency]');
    if (line) line.textContent = currencyLine(this.values().country);
    // The "we can’t take orders" line under a saved blocked country goes once another country is picked, and leaves the
    // select's description with it (a hidden note must not be read out).
    const notServed = this.$('#h-country');
    if (notServed) {
      notServed.hidden = !!this.values().country;
      this.$('#f-country')?.setAttribute('aria-describedby', notServed.hidden ? 'h-currency' : 'h-country h-currency');
    }
  }

  private async save(): Promise<void> {
    if (this.saving || !this.dirty()) return;
    this.saving = true;
    this.sync();
    this.clearErrors();
    const input = this.values();
    // No country picked (the placeholder, also shown for a saved country we no longer offer): ask for one, send nothing.
    if (!input.country) {
      this.saving = false;
      this.fail(saveError('bad_country'));
      return;
    }
    // Empty optional fields are sent as missing: the API stores null.
    const body: BillingInput = { ...input };
    // An individual has no company name or VAT number; a business has no full name. They are not sent.
    if (input.kind === 'private') { delete body.companyName; delete body.vatId; } else delete body.fullName;
    for (const k of ['vatId', 'addressLine2', 'region'] as const) if (!body[k]) delete body[k];
    try {
      this.billing = await saveBilling(body);
      this.kind = this.billing.kind ?? this.kind;
      this.typed = {};
      this.saving = false;
      this.draw(this.kind === 'private' ? 'fullName' : 'companyName');
      this.status(COPY.saved);
    } catch (err) {
      this.saving = false;
      this.fail(saveError(err instanceof ApiError ? err.code : 'network', { kind: this.kind, retryAfter: err instanceof ApiError ? err.retryAfter : undefined }));
    }
  }

  /** A refused save: the message, and the field it names marked and focused. */
  private fail(e: ReturnType<typeof saveError>): void {
    this.sync();
    this.status(e.text, true);
    if (e.field) {
      const f = this.field(e.field);
      f?.setAttribute('aria-invalid', 'true');
      f?.focus();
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
    const o = { ...this.original(), ...this.typed };
    const input = (name: FieldKey, label: string, o2: { auto?: string; type?: string; optional?: boolean; hint?: string; max?: number } = {}) => {
      const hint = o2.hint ? `<small class="hint" id="h-${name}">${esc(o2.hint)}</small>` : '';
      return `<div class="field"><label for="f-${name}">${label}${o2.optional ? ` <span class="opt">${COPY.optional}</span>` : ''}</label>
        <input class="inp" id="f-${name}" name="${name}" type="${o2.type ?? 'text'}" autocomplete="${o2.auto ?? 'off'}" maxlength="${o2.max ?? 200}" value="${esc(o[name] ?? '')}"${o2.hint ? ` aria-describedby="h-${name}"` : ''}>${hint}</div>`;
    };
    const choice = countryChoice(this.typed.country ?? this.billing?.country ?? '');
    const countries = choice.options.map((c) => `<option value="${c.code}"${c.selected ? ' selected' : ''}>${esc(c.name)}</option>`).join('');
    const notServed = choice.notice ? `<small class="hint err" id="h-country">${esc(choice.notice)}</small>` : '';
    const tax = this.billing ? `<p class="hint tax" data-tax>${esc(taxLine(this.billing))}</p>` : '';
    return `<form class="card pad" novalidate aria-labelledby="bill-h">
      <div class="card-head"><div><h2 id="bill-h">${COPY.title}</h2><p class="sub">${COPY.sub}</p></div>
</div>
      <div class="field indiv">
        <label class="check" for="f-individual"><input id="f-individual" name="individual" type="checkbox" aria-describedby="h-individual"${this.kind === 'private' ? ' checked' : ''}><span>${esc(COPY.individual)}</span></label>
        <small class="hint" id="h-individual"${this.kind === 'private' ? '' : ' hidden'}>${this.kind === 'private' ? esc(privateHint()) : ''}</small>
      </div>
      ${this.kind === 'private'
        ? input('fullName', COPY.fullName, { auto: 'name' })
        : `<div class="two">
        ${input('companyName', COPY.company, { auto: 'organization' })}
        ${input('vatId', COPY.vatId, { optional: true, hint: COPY.vatHint, max: 60 })}
      </div>`}
      ${input('billingEmail', COPY.email, { auto: 'email', type: 'email', max: 254 })}
      <div class="two">
        <div class="field"><label for="f-country">${COPY.country}</label>
          <select class="inp" id="f-country" name="country" autocomplete="country" aria-describedby="${notServed ? 'h-country ' : ''}h-currency"><option value=""${choice.country ? '' : ' selected'} disabled>${COPY.countryPlaceholder}</option>${countries}</select>${notServed}</div>
        ${input('region', COPY.region, { auto: 'address-level1', optional: true })}
      </div>
      ${input('addressLine1', COPY.line1, { auto: 'address-line1' })}
      ${input('addressLine2', COPY.line2, { auto: 'address-line2', optional: true })}
      <div class="two">
        ${input('city', COPY.city, { auto: 'address-level2' })}
        ${input('postcode', COPY.postcode, { auto: 'postal-code', max: 40 })}
      </div>
      ${tax}
      <div class="foot"><span class="hint" id="h-currency" data-currency>${esc(currencyLine(choice.country))}</span><button type="submit" class="btn bp" data-save disabled>${COPY.save}</button></div>
    </form>`;
  }
}

if (!customElements.get('billing-form')) customElements.define('billing-form', BillingForm);
