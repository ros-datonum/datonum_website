// <payment-return>: the banner at the top of the Orders page when Stripe sends the client back (board Portal-Payment).
//   ?paid={orderId}&session_id={id}  -> one GET /api/orders/:id (number, lines, total, email) and one
//                                       POST /api/orders/:id/confirm-payment; paid → "Payment received", pending → "We’re
//                                       confirming your payment" until the stream's `order` event for this order says it moved;
//                                       not_paid → the declined state.
//   ?cancelled={orderId}             -> one GET /api/orders/:id → "Payment cancelled".
// No polling (R25): the board's "checks again after a few seconds" is the stream. The first load waits for the portal shell's
// first live signal, so an event between the load and the subscription is not lost; after a reconnect, while still waiting,
// the order is read once more. The query string is removed with history.replaceState once it has been read.
// "Try again" / "Continue to payment" open Stripe Checkout again (POST /api/orders/:id/checkout). Copy: src/lib/orderView.ts.
import { ApiError, confirmPayment, getOrder, startCheckout } from '../lib/api';
import { iconSvg } from '../lib/icons';
import { onLive } from '../lib/live';
import { PAYMENT_COPY, paymentView, readPaymentReturn, type OrderDetail, type PaymentState } from '../lib/orderView';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

class PaymentReturn extends HTMLElement {
  private ret: ReturnType<typeof readPaymentReturn> = null;
  private order: OrderDetail | null = null;
  private state: PaymentState | null = null;
  private started = false;
  private paying = false;
  private status = '';

  connectedCallback(): void {
    this.ret = readPaymentReturn(location.search);
    if (!this.ret) return;
    this.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('[data-pay]')) void this.pay();
    });
    onLive((sig) => {
      const ret = this.ret!;
      if (sig.type === 'order' && sig.orderId === ret.orderId && sig.status !== 'pending_payment') {
        // The payment went through (the webhook, or another tab's confirm): show it; the order line is already known.
        if (this.state === 'pending' || this.state === 'error' || (this.state === null && ret.kind === 'paid')) this.show('paid');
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
    const order = getOrder(ret.orderId).then((o) => (this.order = o)).catch(() => null);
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
      if (o.status !== 'pending_payment' && this.state !== 'paid') this.show('paid');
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
    } catch {
      this.paying = false;
      this.status = PAYMENT_COPY.payFailed;
      this.draw();
    }
  }

  private show(state: PaymentState): void {
    this.state = state;
    // The page's empty state ("No orders yet") would contradict the banner.
    const empty = document.querySelector<HTMLElement>('[data-orders-empty]');
    if (empty) empty.hidden = true;
    this.draw();
    if (state === 'paid' || state === 'not_paid' || state === 'cancelled') this.querySelector<HTMLElement>('h2')?.focus();
  }

  private draw(): void {
    if (!this.state) return;
    const v = paymentView(this.state, this.order);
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
      <p class="note err" role="alert"${this.status ? '' : ' hidden'}>${esc(this.status)}</p>
    </section>`;
  }
}

customElements.define('payment-return', PaymentReturn);
