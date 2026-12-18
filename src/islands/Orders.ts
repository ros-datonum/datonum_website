// <orders-list>: the orders on the Orders page (board Portal, Orders): one card per order with the status, the timeline with
// dates, the "We need 10–20 past inputs" card while data is requested, the inputs sent, the deliverables once delivered, the
// provider invoice for the payback guarantee (P15), for a delivered order "Put it live" with "It’s live" (board Portal-Delivery
// #1), for a done one the result (#2) and, for an unpaid order, "Continue to payment". Task 11: "Cancel order" (with its
// question) while paid and no input has arrived, and "Ask for your money back" (board #3, src/islands/ClaimDialog.ts) while the
// guarantee claim is possible: worked out each time the cards are drawn (the load and each event), never on a timer. Plan 3b,
// Task 6: "Withdraw from contract" for an individual until the last withdrawal day (art. 11a CRD), with a confirm step that
// names where the acknowledgement goes; it too is judged when the cards are drawn, never on a timer.
// Loads once (GET /api/orders, every order with its details) on the portal shell's first live signal, then updates from the
// stream: an `order` event reads that one order (GET /api/orders/:id; the `invoice` change needs nothing here), a `quotes` event
// (a new or accepted custom quote, Task 13) and a reconnect read the list again. Nothing runs on a timer. Each card has the id `order-{id}`, the target of the payment
// banner's links and email 3. One primary button per page: the first card that waits for the client, unless the payment
// banner shows its own. Pure view logic and copy: src/lib/orderView.ts.
import { ApiError, acceptQuote, cancelOrder, getOrder, listOrders, markLive, startCheckout, uploadOrderFile, withdrawOrder } from '../lib/api';
import { iconSvg } from '../lib/icons';
import { onLive } from '../lib/live';
import { BILLING_CHANGED, CANCEL_COPY, CLAIM_COPY, ORDERS_COPY, ORDER_COPY, PAYMENT_BANNER_EVENT, PAYMENT_COPY, QUOTE_COPY, TERMS_CHANGED, COUNTRY_NOT_SERVED, VIES_UNAVAILABLE, WITHDRAWAL_CONSENT, WITHDRAW_COPY, liveRefusedText, orderCardView, pageActions, quoteCardView, uploadErrorText, type BuyerKind, type OrderCard, type OrderDetail, type QuoteCard, type QuoteItem } from '../lib/orderView';
import { SITE_SETTINGS } from '../config/siteSettings';
/** The upload cap and the Terms version the page shows (quote accept, F-r2). Delivery days and the inputs range come with each order. */
const SETTINGS = SITE_SETTINGS;

import { openClaimDialog } from './ClaimDialog';
import { openInputsDialog } from './InputsDialog';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

class OrdersList extends HTMLElement {
  private orders: OrderDetail[] = [];
  /** The open custom quotes (Task 13): each a row above the orders, with "Accept and pay" until it expires. */
  private quotes: QuoteItem[] = [];
  /** Quotes whose accept answered `billing_required`: their message carries the link to the billing page. */
  private needsBilling = new Set<string>();
  /** GET /api/orders' `buyer`: who the quote card's boxes are for (an individual also consents to start now); null before billing details. */
  private buyer: BuyerKind | null = null;
  /** GET /api/orders' `email`: the account email the withdrawal confirm step names. */
  private email: string | null = null;
  /** The boxes ticked on each quote row; "Accept and pay" waits for all of them. */
  /** The boxes on a quote row; `optout` is "Don't email me tips and offers" (plan 4), which the accept button does not wait for. */
  private ticks = new Map<string, { terms: boolean; consent: boolean; optout: boolean }>();
  private state: 'loading' | 'ready' | 'error' = 'loading';
  private loading: Promise<void> | null = null;
  private again = false;
  /** Orders named by events while the list was loading: read once it is in. */
  private stale = new Set<string>();
  /** Per-card messages (a failed upload or payment page). */
  private notes = new Map<string, { text: string; err: boolean }>();
  private busy = new Set<string>();
  /** Orders whose "Cancel order" question is open. */
  private confirming = new Set<string>();
  /** The order whose "Withdraw from contract" confirm step is open (one at a time). */
  private withdrawing: string | null = null;
  /** Redrawn on every change; the picker below lives outside it, so an event while it is open loses no file. */
  private cards!: HTMLDivElement;
  /** One spend-proof picker for the page, kept across redraws; `proofFor` is the order it was opened for. */
  private picker!: HTMLInputElement;
  private proofFor: string | null = null;
  private scrolled = false;

