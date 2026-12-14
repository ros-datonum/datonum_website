// "Refund order" in the back office's order panel (plan 4, Task 9; board Backoffice-Refund): one click runs the three steps (Stripe
// refund, the Holded corrective invoice, the status and the client's email), each logged on the order. Three reasons map to the API's
// `guarantee`, `partial` and `other`. The amounts come from the server (order detail `refundable`: what is left, and the guarantee's
// default); the browser sends no money for guarantee and other, and for partial only what the admin typed, which the server checks
// again (409 exceeds_remaining shows inline). A 409 `failed_refund_has_credit_note` means a failed refund already holds a Holded
// credit note: the dialog offers to retry that refund, or (after a second confirm) to refund with a new credit note. Every value
// goes through esc(). Focus handling follows ClaimDialog: the first control on open, kept across redraws, restored by the opener.
import { AdminApiError, adminPost } from '../lib/adminApi';
import { adminDay, adminErrorText, parseMajor, type AdminOrderDetail } from '../lib/adminView';
import { iconSvg } from '../lib/icons';
import { formatMinor } from '../lib/quoteView';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

type Reason = 'guarantee' | 'partial' | 'other';
class BadAmount extends Error {}
type Held = { refundId: string; confirming: boolean };

class AdminRefundDialog {
  private readonly el: HTMLDialogElement;
  private reason: Reason;
  private amount = '';
  private note = '';
  private held: Held | null = null;
  private sending = false;
  private status = '';
  private closed = false;
  private readonly money: (m: number) => string;

  constructor(private readonly d: AdminOrderDetail, private readonly onClosed: (done: boolean) => void) {
    this.money = (m) => formatMinor(m, d.currency);
    this.reason = d.refundable.guaranteeMinor !== null ? 'guarantee' : 'other';
    this.el = document.createElement('dialog');
    this.el.className = 'odlg ard';
    this.el.setAttribute('aria-labelledby', 'ard-h');
    let done = false;
    this.el.addEventListener('click', (e) => {
      if (this.sending) return;
      const t = e.target as HTMLElement;
      if (t.closest('[data-r-close]')) return this.el.close();
      if (t.closest('[data-r-retry]')) return void this.run(() => this.retryHeld()).then((ok) => ok && ((done = true), this.el.close()));
      if (t.closest('[data-r-new]') && this.held) {
        this.held.confirming = true;
        this.status = '';
        return this.render('confirm-new');
      }
      if (t.closest('[data-r-back]') && this.held) {
        this.held.confirming = false;
        return this.render('new');
      }
      if (t.closest('[data-r-confirm]')) return void this.run(() => this.send(true)).then((ok) => ok && ((done = true), this.el.close()));
    });
    this.el.addEventListener('change', (e) => {
      const t = e.target as HTMLInputElement;
      if (t.name === 'ard-reason') {
        this.reason = t.value as Reason;
        this.status = '';
        this.render(t.value === 'partial' ? 'amount' : `reason-${t.value}`);
      }
    });
    this.el.addEventListener('input', (e) => {
      const t = e.target as HTMLInputElement | HTMLTextAreaElement;
      if (t.hasAttribute('data-r-amount')) {
        this.amount = t.value;
        // Only the button's label follows the field: a full redraw would drop the caret.
        const b = this.el.querySelector('[data-r-submit]');
        if (b) b.textContent = this.submitLabel();
      }
      if (t.hasAttribute('data-r-note')) this.note = t.value;
    });
    this.el.addEventListener('submit', (e) => {
      e.preventDefault();
      if (this.held) return;
      void this.run(() => this.send(false)).then((ok) => {
        if (ok) {
          done = true;
          this.el.close();
        }
      });
    });
    this.el.addEventListener('cancel', (e) => {
      if (this.sending) e.preventDefault();
    });
    this.el.addEventListener('close', () => {
      this.closed = true;
      this.el.remove();
      this.onClosed(done);
    });
    document.body.append(this.el);
    this.render();
    this.el.showModal();
    this.el.querySelector<HTMLElement>('input[name="ard-reason"]:checked')?.focus();
  }

