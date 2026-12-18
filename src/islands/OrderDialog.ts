// The order dialog (board Portal-Dialogs #2): "Order 2 fixes" from the Workflows selection bar, "Order fix" from the report.
// It shows the server's quote (POST /api/orders/quote, one request when it opens and one per change the reader makes: the
// stated monthly spend, or "Try again"; never on a timer) and creates the order (POST /api/orders). The browser sends ids, the
// currency and the stated spend, never a price. The order currency is the billing row's (QA19), whatever the site switch shows.
// Pure view logic and copy: src/lib/orderView.ts. Every name goes through esc().
//
// Rendering (QA22): a phase change (loading, billing, error, ready) draws the whole dialog. A new quote while the form is up
// redraws only the quote regions ([data-o-quote], [data-o-refund]) and updates the controls in place, so focus and a click on a
// control are never lost. "Continue to payment" is disabled while a quote request is pending. A press on it that commits a
// changed spend (mousedown blurs the field, its `change` asks for a new quote, the button is disabled before the click) is
// remembered and goes ahead once that quote has arrived and is shown, so the order carries the guarantee the reader saw.
// Enter in the spend field commits the figure and submits once its quote is shown. Closing the dialog (×, Cancel, Escape)
// forgets a remembered press and drops any quote still in flight. While the order is being created the field is ignored.
//
// Spend proof (Task 8, P15, QA28): once the order exists and an S or M line carries the guarantee, one optional step offers the provider invoice for
// the payback guarantee (POST /api/orders/:id/spend-proof, one file) before payment; any other order goes straight on.
// Payment (Task 6): once the order exists, POST /api/orders/:id/checkout and go to Stripe (location.assign). If Stripe's page
// cannot be opened, the order stays (pending payment) and "Try again" asks for the payment page again, never a second order.
import { ApiError, createOrder, getBilling, quoteOrder, sendEvent, startCheckout, uploadOrderFile, type Billing } from '../lib/api';
import { currencyFor } from '../lib/currency';
import { iconSvg } from '../lib/icons';
import {
  BILLING_CHANGED, ORDER_COPY, ORDERS_COPY, PAYMENT_COPY, WITHDRAWAL_CONSENT, buyerName, orderDialogView, orderHref, orderTitle, parseSpend, quoteErrorText, quoteRetryable, uploadErrorText, type DialogRow, type OrderDialogView,
  type ServerQuote,
} from '../lib/orderView';
import { SITE_SETTINGS } from '../config/siteSettings';
/** Delivery days, the past-inputs range, the upload cap and the Terms version the page shows. */
const SETTINGS = SITE_SETTINGS;

import type { Currency } from '../lib/scanner/summary';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const BAD_SPEND = 'Enter an amount, like 1,200.';
/** The spend-proof step (Task 8; not on the board). */
const PROOF_OPTIONAL = 'Optional. You can add it later on the Orders page, any time before delivery.';
const PROOF_SENDING = 'Sending your file.';

type Phase = 'loading' | 'ready' | 'billing' | 'error' | 'creating' | 'proof' | 'payment_error' | 'already_paid';

class OrderDialog {
  private readonly el: HTMLDialogElement;
  private phase: Phase = 'loading';
  private quote: ServerQuote | null = null;
  private billing: Billing | null = null;
  private error = '';
  /** Whether the error phase offers "Try again" (not after `country_not_served`: a retry cannot succeed). */
  private retryable = true;
  /** The status line under the form: progress ("Pricing your order.") or an error. */
  private status = '';
  private statusErr = false;
  /** The order, once created: a retry asks only for the payment page. */
  private orderId: string | null = null;
  /** The dialog was closed: nothing it started goes on. */
  private closed = false;
  private agreed = false;
  /** "Don't email me tips and offers" (plan 4): unticked; ticked, the order opts the account out of marketing email. */
  private optOut = false;
  /** An individual's second box (plan 3b): the withdrawal consent. */
  private consented = false;
  private spendText = '';
  private spendError = false;
  /** The stated spend of the last quote request, so an unchanged field sends nothing. */
  private sentSpend: number | undefined = undefined;
  /** Only the newest quote request's answer is shown. */
  private seq = 0;
  /** A quote request is in flight: Continue stays disabled. */
  private pending = false;
  /** Continue was pressed while (or just before) a quote was pending: create the order once that quote is shown. */
  private wantSubmit = false;
  /** The billing row's currency, known once the billing details have loaded. */
  private currency: Currency = 'USD';
  /** The spend-proof step: files sent so far, and an upload in flight. */
  private proofs: string[] = [];
  private uploading = false;