  connectedCallback(): void {
    this.cards = document.createElement('div');
    this.cards.className = 'ords-cards';
    this.picker = document.createElement('input');
    this.picker.type = 'file';
    this.picker.accept = '.pdf,.png,.jpg,.jpeg';
    this.picker.hidden = true;
    this.picker.setAttribute('aria-label', ORDERS_COPY.proofAction);
    this.picker.setAttribute('data-proof-file', '');
    this.replaceChildren(this.cards, this.picker);
    this.addEventListener('click', (e) => this.onClick(e));
    this.addEventListener('change', (e) => this.onTick(e));
    this.picker.addEventListener('change', () => this.onPicked());
    window.addEventListener(PAYMENT_BANNER_EVENT, () => this.draw());
    onLive((sig) => {
      if (sig.type === 'reconnect' || sig.type === 'quotes') return void this.load();
      if (sig.type !== 'order' || sig.change === 'invoice') return;
      if (this.loading) this.stale.add(sig.orderId);
      else void this.refresh(sig.orderId);
    });
  }

  private load(): Promise<void> {
    if (this.loading) {
      this.again = true;
      return this.loading;
    }
    this.loading = this.loadOnce().finally(() => {
      this.loading = null;
      if (this.again) {
        this.again = false;
        void this.load();
        return;
      }
      const ids = [...this.stale];
      this.stale.clear();
      for (const id of ids) void this.refresh(id);
    });
    return this.loading;
  }

  private async loadOnce(): Promise<void> {
    try {
      const all = await listOrders();
      this.orders = all.orders;
      this.quotes = all.quotes;
      // The quote rows' boxes were for the old buyer (an individual has a second one): a new buyer kind starts them unticked.
      if (all.buyer !== this.buyer) this.ticks.clear();
      this.buyer = all.buyer;
      this.email = all.email;
      this.state = 'ready';
    } catch (err) {
      if (err instanceof ApiError && err.code === 'signed_out') return;
      if (this.state !== 'ready') this.state = 'error';
    }
    this.draw();
  }

  /** One order again, after its event: replaced in place, added when new, removed when gone. */
  private async refresh(id: string): Promise<void> {
    try {
      const o = await getOrder(id);
      const at = this.orders.findIndex((x) => x.id === id);
      if (at >= 0) this.orders[at] = o;
      else this.orders = [o, ...this.orders];
    } catch (err) {
      if (!(err instanceof ApiError && err.code === 'not_found')) return;
      this.orders = this.orders.filter((x) => x.id !== id);
    }
    this.draw();
  }

  private order(id: string | null): OrderDetail | undefined {
    return this.orders.find((o) => o.id === id);
  }

  /** A box on a quote row: kept per quote, and the row is drawn again so the button follows (focus returns by its key). */
  private onTick(e: Event): void {
    const t = e.target as HTMLInputElement;
    const kind = t.hasAttribute('data-q-terms') ? 'terms' : t.hasAttribute('data-q-consent') ? 'consent' : t.hasAttribute('data-q-optout') ? 'optout' : null;
    const id = t.closest<HTMLElement>('[data-quote]')?.dataset.quote;
    if (!kind || !id) return;
    this.ticks.set(id, { ...(this.ticks.get(id) ?? { terms: false, consent: false, optout: false }), [kind]: t.checked });
    this.draw();
  }

  private quoteReady(q: Pick<QuoteCard, 'id' | 'agree'>): boolean {
    const t = this.ticks.get(q.id);
    return !!t?.terms && (q.agree.consent === null || t.consent);
  }