  /** The amount the primary button names: the server's figure, or what the admin typed for a partial refund. */
  private amountMinor(): number | null {
    if (this.reason === 'guarantee') return this.d.refundable.guaranteeMinor;
    if (this.reason === 'other') return this.d.refundable.leftMinor;
    return parseMajor(this.amount);
  }
  private submitLabel(): string {
    const m = this.amountMinor();
    return m ? `Refund ${this.money(m)}` : 'Refund';
  }

  /** Runs `fn` with the controls disabled; true when it succeeded, otherwise its error is shown (or the held-refund view). */
  private async run(fn: () => Promise<void>): Promise<boolean> {
    if (this.sending) return false;
    this.sending = true;
    this.status = 'Refunding…';
    this.render('submit');
    try {
      await fn();
      this.sending = false;
      return true;
    } catch (err) {
      this.sending = false;
      if (this.closed) return false;
      const code = err instanceof BadAmount ? 'bad_request' : err instanceof AdminApiError ? err.adminCode : 'server_error';
      const refundId = err instanceof AdminApiError ? err.refundId : undefined;
      this.status = err instanceof BadAmount ? 'Enter an amount, for example 84.10.' : adminErrorText(code);
      if (code === 'failed_refund_has_credit_note' && typeof refundId === 'string') {
        this.held = { refundId, confirming: false };
        this.status = '';
        this.render('retry');
        return false;
      }
      this.render(this.held ? (this.held.confirming ? 'confirm-new' : 'retry') : 'submit');
      return false;
    }
  }

  private async send(newCreditNote: boolean): Promise<void> {
    const body: Record<string, unknown> = { reason: this.reason };
    if (this.reason === 'partial') {
      const m = parseMajor(this.amount);
      if (!m) throw new BadAmount();
      body.amountMinor = m;
    }
    const note = this.note.trim();
    if (note) body.note = note;
    if (newCreditNote) body.newCreditNote = true;
    await adminPost(`/orders/${encodeURIComponent(this.d.id)}/refund`, body);
  }

  private async retryHeld(): Promise<void> {
    await adminPost(`/refunds/${encodeURIComponent(this.held!.refundId)}/retry`, {});
  }

