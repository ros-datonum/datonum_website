// The guarantee claim panel (board Portal-Delivery #3): "Ask for your money back" on the Orders page opens it for an order the
// guarantee applies to (claimView in src/lib/orderView.ts, computed when the page loads and on the order's events, never on a
// timer). The four figures, the refund sentence ("within 5 working days" from REFUND_DAYS), an optional message and "Request
// refund" (POST /api/orders/:id/claim). The server checks terms §9 again; 409 not_eligible or claim_open close the panel and the
// page reads the order again. The order's `claim` event redraws the card with "We got your refund request". Every value goes
// through esc().
import { ApiError, fileClaim } from '../lib/api';
import { iconSvg } from '../lib/icons';
import { CLAIM_COPY, MAX_CLAIM_MESSAGE, claimView, type ClaimView, type OrderDetail } from '../lib/orderView';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

class ClaimDialog {
  private readonly el: HTMLDialogElement;
  private sending = false;
  private status = '';
  private message = '';
  private closed = false;

  constructor(
    private readonly order: OrderDetail,
    private readonly view: ClaimView,
    private readonly onClosed: (outcome: 'sent' | 'open' | 'stale' | null) => void,
  ) {
    this.el = document.createElement('dialog');
    this.el.className = 'odlg cdlg';
    this.el.setAttribute('aria-labelledby', 'cdlg-h');
    let outcome: 'sent' | 'open' | 'stale' | null = null;
    this.el.addEventListener('click', (e) => {
      if (this.sending) return;
      if ((e.target as HTMLElement).closest('[data-c-close]')) this.el.close();
    });
    this.el.addEventListener('input', (e) => {
      const t = e.target as HTMLTextAreaElement;
      if (t.hasAttribute('data-c-message')) this.message = t.value;
    });
    this.el.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.send().then((r) => {
        if (r) {
          outcome = r;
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
      this.onClosed(outcome);
    });
    document.body.append(this.el);
    this.render();
    this.el.showModal();
    this.el.querySelector<HTMLElement>('[data-c-message]')?.focus();
  }

  /** 'sent', 'open' (a claim was already in) or 'stale' (the guarantee no longer applies) closes the panel; null keeps it open. */
  private async send(): Promise<'sent' | 'open' | 'stale' | null> {
    if (this.sending) return null;
    this.sending = true;
    this.status = CLAIM_COPY.sending;
    this.render('submit');
    try {
      await fileClaim(this.order.id, this.message.slice(0, MAX_CLAIM_MESSAGE));
      this.sending = false;
      return 'sent';
    } catch (err) {
      this.sending = false;
      if (this.closed) return null;
      if (err instanceof ApiError && err.code === 'claim_open') return 'open';
      if (err instanceof ApiError && err.code === 'not_eligible') return 'stale';
      this.status = CLAIM_COPY.failed;
      this.render('submit');
      return null;
    }
  }

  private render(key?: string): void {
    const had = (this.el.querySelector<HTMLElement>(':focus') ?? null)?.getAttribute('data-focus-key') ?? null;
    const v = this.view;
    const at = v.note.indexOf(v.refund);
    const note = at >= 0 ? `${esc(v.note.slice(0, at))}<b class="mono">${esc(v.refund)}</b>${esc(v.note.slice(at + v.refund.length))}` : esc(v.note);
    const off = this.sending ? ' disabled' : '';
    this.el.innerHTML = `<form class="odlg-in" novalidate>
      <div class="odlg-head"><div><h2 id="cdlg-h">${esc(v.title)}</h2><p class="odlg-sub">${esc(v.sub)}</p></div>
        <button type="button" class="odlg-x" data-c-close data-focus-key="close" aria-label="${esc(CLAIM_COPY.close)}"${off}>${iconSvg('close', 18, 1.6)}</button></div>
      <dl class="cdlg-rows">${v.rows.map((r) => `<div class="cdlg-row"><dt>${esc(r.label)}</dt><dd class="mono">${esc(r.value)}</dd></div>`).join('')}</dl>
      <div class="cdlg-note"><span class="cdlg-ico">${iconSvg('shield', 18, 1.8)}</span><p>${note}</p></div>
      <label class="cdlg-field"><span>${esc(v.message)} <span class="cdlg-opt">${esc(v.optional)}</span></span>
        <textarea class="cdlg-text" data-c-message data-focus-key="message" maxlength="${MAX_CLAIM_MESSAGE}"${off}>${esc(this.message)}</textarea></label>
      <p class="odlg-status${this.status && !this.sending ? ' err' : ''}" role="status" aria-live="polite">${esc(this.status)}</p>
      <div class="odlg-foot end"><div class="acts"><button type="button" class="btn ghost" data-c-close data-focus-key="cancel"${off}>${esc(v.cancel)}</button>
        <button type="submit" class="btn bp" data-focus-key="submit"${off}>${esc(v.submit)}</button></div></div>
      <p class="cdlg-keep">${esc(v.keep)}</p>
    </form>`;
    const want = key ?? had;
    const again = want ? this.el.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(want)}"]:not([disabled])`) : null;
    // While sending every control is disabled: focus waits on the dialog itself, never on <body>.
    if (again) again.focus();
    else if (this.sending) {
      this.el.tabIndex = -1;
      this.el.focus();
    } else this.el.querySelector<HTMLElement>('[data-c-message]')?.focus();
  }
}

/**
 * Opens the claim panel for `order` when the guarantee applies now (claimView). `onClosed` gets 'sent' (the claim is in),
 * 'open' (one was already in), 'stale' (the guarantee no longer applies; also when the panel cannot open) or null (closed),
 * and places focus. The page reads the order again after anything but null.
 */
export function openClaimDialog(order: OrderDetail, onClosed: (outcome: 'sent' | 'open' | 'stale' | null) => void): void {
  if (document.querySelector('dialog.cdlg')) return;
  const view = claimView(order, Date.now());
  if (!view) return onClosed('stale');
  new ClaimDialog(order, view, onClosed);
}