  private onClick(e: Event): void {
    const t = (e.target as HTMLElement).closest<HTMLElement>('[data-inputs],[data-proof],[data-pay],[data-live],[data-retry],[data-cancel],[data-cancel-yes],[data-cancel-no],[data-withdraw],[data-withdraw-yes],[data-withdraw-no],[data-claim],[data-accept]');
    if (!t) return;
    if (t.hasAttribute('data-retry')) {
      this.state = 'loading';
      this.draw();
      return void this.load();
    }
    if (t.hasAttribute('data-accept')) {
      if (t.getAttribute('aria-disabled') !== 'true') void this.accept(t.closest<HTMLElement>('[data-quote]')?.dataset.quote ?? '');
      return;
    }
    const id = t.closest<HTMLElement>('[data-order]')?.dataset.order ?? null;
    const o = this.order(id);
    if (!o) return;
    if (t.hasAttribute('data-inputs')) return openInputsDialog(o, t, () => this.afterInputs(o.id), { n8n: this.dataset.n8n === '1' });
    if (t.getAttribute('aria-disabled') === 'true') return;
    if (t.hasAttribute('data-proof')) {
      this.proofFor = o.id;
      return this.picker.click();
    }
    if (t.hasAttribute('data-pay')) void this.pay(o.id);
    if (t.hasAttribute('data-live')) void this.live(o.id);
    if (t.hasAttribute('data-cancel')) return this.ask(o.id, true);
    if (t.hasAttribute('data-cancel-no')) return this.ask(o.id, false);
    if (t.hasAttribute('data-cancel-yes')) void this.cancel(o.id);
    if (t.hasAttribute('data-withdraw')) return this.askWithdraw(o.id, true);
    if (t.hasAttribute('data-withdraw-no')) return this.askWithdraw(o.id, false);
    if (t.hasAttribute('data-withdraw-yes')) void this.withdraw(o.id);
    if (t.hasAttribute('data-claim')) openClaimDialog(o, (outcome) => this.afterClaim(o.id, outcome));
  }