  constructor(
    private readonly rows: DialogRow[],
    private readonly opener: HTMLElement | null,
  ) {
    this.el = document.createElement('dialog');
    this.el.className = 'odlg';
    this.el.setAttribute('aria-labelledby', 'odlg-h');
    this.el.addEventListener('click', (e) => this.onClick(e));
    this.el.addEventListener('change', (e) => this.onChange(e));
    // mousedown comes before the field's blur and `change`: remember a press on Continue (see the header).
    this.el.addEventListener('mousedown', (e) => {
      this.wantSubmit = !!(e.target as HTMLElement).closest('[data-o-continue]:not([disabled])');
    });
    // Focus moving anywhere but onto Continue (a press dragged off it, then keyboard use) drops a remembered press.
    this.el.addEventListener('focusin', (e) => {
      if (!(e.target as HTMLElement).closest('[data-o-continue]')) this.wantSubmit = false;
    });
    this.el.addEventListener('submit', (e) => {
      e.preventDefault();
      if (this.pending) this.wantSubmit = true;
      else void this.create();
    });
    // Enter in the spend field: commit the figure, then submit once its quote is shown (an unchanged figure submits now).
    this.el.addEventListener('keydown', (e) => {
      const t = e.target as HTMLElement;
      if (e.key !== 'Enter' || !t.hasAttribute('data-o-spend')) return;
      e.preventDefault();
      if (this.phase !== 'ready') return;
      const requoted = this.commitSpend(t as HTMLInputElement);
      if (this.spendError) return;
      if (requoted || this.pending) this.wantSubmit = true;
      else void this.create();
    });
    this.el.addEventListener('close', () => {
      // A remembered press and a quote in flight die with the dialog.
      this.closed = true;
      this.wantSubmit = false;
      this.seq++;
      this.el.remove();
      this.opener?.focus();
    });
    document.body.append(this.el);
    this.render();
    this.el.showModal();
    // One funnel event per opening; the workflow id only when the dialog is about one workflow.
    void sendEvent('order_dialog_opened', rows.length === 1 ? rows[0]!.id : undefined);
    void this.start();
  }

  /** Loads the billing details (and with them the order currency), then the quote. "Try again" starts here too. */
  private async start(): Promise<void> {
    this.phase = 'loading';
    this.render();
    if (!(await this.readBilling())) return;
    await this.requote();
  }

  /**
   * Reads the billing details (and the order currency). A change of buyer kind unticks the boxes, which are for the old buyer.
   * False when the dialog shows an error or asks for billing details instead.
   */
  private async readBilling(): Promise<boolean> {
    const kind = this.billing?.kind;
    try {
      this.billing = await getBilling();
    } catch {
      this.phase = 'error';
      this.retryable = true;
      this.error = quoteErrorText('server_error');
      this.render();
      return false;
    }
    if (!this.billing) {
      this.phase = 'billing';
      this.render();
      return false;
    }
    if (kind !== undefined && this.billing.kind !== kind) {
      this.agreed = false;
      this.consented = false;
    }
    this.currency = this.billing.currency ?? currencyFor(this.billing.country);
    return true;
  }