  private render(key?: string): void {
    const had = (this.el.querySelector<HTMLElement>(':focus') ?? null)?.getAttribute('data-focus-key') ?? null;
    const d = this.d;
    const off = this.sending ? ' disabled' : '';
    const sizes = d.lines.map((l) => (l.size === 'custom' ? 'Custom quote' : `Size ${l.size}`));
    const summary = `${d.companyName} · ${d.lines.map((l) => l.name).join(', ')} · ${[...new Set(sizes)].join(', ')} · ${this.money(d.totalMinor)} paid by card${d.paidAt !== null ? ` on ${adminDay(d.paidAt)}` : ''}`;
    const head = `<div class="odlg-head"><div><h2 id="ard-h">Refund order #${d.number}</h2><p class="odlg-sub" data-testid="refund-summary">${esc(summary)}</p></div>
        <button type="button" class="odlg-x" data-r-close data-focus-key="close" aria-label="Close"${off}>${iconSvg('close', 18, 1.6)}</button></div>`;
    const statusLine = `<p class="odlg-status${this.status && !this.sending ? ' err' : ''}" role="status" aria-live="polite" data-testid="refund-status">${esc(this.status)}</p>`;

    if (this.held) {
      const h = this.held;
      this.el.innerHTML = `<form class="odlg-in" novalidate data-testid="refund-held">${head}
        ${h.confirming
    ? `<p class="odlg-msg">A new credit note means Holded gets a second corrective invoice for this order, next to the one the failed refund holds. Only do this if that credit note is wrong or unusable.</p>
        ${statusLine}<div class="odlg-foot end"><div class="acts"><button type="button" class="btn ghost" data-r-back data-focus-key="back"${off}>Back</button>
          <button type="button" class="btn danger" data-r-confirm data-focus-key="confirm-new"${off}>Yes, refund with a new credit note</button></div></div>`
    : `<p class="odlg-msg">A failed refund of this order already holds a credit note in Holded. Retrying it sends the money again and reuses that credit note, so there is no second one.</p>
        ${statusLine}<div class="odlg-foot end"><div class="acts"><button type="button" class="btn ghost" data-r-close data-focus-key="cancel"${off}>Cancel</button>
          <button type="button" class="btn ghost" data-r-new data-focus-key="new"${off}>Refund with a new credit note</button>
          <button type="button" class="btn bp" data-r-retry data-focus-key="retry"${off}>Retry that refund</button></div></div>`}
      </form>`;
      return this.focus(key ?? had);
    }

    const opt = (r: Reason, title: string, sub: string, disabled = false) => `<label class="ard-opt${this.reason === r ? ' on' : ''}${disabled ? ' dis' : ''}">
        <input type="radio" name="ard-reason" value="${r}" data-focus-key="reason-${r}"${this.reason === r ? ' checked' : ''}${disabled || this.sending ? ' disabled' : ''}>
        <span><b>${esc(title)}</b><span class="ard-sub">${esc(sub)}</span></span></label>`;
    const claim = d.claims.find((c) => c.status === 'open') ?? d.claims[d.claims.length - 1];
    const g = d.refundable.guaranteeMinor;
    const gSub = g === null
      ? 'No line of this order is covered by the guarantee.'
      : `${d.saving ? `Saved ${this.money(d.saving.savedMinor)} of ${this.money(d.totalMinor)} in ${d.guaranteeDays} days.` : `Covers ${this.money(g)}.`}${claim ? ` Requested by the client on ${adminDay(claim.at)}.` : ''}`;
    const amount = this.amountMinor();
    const full = amount !== null && amount === d.totalMinor;
    const steps = [
      `Refund ${amount ? this.money(amount) : 'the amount'} to the card in Stripe`,
      `Create a corrective invoice (factura rectificativa) in Holded${d.holdedInvoiceNumber ? ` for ${d.holdedInvoiceNumber}` : ''}`,
      full ? 'Set the order to Refunded and email the client' : 'Log the refund on the order and email the client',
    ];
    this.el.innerHTML = `<form class="odlg-in" novalidate>${head}
      <div class="ard-opts" role="radiogroup" aria-label="Reason">
        ${opt('guarantee', 'Guarantee, full refund', gSub, g === null)}
        ${opt('partial', 'Partial refund', `Enter an amount, up to ${this.money(d.refundable.leftMinor)}.`)}
        ${this.reason === 'partial' ? `<label class="ard-amt"><span>Amount (${esc(d.currency)})</span>
          <input class="inp mono" type="text" inputmode="decimal" data-r-amount data-focus-key="amount" value="${esc(this.amount)}" autocomplete="off"${off}></label>` : ''}
        ${opt('other', 'Other reason', 'Cancelled before work started, or a mistake.')}
      </div>
      <ol class="ard-steps" data-testid="refund-steps">${steps.map((s, i) => `<li><span class="mono">${i + 1}</span>${esc(s)}</li>`).join('')}</ol>
      <label class="ard-note"><span>Internal note</span><textarea class="inp" data-r-note data-focus-key="note" maxlength="500"${off}>${esc(this.note)}</textarea></label>
      ${statusLine}
      <div class="odlg-foot end"><div class="acts"><button type="button" class="btn ghost" data-r-close data-focus-key="cancel"${off}>Cancel</button>
        <button type="submit" class="btn bp" data-r-submit data-focus-key="submit"${off}>${esc(this.submitLabel())}</button></div></div>
    </form>`;
    this.focus(key ?? had);
  }

  private focus(want: string | null): void {
    const again = want ? this.el.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(want)}"]:not([disabled])`) : null;
    // While sending every control is disabled: focus waits on the dialog itself, never on <body>.
    if (again) again.focus();
    else if (this.sending) {
      this.el.tabIndex = -1;
      this.el.focus();
    } else this.el.querySelector<HTMLElement>('input[name="ard-reason"]:checked, [data-r-retry]')?.focus();
  }
}

/** Opens the refund dialog for `order`; `onClosed` gets true when a refund (or the retry of the held one) was queued. */
export function openAdminRefundDialog(order: AdminOrderDetail, onClosed: (queued: boolean) => void): void {
  if (document.querySelector('dialog.ard')) return;
  new AdminRefundDialog(order, onClosed);
}