  /** Opens or closes the "Cancel order" question; focus goes to its safe answer, or back to "Cancel order". */
  private ask(id: string, open: boolean): void {
    if (open) this.confirming.add(id);
    else this.confirming.delete(id);
    this.notes.delete(id);
    this.draw();
    const key = open ? `cancel-no-${id}` : `cancel-${id}`;
    this.cards.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]`)?.focus();
  }

  /** "Cancel and refund": on success the order is read again and drawn as Cancelled; 409 means the inputs arrived meanwhile. */
  private async cancel(id: string): Promise<void> {
    if (this.busy.has(id)) return;
    this.busy.add(id);
    this.notes.delete(id);
    this.draw();
    let done = false;
    try {
      await cancelOrder(id);
      this.confirming.delete(id);
      done = true;
    } catch (err) {
      this.confirming.delete(id);
      if (err instanceof ApiError && (err.code === 'inputs_received' || err.code === 'not_cancellable')) {
        this.notes.set(id, { text: CANCEL_COPY.tooLate, err: true });
        void this.refresh(id);
      } else this.notes.set(id, { text: CANCEL_COPY.failed, err: true });
    }
    this.busy.delete(id);
    // Canceled: the order is read again (its status, refund and timeline), not drawn from the copy held before the click; a
    // failed read leaves the drawing to the order's `status` event.
    if (done) await this.refresh(id);
    this.draw();
  }

  /** Opens or closes the withdrawal confirm step; focus goes to its first button, or back to "Withdraw from contract". */
  private askWithdraw(id: string, open: boolean): void {
    this.withdrawing = open ? id : null;
    this.notes.delete(id);
    this.draw();
    const key = open ? `withdraw-no-${id}` : `withdraw-${id}`;
    this.cards.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]`)?.focus();
  }

  /**
   * "Confirm withdrawal". The step closes, the order is read again and drawn as Cancelled, and focus goes to the card. 409
   * not_withdrawable: the last day passed or the work was delivered meanwhile, so the order is read again.
   */
  private async withdraw(id: string): Promise<void> {
    if (this.busy.has(id)) return;
    this.busy.add(id);
    this.notes.delete(id);
    this.draw();
    let done = false;
    try {
      await withdrawOrder(id);
      done = true;
    } catch (err) {
      if (err instanceof ApiError && err.code === 'not_withdrawable') {
        this.notes.set(id, { text: WITHDRAW_COPY.tooLate, err: true });
        void this.refresh(id);
      } else this.notes.set(id, { text: WITHDRAW_COPY.failed, err: true });
    }
    this.withdrawing = null;
    this.busy.delete(id);
    // Withdrawn: the order is read again (cancelled, withdrawn), not drawn from the copy held before the click.
    if (done) await this.refresh(id);
    this.draw();
    if (done) this.cards.querySelector<HTMLElement>(`[data-order="${CSS.escape(id)}"]`)?.focus();
  }

  /** The claim panel closed: sent or refused, the order is read again (its event may already be on the way); focus on the card. */
  private afterClaim(id: string, outcome: 'sent' | 'open' | 'stale' | null): void {
    // `open`: a claim was already in (another tab); the reread shows it. `stale`: the guarantee no longer applies.
    if (outcome === 'stale') this.notes.set(id, { text: CLAIM_COPY.notEligible, err: true });
    if (outcome) void this.refresh(id);
    const card = this.querySelector<HTMLElement>(`[data-order="${CSS.escape(id)}"]`);
    (card?.querySelector<HTMLElement>(`[data-focus-key="claim-${CSS.escape(id)}"]`) ?? card)?.focus();
  }

  /** The inputs dialog closed (QA30): "Upload more" if the card shows it by now, else the button still there, else the card. */
  private afterInputs(id: string): void {
    const card = this.querySelector<HTMLElement>(`[data-order="${CSS.escape(id)}"]`);
    const target = card?.querySelector<HTMLElement>(`[data-focus-key="more-${CSS.escape(id)}"]`)
      ?? card?.querySelector<HTMLElement>(`[data-focus-key="inputs-${CSS.escape(id)}"]`) ?? card;
    target?.focus();
  }

  private onPicked(): void {
    const id = this.proofFor;
    const file = this.picker.files?.[0];
    this.picker.value = '';
    this.proofFor = null;
    if (id && file) void this.proof(id, file);
  }

  private async proof(id: string, file: File): Promise<void> {
    if (this.busy.has(id)) return;
    this.busy.add(id);
    this.notes.delete(id);
    this.draw();
    try {
      await uploadOrderFile(id, 'spend-proof', file);
      // The order's `files` event redraws the card with the new file.
    } catch (err) {
      this.notes.set(id, { text: uploadErrorText(err instanceof ApiError ? err.code : 'server_error', SETTINGS, 'proof'), err: true });
    }
    this.busy.delete(id);
    this.draw();
  }

  /**
   * "It’s live". The order's `status` event redraws the card as Measuring; a 409 means it no longer is delivered, so the order
   * is read again: already live, or closed 14 days after delivery (plan 3b, Task 8), which the card's note then says.
   */
  private async live(id: string): Promise<void> {
    if (this.busy.has(id)) return;
    this.busy.add(id);
    this.notes.delete(id);
    this.draw();
    try {
      await markLive(id);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'not_delivered') {
        await this.refresh(id);
        const closed = liveRefusedText(this.order(id));
        if (closed) this.notes.set(id, { text: closed, err: true });
      } else this.notes.set(id, { text: ORDERS_COPY.liveFailed, err: true });
    }
    this.busy.delete(id);
    this.draw();
  }

  /**
   * "Accept and pay" on a quote: the server makes the order at the quote's price (the browser sends none), then the normal checkout
   * and the Stripe page. If the payment page fails the order is there to pay from its own card; the quote row is gone by then.
   */
  private async accept(id: string): Promise<void> {
    if (!id || this.busy.has(id)) return;
    this.busy.add(id);
    this.notes.delete(id);
    this.needsBilling.delete(id);
    this.draw();
    try {
      // The button waited for the row's boxes; an individual's consent goes as the WITHDRAWAL_CONSENT version.
      // The tips-and-offers opt-out goes only when ticked.
      const { orderId } = await acceptQuote(id, {
        acceptTerms: true,
        ...(this.buyer === 'private' ? { withdrawalConsent: WITHDRAWAL_CONSENT.version } : {}),
        ...(this.ticks.get(id)?.optout ? { marketingOptOut: true as const } : {}),
        // F-r2: the Terms this page shows (the build's); the API refuses the accept when the live Terms are another version.
        termsVersion: SETTINGS.termsVersion,
      });
      try {
        const { url } = await startCheckout(orderId);
        location.assign(url);
        return;
      } catch {
        // The quote is an order now and its row goes on the reload: the note goes on the order's card.
        this.notes.set(orderId, { text: QUOTE_COPY.failed, err: true });
        void this.load();
      }
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'server_error';
      if (code === 'billing_required') this.needsBilling.add(id);
      if (code === 'quote_expired') {
        const q = this.quotes.find((x) => x.id === id);
        if (q) q.expired = true;
      }
      if (code === 'quote_accepted') void this.load();
      // The billing row became an individual's since the page read it: read the list again (the row gets the consent box).
      if (code === 'withdrawal_consent_required') {
        await this.load();
        this.ticks.delete(id);
      }
      this.notes.set(id, {
        text: code === 'withdrawal_consent_required' ? BILLING_CHANGED : code === 'billing_required' ? QUOTE_COPY.billing : code === 'quote_expired' ? QUOTE_COPY.expired : code === 'quote_accepted' ? QUOTE_COPY.accepted
          : code === 'vies_unavailable' ? VIES_UNAVAILABLE : code === 'terms_changed' ? TERMS_CHANGED : code === 'country_not_served' ? COUNTRY_NOT_SERVED : QUOTE_COPY.failed,
        err: true,
      });
    }
    this.busy.delete(id);
    this.draw();
  }

  private async pay(id: string): Promise<void> {
    if (this.busy.has(id)) return;
    this.busy.add(id);
    this.notes.delete(id);
    this.draw();
    try {
      const { url } = await startCheckout(id);
      location.assign(url);
      return;
    } catch (err) {
      const code = err instanceof ApiError ? err.code : '';
      this.notes.set(id, { text: code === 'already_paid' ? PAYMENT_COPY.alreadyPaid : code === 'country_not_served' ? COUNTRY_NOT_SERVED : PAYMENT_COPY.payFailed, err: true });
    }
    this.busy.delete(id);
    this.draw();
  }

  private draw(): void {
    // Where focus was, if inside the list (QA30): its stable key and its card, so a redraw never drops it to <body>.
    const active = document.activeElement instanceof HTMLElement && this.cards.contains(document.activeElement) ? document.activeElement : null;
    const focusKey = active?.getAttribute('data-focus-key') ?? null;
    const focusOrder = active?.closest<HTMLElement>('[data-order],[data-quote]')?.dataset.order ?? active?.closest<HTMLElement>('[data-quote]')?.dataset.quote ?? null;
    const empty = document.querySelector<HTMLElement>('[data-orders-empty]');
    const banner = document.querySelector('payment-return:not([hidden]) .bp');
    if (this.state === 'loading') {
      this.cards.innerHTML = `<p class="ords-wait" role="status">${esc(ORDERS_COPY.loading)}</p>`;
    } else if (this.state === 'error') {
      this.cards.innerHTML = `<p class="ords-msg" role="alert">${esc(ORDERS_COPY.loadFailed)} <button type="button" class="linkbtn" data-retry data-focus-key="retry">${esc(ORDERS_COPY.retry)}</button></p>`;
    } else {
      if (empty) empty.hidden = this.orders.length > 0 || this.quotes.length > 0 || !!document.querySelector('payment-return:not([hidden])');
      // `now` is this draw's time (the load, an event or a click), never a timer: a card past its last withdrawal day loses the control.
      const cards = this.orders.map((o) => orderCardView(o, { n8n: this.dataset.n8n === '1', email: this.email }));
      const quotes = this.quotes.map((q) => quoteCardView(q, this.buyer));
      // An open withdrawal confirm step holds the page's one primary button ("Confirm withdrawal").
      const asking = this.withdrawing !== null && cards.some((c) => c.id === this.withdrawing && c.withdraw);
      const primary = banner || asking ? null : pageActions(cards, quotes).primary;
      this.cards.innerHTML = quotes.map((q) => this.quoteCard(q, q.id === primary)).join('') + cards.map((c) => this.card(c, c.id === primary)).join('');
    }
    if (active) this.restoreFocus(focusKey, focusOrder);
    // A link to #order-{id} (payment banner, email 3) or #quote-{id} (email 9) lands here once the card exists.
    if (this.state === 'ready' && !this.scrolled && /^#(?:order|quote)-/.test(location.hash)) {
      this.scrolled = true;
      document.getElementById(location.hash.slice(1))?.scrollIntoView();
    }
  }

  /** The same control if it is still drawn; "Upload inputs" ↔ "Upload more" for the same order; else its card; else the list. */
  private restoreFocus(key: string | null, orderId: string | null): void {
    const byKey = (k: string) => this.cards.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(k)}"]`);
    const swap = key?.startsWith('inputs-') ? `more-${key.slice(7)}` : key?.startsWith('more-') ? `inputs-${key.slice(5)}` : null;
    const card = orderId ? this.cards.querySelector<HTMLElement>(`[data-order="${CSS.escape(orderId)}"],[data-quote="${CSS.escape(orderId)}"]`) : null;
    const target = (key && byKey(key)) || (swap && byKey(swap)) || card || this.cards.querySelector<HTMLElement>('[data-order],[data-quote]');
    if (target) return target.focus();
    this.tabIndex = -1;
    this.focus();
  }

  /** A quote row (Task 13): "Quote · valid until {date}", what it covers, the price and the one action; an expired one has none. */
  private quoteCard(q: QuoteCard, primary: boolean): string {
    const busy = this.busy.has(q.id);
    const note = this.notes.get(q.id);
    const detail = [q.scope, q.delivery].filter(Boolean).join(' · ');
    const tick = this.ticks.get(q.id);
    const t = ORDER_COPY.terms;
    const termsLabel = q.agree.dpa
      ? `${esc(t.before)}<a href="/terms" class="lnk" target="_blank" rel="noopener">${esc(t.terms)}</a>${esc(t.mid)}<a href="/dpa" class="lnk" target="_blank" rel="noopener">${esc(t.dpa)}</a>${esc(t.after)}`
      : esc(ORDER_COPY.termsPrivate).replace(t.terms, `<a href="/terms" class="lnk" target="_blank" rel="noopener">${esc(t.terms)}</a>`);
    const agree = q.action ? `<div class="ord-agree">
        <label class="ord-tick"><input type="checkbox" data-q-terms data-focus-key="qterms-${esc(q.id)}"${tick?.terms ? ' checked' : ''}><span>${termsLabel}</span></label>
        ${q.agree.consent ? `<label class="ord-tick"><input type="checkbox" data-q-consent data-focus-key="qconsent-${esc(q.id)}"${tick?.consent ? ' checked' : ''}><span>${esc(q.agree.consent)}</span></label>` : ''}
        <label class="ord-tick"><input type="checkbox" data-q-optout data-focus-key="qoptout-${esc(q.id)}"${tick?.optout ? ' checked' : ''}><span>${esc(ORDER_COPY.marketingOptOut)}</span></label></div>` : '';
    return `<article class="card ord ord-quote" id="${esc(q.anchor)}" data-quote="${esc(q.id)}" data-focus-key="qcard-${esc(q.id)}" tabindex="-1" aria-labelledby="${esc(q.anchor)}-h">
      <div class="ord-head"><div class="ord-ht"><span class="mono ord-no">${esc(q.head)}</span><h2 id="${esc(q.anchor)}-h">${esc(q.title)}</h2>
        ${detail ? `<p class="ord-meta">${esc(detail)}</p>` : ''}</div>
        <div class="ord-qp"><span class="mono ord-qprice">${esc(q.price)}</span>${q.privateGross ? `<span class="ord-qgross" data-testid="quote-gross">${esc(q.privateGross)}</span>` : ''}</div></div>
      ${agree}
      ${q.action ? `<div class="ord-act"><button type="button" class="${primary ? 'btn bp' : 'btn btnq'}" data-accept data-focus-key="accept-${esc(q.id)}" aria-disabled="${busy || !this.quoteReady(q)}">${esc(q.action.label)}</button></div>` : ''}
      <p class="note${note?.err ? ' err' : ''}" role="${note?.err ? 'alert' : 'status'}"${note ? '' : ' hidden'}>${esc(note?.text ?? '')}${note && this.needsBilling.has(q.id) ? ` <a class="lnk" href="/account/billing" data-focus-key="qbilling-${esc(q.id)}">${esc(ORDER_COPY.addBilling)}</a>` : ''}</p>
    </article>`;
  }

  private card(c: OrderCard, primary: boolean): string {
    const busy = this.busy.has(c.id);
    const note = this.notes.get(c.id);
    const cls = (main: boolean) => (main && primary ? 'btn bp' : 'btn btnq');
    const steps = c.timeline.map((s, i) => `<li class="tl-step tl-${s.state}"${s.state === 'current' ? ' aria-current="step"' : ''}>
        <span class="tl-mark"><span class="tl-dot">${s.state === 'done' ? iconSvg('check', 12, 1.8) : ''}</span>${i < c.timeline.length - 1 ? '<span class="tl-bar"></span>' : ''}</span>
        <span class="tl-label">${esc(s.label)}</span><span class="mono tl-date">${esc(s.date ?? '')}</span></li>`).join('');
    const link = (f: { id: string; name: string; href: string }) =>
      `<a class="lnk ord-file" href="${esc(f.href)}" download data-focus-key="file-${esc(f.id)}">${iconSvg('file', 18, 1.5)}<span class="mono">${esc(f.name)}</span></a>`;
    const parts: string[] = [];
    if (c.pay) {
      parts.push(`<div class="ord-act"><button type="button" class="${cls(true)}" data-pay data-focus-key="pay-${esc(c.id)}" aria-disabled="${busy}">${esc(c.pay.label)}</button></div>`);
    }
    if (c.inputs) {
      parts.push(`<div class="ord-need" data-testid="inputs-card">${iconSvg('dropUp', 22, 1.5)}
        <div><p class="ord-nt">${esc(c.inputs.title)}</p><p>${esc(c.inputs.text)}</p></div>
        <button type="button" class="${cls(true)}" data-inputs data-focus-key="inputs-${esc(c.id)}">${esc(c.inputs.action)}</button></div>`);
    }
    const boxes: string[] = [];
    if (c.sent) {
      boxes.push(`<div class="ord-box" data-testid="inputs-sent"><p class="ord-bt">${esc(c.sent.title)}</p>
        ${c.sent.files.map((f) => `<div class="ord-row">${link(f)}<span class="ord-meta">${esc(f.meta)}</span></div>`).join('')}
        <p class="ord-meta">${esc(c.sent.total)}${c.sent.due ? ` · ${esc(c.sent.due)}` : ''}</p>
        ${c.sent.action ? `<button type="button" class="btn btnq ord-more" data-inputs data-focus-key="more-${esc(c.id)}">${esc(c.sent.action)}</button>` : ''}</div>`);
    }
    if (c.delivered) {
      boxes.push(`<div class="ord-box" data-testid="delivered"><p class="ord-bt">${esc(c.delivered.title)}</p>${c.delivered.files.map(link).join('')}
        ${c.delivered.tested ? `<p class="ord-meta">${esc(c.delivered.tested)}</p>` : ''}</div>`);
    }
    if (c.proof) {
      boxes.push(`<div class="ord-box" data-testid="spend-proof"><p class="ord-bt">${esc(c.proof.title)}</p><p class="ord-meta">${esc(c.proof.text)}</p>
        ${c.proof.files.map(link).join('')}
        <button type="button" class="btn btnq ord-more" data-proof data-focus-key="proof-${esc(c.id)}" aria-disabled="${busy}">${iconSvg('upload', 18, 1.5)}${esc(c.proof.action)}</button></div>`);
    }
    if (boxes.length) parts.push(`<div class="ord-boxes">${boxes.join('')}</div>`);
    if (c.live) {
      parts.push(`<section class="ord-live" data-testid="put-it-live" aria-labelledby="${esc(c.anchor)}-live"><h3 id="${esc(c.anchor)}-live" class="ord-lt">${esc(c.live.title)}</h3>
        <ol class="ord-steps">${c.live.steps.map((st, i) => `<li class="ord-step"><span class="mono ord-sn" aria-hidden="true">${i + 1}</span><div><p>${esc(st.text)}</p>${st.sub ? `<p class="ord-meta">${esc(st.sub)}</p>` : ''}</div></li>`).join('')}</ol>
        <p class="ord-meta" data-testid="live-deadline">${esc(c.live.deadline)}</p>
        <div class="ord-livebar"><a class="lnk" href="${esc(c.live.help.href)}" data-focus-key="help-${esc(c.id)}">${esc(c.live.help.label)}</a>
          <button type="button" class="${cls(true)}" data-live data-focus-key="live-${esc(c.id)}" aria-disabled="${busy}">${esc(c.live.action)}</button></div></section>`);
    }
    if (c.cancel) {
      const asking = this.confirming.has(c.id);
      parts.push(asking
        ? `<div class="ord-cancel ord-ask" data-testid="cancel" role="group" aria-labelledby="${esc(c.anchor)}-cq"><p id="${esc(c.anchor)}-cq">${esc(c.cancel.confirm)}</p>
            <div class="acts"><button type="button" class="btn btnq" data-cancel-no data-focus-key="cancel-no-${esc(c.id)}" aria-disabled="${busy}">${esc(c.cancel.no)}</button>
            <button type="button" class="btn btnq" data-cancel-yes data-focus-key="cancel-yes-${esc(c.id)}" aria-disabled="${busy}">${esc(c.cancel.yes)}</button></div></div>`
        : `<div class="ord-cancel" data-testid="cancel"><button type="button" class="btn btnq sm" data-cancel data-focus-key="cancel-${esc(c.id)}">${esc(c.cancel.label)}</button></div>`);
    }
    if (c.withdraw) {
      const w = c.withdraw;
      const asking = this.withdrawing === c.id;
      const banner = !!document.querySelector('payment-return:not([hidden]) .bp');
      parts.push(asking
        ? `<div class="ord-cancel ord-ask ord-wd" data-testid="withdraw" role="group" aria-labelledby="${esc(c.anchor)}-wt" aria-describedby="${esc(c.anchor)}-wb">
            <p class="ord-wt" id="${esc(c.anchor)}-wt">${esc(w.title)}</p>
            <div class="ord-wb" id="${esc(c.anchor)}-wb"><p>${esc(w.body)}</p><p>${esc(w.sendTo)}</p></div>
            <div class="acts"><button type="button" class="btn btnq" data-withdraw-no data-focus-key="withdraw-no-${esc(c.id)}" aria-disabled="${busy}">${esc(w.no)}</button>
            <button type="button" class="${banner ? 'btn btnq' : 'btn bp'}" data-withdraw-yes data-focus-key="withdraw-yes-${esc(c.id)}" aria-disabled="${busy}">${esc(w.yes)}</button></div></div>`
        : `<div class="ord-cancel ord-wd" data-testid="withdraw"><button type="button" class="btn bo" data-withdraw data-focus-key="withdraw-${esc(c.id)}" aria-describedby="${esc(c.anchor)}-wu">${esc(w.label)}</button>
            <p class="ord-meta" id="${esc(c.anchor)}-wu">${esc(w.until)}</p></div>`);
    }
    if (c.result) {
      const r = c.result;
      parts.push(`<section class="ord-result" data-testid="result" aria-labelledby="${esc(c.anchor)}-result"><h3 id="${esc(c.anchor)}-result" class="ord-lt">${esc(r.title)}</h3>
        <div class="ord-tiles">${r.tiles.map((t) => `<div class="ord-tile"><span class="ord-tl">${esc(t.label)}</span><span class="mono ord-tv${t.accent ? ' ord-acc' : ''}">${esc(t.value)}</span></div>`).join('')}</div>
        ${r.payback ? `<div class="ord-pay">${iconSvg('check', 20, 1.5)}<p>${esc(r.payback)}</p></div>` : ''}
        <p class="ord-meta">${esc(r.note)}</p>
        <div class="ord-act">${r.pdf ? `<a class="btn btnq" href="${esc(r.pdf.href)}" download data-focus-key="pdf-${esc(c.id)}">${iconSvg('download', 18, 1.5)}${esc(ORDERS_COPY.resultPdf)}</a>` : ''}
          <a class="btn btnq" href="${esc(r.scan.href)}" data-focus-key="scan-${esc(c.id)}">${esc(r.scan.label)}</a></div></section>`);
    }
    if (c.claim || c.claimSent) {
      parts.push(`<div class="ord-claim" data-testid="claim">${c.claimSent
        ? `<p class="ord-meta">${esc(c.claimSent)}</p>`
        : `<button type="button" class="btn btnq" data-claim data-focus-key="claim-${esc(c.id)}">${iconSvg('shield', 18, 1.5)}${esc(c.claim!.label)}</button>`}</div>`);
    }
    return `<article class="card ord" id="${esc(c.anchor)}" data-order="${esc(c.id)}" data-focus-key="card-${esc(c.id)}" tabindex="-1" aria-labelledby="${esc(c.anchor)}-h">
      <div class="ord-head"><div class="ord-ht"><span class="mono ord-no">${esc(c.head)}</span><h2 id="${esc(c.anchor)}-h">${esc(c.title)}</h2>
        ${c.lines.length ? `<ul class="ord-lines">${c.lines.map((l) => `<li class="mono">${esc(l)}</li>`).join('')}</ul>` : ''}</div>
        <span class="ord-st ord-st-${c.status.tone}" data-testid="order-status"><span class="ord-dot" aria-hidden="true"></span>${esc(c.status.label)}</span></div>
      <ol class="tl" aria-label="Progress">${steps}</ol>
      ${parts.join('')}
      <p class="note${note?.err ? ' err' : ''}" role="${note?.err ? 'alert' : 'status'}"${note ? '' : ' hidden'}>${esc(note?.text ?? '')}</p>
    </article>`;
  }
}

customElements.define('orders-list', OrdersList);
