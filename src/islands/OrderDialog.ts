// The order dialog (board Portal-Dialogs #2): "Order 2 fixes" from the Workflows selection bar, "Order fix" from the report.
// It shows the server's quote (POST /api/orders/quote, one request when it opens and one per change the reader makes: the
// stated monthly spend, or "Try again"; never on a timer) and creates the order (POST /api/orders). The browser sends ids, the
// currency and the stated spend, never a price. The order currency is the billing row's (QA19), whatever the site switch shows. Pure view logic and copy: src/lib/orderView.ts. Every name goes through esc().
import { ApiError, createOrder, getBilling, quoteOrder, sendEvent, type Billing } from '../lib/api';
import { currencyFor } from '../lib/currency';
import { iconSvg } from '../lib/icons';
import { ORDER_COPY, orderDialogView, orderTitle, quoteErrorText, type DialogRow, type ServerQuote } from '../lib/orderView';
import type { Currency } from '../lib/scanner/summary';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const BAD_SPEND = 'Enter an amount, like 1,200.';

type Phase = 'loading' | 'ready' | 'billing' | 'error' | 'creating';

/** "1,200" or "1 200" → 1200; "" → undefined (no stated spend); anything else → null (invalid). */
export function parseSpend(text: string): number | undefined | null {
  const t = text.replace(/[\s,]/g, '');
  if (!t) return undefined;
  if (!/^\d{1,8}(\.\d{1,2})?$/.test(t)) return null;
  return Number(t);
}

class OrderDialog {
  private readonly el: HTMLDialogElement;
  private phase: Phase = 'loading';
  private quote: ServerQuote | null = null;
  private billing: Billing | null = null;
  private error = '';
  private status = '';
  private agreed = false;
  private spendText = '';
  private spendError = false;
  /** The stated spend of the last quote request, so an unchanged field sends nothing. */
  private sentSpend: number | undefined = undefined;
  /** Only the newest quote request's answer is shown. */
  private seq = 0;
  /** The billing row's currency, known once the billing details have loaded. */
  private currency: Currency = 'USD';