  /**
   * The order answered `withdrawal_consent_required`: the billing details became an individual's since the dialog read them.
   * They are read again, the order priced again, and the form drawn for the new buyer (the consent box shows) with the notice.
   */
  private async billingChanged(): Promise<void> {
    this.phase = 'loading';
    this.setStatus('');
    if (!(await this.readBilling())) return;
    this.agreed = false;
    this.consented = false;
    await this.requote();
    if (this.closed || (this.phase as Phase) !== 'ready') return;
    this.setStatus(BILLING_CHANGED, true);
    this.render();
  }

  private async requote(): Promise<void> {
    if (this.closed) return;
    const mine = ++this.seq;
    this.sentSpend = parseSpend(this.spendText) ?? undefined;
    this.pending = true;
    this.setStatus(this.phase === 'ready' ? ORDER_COPY.loading : '');
    if (this.phase === 'ready') this.refresh();
    else {
      this.phase = 'loading';
      this.render();
    }
    try {
      const q = await quoteOrder({ workflowIds: this.rows.map((r) => r.id), currency: this.currency, ...this.spendBody() });
      if (mine !== this.seq) return;
      this.pending = false;
      this.quote = q;
      this.setStatus('');
      if (this.phase === 'ready') this.refresh();
      else {
        this.phase = 'ready';
        this.render();
      }
      if (this.wantSubmit) void this.create();
    } catch (err) {
      if (mine !== this.seq) return;
      this.pending = false;
      this.wantSubmit = false;
      this.setStatus('');
      const code = err instanceof ApiError ? err.code : 'server_error';
      this.phase = code === 'billing_required' ? 'billing' : 'error';
      this.retryable = quoteRetryable(code);
      this.error = quoteErrorText(code, err instanceof ApiError ? err.retryAfter : undefined);
      this.render();
    }
  }

  private spendBody(): { statedMonthlySpend?: number } {
    return this.sentSpend === undefined ? {} : { statedMonthlySpend: this.sentSpend };
  }

  private async create(): Promise<void> {
    this.wantSubmit = false;
    if (!this.canContinue()) return;
    this.phase = 'creating';
    this.setStatus(ORDER_COPY.creating);
    this.refresh();
    try {
      const { orderId } = await createOrder({
        workflowIds: this.rows.map((r) => r.id), currency: this.currency, ...this.spendBody(),
        ...(this.billing?.kind === 'private' ? { withdrawalConsent: WITHDRAWAL_CONSENT.version } : {}),
        ...(this.optOut ? { marketingOptOut: true as const } : {}),
        // F-r2: the Terms this page shows (the build's); the API refuses the order when the live Terms are another version.
        termsVersion: SETTINGS.termsVersion,
      });
      this.orderId = orderId;
      // P15/QA28: the provider invoice for the guarantee, offered once, only when an S or M line carries the guarantee.
      if (this.quote?.lines.some((l) => (l.size === 'S' || l.size === 'M') && l.guarantee.offered)) {
        this.phase = 'proof';
        this.setStatus('');
        return this.render();
      }
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'server_error';
      if (code === 'withdrawal_consent_required') return void this.billingChanged();
      this.error = quoteErrorText(code, err instanceof ApiError ? err.retryAfter : undefined);
      this.retryable = quoteRetryable(code);
      if (code === 'billing_required' || code === 'not_found' || code === 'not_orderable' || code === 'currency_mismatch' || code === 'terms_changed' || code === 'country_not_served') {
        this.phase = code === 'billing_required' ? 'billing' : 'error';
        this.setStatus('');
        this.render();
      } else {
        this.phase = 'ready';
        // QA44: VIES did not answer, so no order was made; the client tries again in a few minutes.
        this.setStatus(quoteErrorText(code === 'vies_unavailable' ? code : 'create_failed'), true);
        this.refresh();
      }
      return;
    }
    await this.pay();
  }

