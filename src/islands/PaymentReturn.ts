// <payment-return>: the banner at the top of the Orders page when Stripe sends the client back (board Portal-Payment).
//   ?paid={orderId}&session_id={id}  -> one GET /api/orders/:id (number, lines, total, email) and one
//                                       POST /api/orders/:id/confirm-payment; paid → "Payment received", pending → "We’re
//                                       confirming your payment" until the stream's `order` event for this order says it moved;
//                                       not_paid → the declined state; a paid order cancelled or refunded since →
//                                       "This order was canceled" / "This order was refunded" with a link to it (Task 11).
//   ?cancelled={orderId}             -> one GET /api/orders/:id → "Payment canceled".
// "See the invoice" goes to the order's entry in the invoices table (Invoices and billing, Task 8).
// When the order's `invoice` event arrives (the Holded invoice exists, Task 7), a paid banner adds "See the invoice"; no
// request is made for it.
// No polling (R25): the board's "checks again after a few seconds" is the stream. The first load waits for the portal shell's
// first live signal, so an event between the load and the subscription is not lost; after a reconnect, while still waiting,
// the order is read once more. The query string is removed with history.replaceState once it has been read.
// "Try again" / "Continue to payment" open Stripe Checkout again (POST /api/orders/:id/checkout). Copy: src/lib/orderView.ts.
import { ApiError, confirmPayment, getOrder, startCheckout } from '../lib/api';
import { iconSvg } from '../lib/icons';
import { onLive } from '../lib/live';
import { PAYMENT_BANNER_EVENT, PAYMENT_COPY, paymentStateFor, paymentView, readPaymentReturn, type OrderDetail, type PaymentState } from '../lib/orderView';
import { SITE_SETTINGS } from '../config/siteSettings';
/** Delivery days, the past-inputs range and the upload cap. */
const SETTINGS = SITE_SETTINGS;


const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

class PaymentReturn extends HTMLElement {
  private ret: ReturnType<typeof readPaymentReturn> = null;
  private order: OrderDetail | null = null;
  private state: PaymentState | null = null;
  private started = false;
  private paying = false;
  private status = '';
  private invoiced = false;