  constructor(
    private readonly rows: DialogRow[],
    private readonly opener: HTMLElement | null,
  ) {
    this.el = document.createElement('dialog');
    this.el.className = 'odlg';
    this.el.setAttribute('aria-labelledby', 'odlg-h');
    this.el.addEventListener('click', (e) => this.onClick(e));
    this.el.addEventListener('change', (e) => this.onChange(e));
    this.el.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.create();
    });
    this.el.addEventListener('close', () => {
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
    try {
      this.billing = await getBilling();
    } catch {
      this.phase = 'error';
      this.error = quoteErrorText('server_error');
      return this.render();
    }
    if (!this.billing) {
      this.phase = 'billing';
      return this.render();
    }
    this.currency = this.billing.currency ?? currencyFor(this.billing.country);
    await this.requote();
  }

  private async requote(): Promise<void> {
    const mine = ++this.seq;
    const spend = parseSpend(this.spendText);
    this.sentSpend = spend ?? undefined;
    this.status = '';
    if (this.phase !== 'ready') this.phase = 'loading';
    this.render();
    try {
      const q = await quoteOrder({ workflowIds: this.rows.map((r) => r.id), currency: this.currency, ...(this.sentSpend === undefined ? {} : { statedMonthlySpend: this.sentSpend }) });
      if (mine !== this.seq) return;
      this.quote = q;
      this.phase = 'ready';
    } catch (err) {
      if (mine !== this.seq) return;
      const code = err instanceof ApiError ? err.code : 'server_error';
      this.phase = code === 'billing_required' ? 'billing' : 'error';
      this.error = quoteErrorText(code);
    }
    this.render();
  }

  private async create(): Promise<void> {
    if (this.phase !== 'ready' || !this.agreed || this.spendError) return;
    this.phase = 'creating';
    this.status = ORDER_COPY.creating;
    this.render();
    try {
      await createOrder({ workflowIds: this.rows.map((r) => r.id), currency: this.currency, ...(this.sentSpend === undefined ? {} : { statedMonthlySpend: this.sentSpend }) });
      // Payment (Task 6) takes over from here; until then the order waits on the Orders page.
      location.assign('/account/orders');
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'server_error';
      if (code === 'billing_required') this.phase = 'billing';
      else if (code === 'not_found' || code === 'not_orderable' || code === 'currency_mismatch') this.phase = 'error';
      else this.phase = 'ready';
      this.error = quoteErrorText(code);
      this.status = this.phase === 'ready' ? quoteErrorText('create_failed') : '';
      this.render();
    }
  }

  /* ---------- events ---------- */

  private onClick(e: Event): void {
    const t = (e.target as HTMLElement).closest<HTMLElement>('[data-o-close],[data-o-cancel],[data-o-retry]');
    if (!t) return;
    // "Try again" reloads the billing details too: a currency_mismatch means they changed since the dialog opened.
    if (t.hasAttribute('data-o-retry')) void this.start();
    else this.el.close();
  }

  private onChange(e: Event): void {
    const t = e.target as HTMLInputElement;
    if (t.hasAttribute('data-o-agree')) {
      this.agreed = t.checked;
      const btn = this.el.querySelector<HTMLButtonElement>('[data-o-continue]');
      if (btn) btn.disabled = !this.canContinue();
      return;
    }
    if (t.hasAttribute('data-o-spend')) {
      this.spendText = t.value;
      const v = parseSpend(t.value);
      this.spendError = v === null;
      if (this.spendError) return this.render();
      // One request per committed change, and none when the number is the one already priced.
      if (v !== this.sentSpend) void this.requote();
      else this.render();
    }
  }

  private canContinue(): boolean {
    return this.phase === 'ready' && this.agreed && !this.spendError;
  }

  /* ---------- rendering ---------- */

  private render(): void {
    const key = (this.el.querySelector<HTMLElement>(':focus') ?? null)?.getAttribute('data-focus-key') ?? null;
    this.el.innerHTML = this.markup();
    const again = key ? this.el.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]`) : null;
    (again ?? this.el.querySelector<HTMLElement>('[data-o-close]'))?.focus();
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
    if (this.phase === 'error' || !this.quote || !this.billing) {
      return `<div class="odlg-in">${head}<p class="odlg-msg err" role="alert">${esc(this.error)} <button type="button" class="linkbtn" data-o-retry data-focus-key="retry">${esc(ORDER_COPY.retry)}</button></p>
        <div class="odlg-foot end"><div class="acts">${cancel}</div></div></div>`;
    }
    const v = orderDialogView(this.quote, this.rows, this.billing, this.currency);
    const lines = v.lines.map((l) => `<div class="ol-row" data-testid="order-line">
        <div class="ol-main"><span class="ol-name"><span class="mono">${esc(l.name)}</span> · Size <b>${esc(l.size)}</b></span>
        ${l.meta ? `<span class="ol-meta">${esc(l.meta)}</span>` : ''}
        ${l.guarantee ? `<span class="ol-g${l.guarantee.offered ? ' on' : ''}" data-testid="${l.guarantee.offered ? 'order-guarantee' : 'order-guarantee-condition'}">${l.guarantee.offered ? iconSvg('shield', 15, 1.8) : ''}${esc(l.guarantee.text)}</span>` : ''}</div>
        <span class="mono ol-amt">${esc(l.amount)}</span></div>`).join('');
    const vat = v.vat ? `<div class="ol-row ol-sum" data-testid="order-vat"><span>${esc(v.vat.label)}</span><span class="mono">${esc(v.vat.value)}</span></div>` : '';
    const spend = v.spendField
      ? `<div class="odlg-spend"><label class="odlg-label" for="odlg-spend">${esc(ORDER_COPY.spendLabel)}</label>
        <div class="odlg-spend-row"><span class="mono odlg-cur" aria-hidden="true">${esc(this.currency)}</span>
        <input id="odlg-spend" class="inp mono" inputmode="decimal" autocomplete="off" value="${esc(this.spendText)}" data-o-spend data-focus-key="spend"
          aria-describedby="odlg-spend-hint${this.spendError ? ' odlg-spend-err' : ''}"${this.spendError ? ' aria-invalid="true"' : ''}></div>
        ${this.spendError ? `<span class="odlg-err" id="odlg-spend-err" role="alert">${esc(BAD_SPEND)}</span>` : ''}
        <p class="odlg-hint" id="odlg-spend-hint">${esc(ORDER_COPY.spendHint)}</p></div>`
      : '';
    const t = ORDER_COPY.terms;
    return `<form class="odlg-in" data-o-form novalidate>${head}
      <div class="ol">${lines}
        <div class="ol-row ol-sum"><span>${esc(v.discount.label)}</span><span class="mono">${esc(v.discount.value)}</span></div>
        ${vat}
        <div class="ol-total"><div class="ol-tl"><span class="ol-tk">${esc(v.total.label)}</span><span class="ol-ts">${esc(v.total.sub)}</span></div><span class="mono ol-tv" data-testid="order-total">${esc(v.total.value)}</span></div>
        ${v.taxNote ? `<p class="ol-note" data-testid="order-tax-note">${esc(v.taxNote)}</p>` : ''}
      </div>
      ${spend}
      <div class="odlg-next"><p class="odlg-nt">${esc(v.next.title)}</p>
        <ol>${v.next.steps.map((s, i) => `<li><span class="mono">${i + 1}</span>${esc(s)}</li>`).join('')}</ol></div>
      ${v.refund ? `<p class="odlg-g">${iconSvg('shield', 18, 1.8)}<span>${esc(v.refund)}</span></p>` : ''}
      <label class="odlg-agree"><input type="checkbox" data-o-agree data-focus-key="agree"${this.agreed ? ' checked' : ''}>
        <span>${esc(t.before)}<a href="/terms" class="lnk" target="_blank" rel="noopener">${esc(t.terms)}</a>${esc(t.mid)}<a href="/dpa" class="lnk" target="_blank" rel="noopener">${esc(t.dpa)}</a>${esc(t.after)}</span></label>
      <p class="odlg-status${this.status && this.phase === 'ready' ? ' err' : ''}" role="status" aria-live="polite">${esc(this.status)}</p>
      <div class="odlg-foot"><span class="odlg-inv">${esc(v.invoiceTo)} · <a href="/account/billing" class="lnk">${esc(ORDER_COPY.edit)}</a></span>
        <div class="acts">${cancel}<button type="submit" class="btn bp" data-o-continue data-focus-key="continue"${this.canContinue() ? '' : ' disabled'}>${esc(ORDER_COPY.cont)}</button></div></div>
    </form>`;
  }
}

/** Opens the order dialog for these workflows; focus returns to `opener` when it closes. */
export function openOrderDialog(rows: DialogRow[], opener: HTMLElement | null = null): void {
  if (!rows.length || document.querySelector('dialog.odlg')) return;
  new OrderDialog(rows, opener);
}