  /** Opens Stripe Checkout for the order just created; on failure the order waits and "Try again" comes back here. */
  private async pay(): Promise<void> {
    if (!this.orderId || this.closed) return;
    try {
      const { url } = await startCheckout(this.orderId);
      if (!this.closed) location.assign(url);
    } catch (err) {
      if (this.closed) return;
      if (err instanceof ApiError && err.code === 'already_paid') {
        // Stripe already has a completed payment for this order: say so and link to it, no "Try again".
        this.phase = 'already_paid';
        this.setStatus('');
        return this.render();
      }
      this.phase = 'payment_error';
      this.error = PAYMENT_COPY.payFailed;
      this.setStatus('');
      this.render();
    }
  }

  private setStatus(text: string, err = false): void {
    this.status = text;
    this.statusErr = err && !!text;
  }

  /* ---------- events ---------- */

  private onClick(e: Event): void {
    const t = (e.target as HTMLElement).closest<HTMLElement>('[data-o-close],[data-o-cancel],[data-o-retry],[data-o-proof],[data-o-pay]');
    if (!t) return;
    if (t.hasAttribute('data-o-proof')) return void this.el.querySelector<HTMLInputElement>('[data-o-proof-file]')?.click();
    if (t.hasAttribute('data-o-pay')) {
      if (this.uploading) return;
      this.phase = 'creating';
      this.setStatus(ORDER_COPY.creating);
      this.render();
      return void this.pay();
    }
    // "Try again" reloads the billing details too: a currency_mismatch means they changed since the dialog opened.
    if (t.hasAttribute('data-o-retry')) void (this.phase === 'payment_error' ? this.retryPay() : this.start());
    else this.el.close();
  }

  /** Sends the provider invoice to the order just created; the step stays open (more files, or Continue to payment). */
  private async sendProof(file: File): Promise<void> {
    if (!this.orderId || this.uploading) return;
    this.uploading = true;
    this.setStatus(PROOF_SENDING);
    this.render();
    try {
      const f = await uploadOrderFile(this.orderId, 'spend-proof', file);
      this.proofs.push(f.name);
      this.setStatus('');
    } catch (err) {
      this.setStatus(uploadErrorText(err instanceof ApiError ? err.code : 'server_error', SETTINGS, 'proof'), true);
    }
    this.uploading = false;
    if (!this.closed) this.render();
  }

  private async retryPay(): Promise<void> {
    this.phase = 'creating';
    this.setStatus(ORDER_COPY.creating);
    this.render();
    await this.pay();
  }

  private onChange(e: Event): void {
    const t = e.target as HTMLInputElement;
    if (t.hasAttribute('data-o-proof-file')) {
      const file = t.files?.[0];
      t.value = '';
      if (file) void this.sendProof(file);
      return;
    }
    if (t.hasAttribute('data-o-agree')) {
      this.agreed = t.checked;
      return this.refresh();
    }
    if (t.hasAttribute('data-o-consent')) {
      this.consented = t.checked;
      return this.refresh();
    }
    if (t.hasAttribute('data-o-optout')) {
      this.optOut = t.checked;
      return;
    }
    if (t.hasAttribute('data-o-spend')) this.commitSpend(t);
  }

  /**
   * Takes the spend field's figure. While the order is being created the field is ignored (its old figure is put back).
   * Returns true when a new quote was asked for.
   */
  private commitSpend(t: HTMLInputElement): boolean {
    if (this.phase === 'creating') {
      t.value = this.spendText;
      return false;
    }
    this.spendText = t.value;
    const v = parseSpend(t.value);
    this.spendError = v === null;
    // An invalid figure cancels a press on Continue; the number already priced needs no new quote (the click goes through).
    if (this.spendError) this.wantSubmit = false;
    if (this.spendError || v === this.sentSpend) {
      this.refresh();
      return false;
    }
    void this.requote();
    return true;
  }

  private canContinue(): boolean {
    const consent = this.billing?.kind !== 'private' || this.consented;
    return this.phase === 'ready' && this.agreed && consent && !this.spendError && !this.pending;
  }