  connectedCallback(): void {
    this.ret = readPaymentReturn(location.search);
    if (!this.ret) return;
    this.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('[data-pay]')) void this.pay();
    });
    onLive((sig) => {
      const ret = this.ret!;
      if (sig.type === 'order' && sig.orderId === ret.orderId && sig.change === 'invoice') {
        this.invoiced = true;
        if (this.state === 'paid') this.draw();
        return;
      }
      if (sig.type === 'order' && sig.orderId === ret.orderId) {
        // The order moved: paid (the webhook, or another tab's confirm) shows "Payment received"; a cancelled or refunded order
        // says so, whatever the banner showed (Task 11), and never "Try again". The order read may still be in flight: when it
        // lands, start() redraws the banner with the order line.
        const next = paymentStateFor(sig.status);
        const ended = next === 'order_cancelled' || next === 'order_refunded';
        // Focus stays where the client is working (the cancel on the order's card, say); the banner is a polite live region.
        const away = !!document.activeElement?.closest('orders-list, dialog');
        if (next && next !== this.state && (ended || this.state === 'pending' || this.state === 'error' || (this.state === null && ret.kind === 'paid'))) this.show(next, !away);
        return;
      }
      if (sig.type !== 'reconnect') return;
      if (!this.started) void this.start();
      else if (this.state === 'pending' || this.state === 'error') void this.recheck();
    });
  }

  private async start(): Promise<void> {
    this.started = true;
    const ret = this.ret!;
    // When the read lands after a state is already drawn (a stream event can beat it), the banner is drawn again with the
    // order line (number, fixes, total, delivery days).
    const order = getOrder(ret.orderId)
      .then((o) => {
        this.order = o;
        if (this.state) this.draw();
      })
      .catch(() => null);
    if (ret.kind === 'cancelled') {
      this.clearQuery();
      await order;
      return this.show('cancelled');
    }
    let state: PaymentState;
    try {
      state = await confirmPayment(ret.orderId, ret.sessionId);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'signed_out') return; // the portal shell sends the visitor to /sign-in
      state = 'error';
    }
    this.clearQuery();
    await order;
    // A stream event may have said "paid" while the confirm was in flight.
    if (this.state !== 'paid') this.show(state);
  }

  /** After a stream reconnect while waiting: one read of the order, in case its event was missed. */
  private async recheck(): Promise<void> {
    try {
      const o = await getOrder(this.ret!.orderId);
      this.order = o;
      const next = paymentStateFor(o.status);
      if (next && next !== this.state) this.show(next);
    } catch {
      // Stay as is; the next event or reconnect tries again.
    }
  }

  private clearQuery(): void {
    history.replaceState(history.state, '', location.pathname + location.hash);
  }

  private async pay(): Promise<void> {
    if (this.paying) return;
    this.paying = true;
    this.status = '';
    this.draw();
    try {
      const { url } = await startCheckout(this.ret!.orderId);
      location.assign(url);
    } catch (err) {
      this.paying = false;
      // Stripe already has a completed payment for this order: say so (with the link to the order), not "try again".
      if (err instanceof ApiError && err.code === 'already_paid') return this.show('paid');
      this.status = PAYMENT_COPY.payFailed;
      this.draw();
    }
  }

  private show(state: PaymentState, focus = true): void {
    this.state = state;
    this.status = '';
    // The page's empty state ("No orders yet") would contradict the banner.
    const empty = document.querySelector<HTMLElement>('[data-orders-empty]');
    if (empty) empty.hidden = true;
    this.draw();
    if (focus && state !== 'pending' && state !== 'error') this.querySelector<HTMLElement>('h2')?.focus();
  }

  private draw(): void {
    if (!this.state) return;
    // A redraw replaces every node of the banner (a stream event, the order read landing, the invoice link): when keyboard
    // focus was in it (its heading after show(), or a button), it goes to the new heading, never back to <body> (review r-1).
    const active = document.activeElement;
    const hadFocus = !!active && active !== document.body && this.contains(active);
    const v = paymentView(this.state, this.order, SETTINGS, this.invoiced);
    const icon = v.tone === 'ok' ? iconSvg('check', 24, 1.5) : v.tone === 'warn' ? iconSvg('alert', 22, 1.5) : iconSvg('doc', 22, 1.5);
    const actions = v.actions.map((a, i) => {
      const cls = i === 0 ? 'btn bp' : 'btn btnq';
      return 'pay' in a
        ? `<button type="button" class="${cls}" data-pay${this.paying ? ' disabled' : ''}>${esc(a.label)}</button>`
        : `<a class="${cls}" href="${esc(a.href)}">${esc(a.label)}</a>`;
    }).join('');
    this.hidden = false;
    this.innerHTML = `<section class="card pay pay-${v.tone}" data-state="${v.state}">
      <div class="pay-head"><span class="pay-ico">${icon}</span><div>
        <h2 tabindex="-1">${esc(v.title)}</h2>${v.text ? `<p>${esc(v.text)}</p>` : ''}</div></div>
      ${v.need ? `<div class="pay-need"><p class="pay-nt">${esc(v.need.title)}</p><p>${esc(v.need.text)}</p>
        <a class="btn bp" href="${esc(v.need.action.href)}">${iconSvg('upload', 18, 1.5)}${esc(v.need.action.label)}</a></div>` : ''}
      ${actions ? `<div class="acts">${actions}</div>` : ''}
      ${v.foot ? `<p class="pay-foot">${esc(v.foot)}</p>` : ''}
      ${v.link ? `<a class="lnk" href="${esc(v.link.href)}">${esc(v.link.label)}</a>` : ''}
      ${v.invoice ? `<a class="lnk" href="${esc(v.invoice.href)}" data-invoice>${esc(v.invoice.label)}</a>` : ''}
      <p class="note err" role="alert"${this.status ? '' : ' hidden'}>${esc(this.status)}</p>
    </section>`;
    if (hadFocus) this.querySelector<HTMLElement>('h2')?.focus();
    // The orders list below gives up its primary button while this banner has one (one primary per page).
    window.dispatchEvent(new Event(PAYMENT_BANNER_EVENT));
  }
}

customElements.define('payment-return', PaymentReturn);