  /* ---------- rendering ---------- */

  /** Draws the whole dialog (phase changes). Focus goes back to the control that had it, else to ×. */
  private render(): void {
    const key = (this.el.querySelector<HTMLElement>(':focus') ?? null)?.getAttribute('data-focus-key') ?? null;
    this.el.innerHTML = this.markup();
    const again = key ? this.el.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]`) : null;
    (again ?? this.el.querySelector<HTMLElement>('[data-o-close]'))?.focus();
  }

  /** Updates the ready form in place: the quote regions are redrawn, the controls stay (and keep focus). */
  private refresh(): void {
    const form = this.el.querySelector<HTMLFormElement>('[data-o-form]');
    if (!form || !this.quote || !this.billing) return this.render();
    const v = this.view();
    this.el.querySelector('#odlg-h')!.textContent = v.title;
    form.querySelector('[data-o-quote]')!.innerHTML = this.quoteMarkup(v);
    form.querySelector('[data-o-refund]')!.innerHTML = this.refundMarkup(v);
    form.querySelector<HTMLElement>('[data-o-spend-box]')!.hidden = !this.spendShown(v);
    const input = form.querySelector<HTMLInputElement>('[data-o-spend]')!;
    if (this.spendError) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
    input.setAttribute('aria-describedby', `odlg-spend-hint${this.spendError ? ' odlg-spend-err' : ''}`);
    form.querySelector<HTMLElement>('[data-o-spend-err]')!.hidden = !this.spendError;
    const status = form.querySelector<HTMLElement>('[data-o-status]')!;
    status.textContent = this.status;
    status.classList.toggle('err', this.statusErr);
    form.querySelector<HTMLButtonElement>('[data-o-continue]')!.disabled = !this.canContinue();
  }

  private view(): OrderDialogView {
    const b = this.billing!;
    return orderDialogView(this.quote!, this.rows, { kind: b.kind, name: buyerName(b), country: b.country, vatId: b.vatId, viesValid: b.viesValid }, this.currency, SETTINGS);
  }

  /** The spend field stays once the reader has typed a figure, so a typo can be corrected even after the guarantee applies. */
  private spendShown(v: OrderDialogView): boolean {
    return v.spendField || this.spendText.trim() !== '';
  }

  private markup(): string {
    const title = this.quote ? orderTitle(this.quote.lines.length) : orderTitle(this.rows.length);
    const head = `<div class="odlg-head"><div><h2 id="odlg-h">${esc(title)}</h2><p class="odlg-sub">${esc(ORDER_COPY.sub)}</p></div>
      <button type="button" class="odlg-x" data-o-close data-focus-key="close" aria-label="${esc(ORDER_COPY.close)}">${iconSvg('close', 18, 1.6)}</button></div>`;
    const cancel = `<button type="button" class="btn ghost" data-o-cancel data-focus-key="cancel">${esc(ORDER_COPY.cancel)}</button>`;
    if (this.phase === 'loading') return `<div class="odlg-in">${head}<p class="odlg-wait" role="status">${esc(ORDER_COPY.loading)}</p></div>`;
    if (this.phase === 'billing') {
      return `<div class="odlg-in">${head}<p class="odlg-msg" role="alert">${esc(quoteErrorText('billing_required'))}</p>
        <div class="odlg-foot end"><div class="acts">${cancel}<a class="btn bp" href="/account/billing">${esc(ORDER_COPY.addBilling)}</a></div></div></div>`;
    }
    if (this.phase === 'already_paid' && this.orderId) {
      return `<div class="odlg-in">${head}<p class="odlg-msg" role="status">${esc(PAYMENT_COPY.alreadyPaid)}</p>
        <div class="odlg-foot end"><div class="acts">${cancel}<a class="btn bp" href="${esc(orderHref(this.orderId))}" data-focus-key="see">${esc(PAYMENT_COPY.seeOrder)}</a></div></div></div>`;
    }
    if (this.phase === 'payment_error') {
      return `<div class="odlg-in">${head}<p class="odlg-msg err" role="alert">${esc(this.error)} <button type="button" class="linkbtn" data-o-retry data-focus-key="retry">${esc(ORDER_COPY.retry)}</button></p>
        <div class="odlg-foot end"><div class="acts">${cancel}</div></div></div>`;
    }
    if (this.phase === 'creating' && this.orderId) return `<div class="odlg-in">${head}<p class="odlg-wait" role="status">${esc(this.status)}</p></div>`;
    if (this.phase === 'proof') {
      const sent = this.proofs.map((n) => `<li class="mono">${iconSvg('check', 15, 1.8)}${esc(n)}</li>`).join('');
      return `<div class="odlg-in">${head}<section class="odlg-proof" aria-labelledby="odlg-proof-h" data-testid="proof-step">
          <h3 id="odlg-proof-h" class="odlg-nt">${esc(ORDERS_COPY.proofTitle)}</h3>
          <p class="odlg-hint">${esc(ORDERS_COPY.proofText)} ${esc(PROOF_OPTIONAL)}</p>
          ${sent ? `<ul class="odlg-sent">${sent}</ul>` : ''}
          <div><button type="button" class="btn btnq" data-o-proof data-focus-key="proof"${this.uploading ? ' disabled' : ''}>${iconSvg('upload', 18, 1.5)}${esc(ORDERS_COPY.proofAction)}</button>
          <input type="file" accept=".pdf,.png,.jpg,.jpeg" data-o-proof-file hidden aria-label="${esc(ORDERS_COPY.proofAction)}"></div></section>
        <p class="odlg-status${this.statusErr ? ' err' : ''}" role="status" aria-live="polite">${esc(this.status)}</p>
        <div class="odlg-foot end"><div class="acts">${cancel}<button type="button" class="btn bp" data-o-pay data-focus-key="continue"${this.uploading ? ' disabled' : ''}>${esc(ORDER_COPY.cont)}</button></div></div></div>`;
    }
    if (this.phase === 'error' || !this.quote || !this.billing) {
      const retry = this.retryable ? ` <button type="button" class="linkbtn" data-o-retry data-focus-key="retry">${esc(ORDER_COPY.retry)}</button>` : '';
      return `<div class="odlg-in">${head}<p class="odlg-msg err" role="alert">${esc(this.error)}${retry}</p>
        <div class="odlg-foot end"><div class="acts">${cancel}</div></div></div>`;
    }
    const v = this.view();
    const t = ORDER_COPY.terms;
    return `<form class="odlg-in" data-o-form novalidate>${head}
      <div class="ol" data-o-quote>${this.quoteMarkup(v)}</div>
      <div class="odlg-spend" data-o-spend-box${this.spendShown(v) ? '' : ' hidden'}><label class="odlg-label" for="odlg-spend">${esc(ORDER_COPY.spendLabel)}</label>
        <div class="odlg-spend-row"><span class="mono odlg-cur" aria-hidden="true">${esc(this.currency)}</span>
        <input id="odlg-spend" class="inp mono" inputmode="decimal" autocomplete="off" value="${esc(this.spendText)}" data-o-spend data-focus-key="spend"
          aria-describedby="odlg-spend-hint${this.spendError ? ' odlg-spend-err' : ''}"${this.spendError ? ' aria-invalid="true"' : ''}></div>
        <span class="odlg-err" id="odlg-spend-err" role="alert" data-o-spend-err${this.spendError ? '' : ' hidden'}>${esc(BAD_SPEND)}</span>
        <p class="odlg-hint" id="odlg-spend-hint">${esc(ORDER_COPY.spendHint)}</p></div>
      <div class="odlg-next"><p class="odlg-nt">${esc(v.next.title)}</p>
        <ol>${v.next.steps.map((s, i) => `<li><span class="mono">${i + 1}</span>${esc(s)}</li>`).join('')}</ol></div>
      <div data-o-refund>${this.refundMarkup(v)}</div>
      <label class="odlg-agree"><input type="checkbox" data-o-agree data-focus-key="agree"${this.agreed ? ' checked' : ''}>
        <span>${v.terms.dpa
          ? `${esc(t.before)}<a href="/terms" class="lnk" target="_blank" rel="noopener">${esc(t.terms)}</a>${esc(t.mid)}<a href="/dpa" class="lnk" target="_blank" rel="noopener">${esc(t.dpa)}</a>${esc(t.after)}`
          : esc(ORDER_COPY.termsPrivate).replace(t.terms, `<a href="/terms" class="lnk" target="_blank" rel="noopener">${esc(t.terms)}</a>`)}</span></label>
      ${v.consent ? `<label class="odlg-agree"><input type="checkbox" data-o-consent data-focus-key="consent"${this.consented ? ' checked' : ''}><span>${esc(v.consent.text)}</span></label>` : ''}
      <label class="odlg-agree"><input type="checkbox" data-o-optout data-focus-key="optout"${this.optOut ? ' checked' : ''}><span>${esc(ORDER_COPY.marketingOptOut)}</span></label>
      <p class="odlg-status${this.statusErr ? ' err' : ''}" role="status" aria-live="polite" data-o-status>${esc(this.status)}</p>
      <div class="odlg-foot"><span class="odlg-inv">${esc(v.invoiceTo)} · <a href="/account/billing" class="lnk">${esc(ORDER_COPY.edit)}</a></span>
        <div class="acts">${cancel}<button type="submit" class="btn bp" data-o-continue data-focus-key="continue"${this.canContinue() ? '' : ' disabled'}>${esc(ORDER_COPY.cont)}</button></div></div>
    </form>`;
  }

  private quoteMarkup(v: OrderDialogView): string {
    const lines = v.lines.map((l) => `<div class="ol-row" data-testid="order-line">
        <div class="ol-main"><span class="ol-name"><span class="mono">${esc(l.name)}</span> · Size <b>${esc(l.size)}</b></span>
        ${l.meta ? `<span class="ol-meta">${esc(l.meta)}</span>` : ''}
        ${l.guarantee ? `<span class="ol-g${l.guarantee.offered ? ' on' : ''}" data-testid="${l.guarantee.offered ? 'order-guarantee' : 'order-guarantee-condition'}">${l.guarantee.offered ? iconSvg('shield', 15, 1.8) : ''}${esc(l.guarantee.text)}</span>` : ''}</div>
        <span class="mono ol-amt">${esc(l.amount)}</span></div>`).join('');
    const vat = v.vat ? `<div class="ol-row ol-sum" data-testid="order-vat"><span>${esc(v.vat.label)}</span><span class="mono">${esc(v.vat.value)}</span></div>` : '';
    return `${lines}
      ${vat}
      <div class="ol-total"><div class="ol-tl"><span class="ol-tk">${esc(v.total.label)}</span><span class="ol-ts">${esc(v.total.sub)}</span></div><span class="mono ol-tv" data-testid="order-total">${esc(v.total.value)}</span></div>
      ${v.taxNote ? `<p class="ol-note" data-testid="order-tax-note">${esc(v.taxNote)}</p>` : ''}`;
  }

  private refundMarkup(v: OrderDialogView): string {
    return v.refund ? `<p class="odlg-g">${iconSvg('shield', 18, 1.8)}<span>${esc(v.refund)}</span></p>` : '';
  }
}

/** Opens the order dialog for these workflows; focus returns to `opener` when it closes. */
export function openOrderDialog(rows: DialogRow[], opener: HTMLElement | null = null): void {
  if (!rows.length || document.querySelector('dialog.odlg')) return;
  new OrderDialog(rows, opener);
}
