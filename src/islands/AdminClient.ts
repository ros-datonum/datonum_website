// <admin-client>: the back office's client page (board Backoffice, "clients"; /admin/client?id=<userId>, W7). A breadcrumb, an aside
// card (contact, sign-in, billing, n8n, model spend for the guarantee, marketing state, Paid and Refunded per currency, the editable
// note, "Open in Holded" once per contact, and the Email and New quote buttons) and tabs Orders, Scans, Invoices (with credit notes)
// and Quotes. "Emails sent" and an "Opened" column are not built (Ros). The whole account is one GET; it is read again on the
// shell's first live signal, on a reconnect and on every `admin` event (a client or scan change of this account, an order change),
// so nothing runs on a timer. The note keeps what is typed across those reloads. Every value goes through esc().
import { adminCreditNoteHref, adminInvoiceHref, AdminApiError, getAdminClient, recordOptOut, saveClientNote } from '../lib/adminApi';
import {
  ADMIN_EMAIL_EVENT, ADMIN_STATUS_LABEL, adminDay, adminErrorText, adminOrderHref, clientFacts, clientTitle, holdedContactUrl, madridIsoDay,
  scanReportText, sizesText, sourceLabel, statusTone, totalsText, type AdminClientDetail,
} from '../lib/adminView';
import { iconSvg } from '../lib/icons';
import { dayText } from '../lib/orderView';
import { formatMinor } from '../lib/quoteView';
import { onLive } from '../lib/live';
import { openAdminQuoteDialog } from './AdminQuoteDialog';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const MAX_NOTE = 2000;
type Tab = 'orders' | 'scans' | 'invoices' | 'quotes';
const TABS: { id: Tab; label: string }[] = [{ id: 'orders', label: 'Orders' }, { id: 'scans', label: 'Scans' }, { id: 'invoices', label: 'Invoices' }, { id: 'quotes', label: 'Quotes' }];

class AdminClient extends HTMLElement {
  private userId = '';
  private d: AdminClientDetail | null = null;
  private state: 'loading' | 'ready' | 'missing' | 'error' = 'loading';
  private tab: Tab = 'orders';
  private loading: Promise<void> | null = null;
  private again = false;
  private started = false;
  /** The note as typed, and as last saved (or read): the box is replaced by a reload only while they match. */
  private draft = '';
  private saved = '';
  private noteState: '' | 'saving' | 'saved' | { err: string } = '';
  private pageNote = '';
  private confirmingOptOut = false;
  private crumb!: HTMLElement;
  private aside!: HTMLElement;
  private factsEl!: HTMLDivElement;
  private noteEl!: HTMLFormElement;
  private linksEl!: HTMLDivElement;
  private tabsEl!: HTMLDivElement;
  private body!: HTMLDivElement;
  private status!: HTMLParagraphElement;

  connectedCallback(): void {
    this.userId = new URLSearchParams(location.search).get('id') ?? '';
    this.crumb = document.createElement('nav');
    this.crumb.className = 'ac-crumb';
    this.crumb.setAttribute('aria-label', 'Breadcrumb');
    this.status = document.createElement('p');
    this.status.className = 'ao-status';
    this.status.setAttribute('role', 'status');
    const grid = document.createElement('div');
    grid.className = 'ac-grid';
    this.aside = document.createElement('aside');
    this.aside.className = 'card ac-aside';
    this.aside.setAttribute('aria-label', 'Client');
    this.factsEl = document.createElement('div');
    this.noteEl = document.createElement('form');
    this.noteEl.className = 'ac-note';
    this.noteEl.noValidate = true;
    this.noteEl.hidden = true;
    this.noteEl.innerHTML = `<label class="ao-field" for="ac-note">Notes<textarea class="inp" id="ac-note" name="note" maxlength="${MAX_NOTE}" rows="4"></textarea></label>
      <div class="ao-acts"><button type="submit" class="btn btnq ao-sm" data-note-save data-focus-key="note-save" aria-disabled="true">Save note</button><span class="ao-meta" data-note-msg role="status"></span></div>`;
    this.linksEl = document.createElement('div');
    this.aside.append(this.factsEl, this.noteEl, this.linksEl);
    const main = document.createElement('div');
    main.className = 'ac-main';
    this.tabsEl = document.createElement('div');
    this.tabsEl.className = 'ao-tabs';
    this.tabsEl.setAttribute('role', 'group');
    this.tabsEl.setAttribute('aria-label', 'Client tabs');
    this.body = document.createElement('div');
    this.body.className = 'card ao-list';
    this.body.dataset.testid = 'client-tab';
    main.append(this.tabsEl, this.body);
    grid.append(this.aside, main);
    this.replaceChildren(this.crumb, this.status, grid);

    const area = this.noteEl.elements.namedItem('note') as HTMLTextAreaElement;
    area.addEventListener('input', () => {
      this.draft = area.value;
      if (this.noteState !== 'saving') this.noteState = '';
      this.paintNoteState();
    });
    this.noteEl.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.saveNote();
    });
    this.addEventListener('click', (e) => this.onClick(e));
    onLive((sig) => {
      if (sig.type === 'reconnect') {
        this.started = true;
        void this.load();
      } else if (sig.type === 'admin') {
        // The first live signal of either kind starts the page. After that, a client or scan change names its account and any
        // other change (an order) may concern this one, so read it again.
        const first = !this.started;
        this.started = true;
        const named = sig.change === 'client' || sig.change === 'scan';
        if (first || !named || sig.userId === this.userId) void this.load();
      }
    });
    this.draw();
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
      }
    });
    return this.loading;
  }

  private async loadOnce(): Promise<void> {
    if (!this.userId) {
      this.state = 'missing';
      return this.draw();
    }
    try {
      const d = await getAdminClient(this.userId);
      const clean = this.draft === this.saved;
      this.d = d;
      this.saved = d.user.adminNote;
      if (clean) this.draft = d.user.adminNote;
      this.state = 'ready';
    } catch (err) {
      this.state = err instanceof AdminApiError && err.status === 404 ? 'missing' : 'error';
    }
    this.draw();
  }

  private async saveNote(): Promise<void> {
    if (this.noteState === 'saving' || this.draft === this.saved) return;
    const text = this.draft;
    this.noteState = 'saving';
    this.paintNoteState();
    try {
      const r = await saveClientNote(this.userId, text);
      this.saved = r.note;
      if (this.draft === text) this.draft = r.note;
      this.noteState = 'saved';
    } catch (err) {
      this.noteState = { err: err instanceof AdminApiError && err.adminCode === 'not_found' ? 'This client no longer exists.' : adminErrorText(err instanceof AdminApiError ? err.adminCode : '') };
    }
    this.paintNoteState();
  }

  private async optOut(id: string): Promise<void> {
    this.confirmingOptOut = false;
    try {
      await recordOptOut(id);
      this.pageNote = 'Unsubscribe recorded.';
    } catch (err) {
      this.pageNote = adminErrorText(err instanceof AdminApiError ? err.adminCode : '');
    }
    void this.load();
  }

  private onClick(e: Event): void {
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-tab],[data-email],[data-quote],[data-retry-load],[data-optout],[data-optout-confirm],[data-optout-cancel]');
    if (!el) return;
    if (el.dataset.tab) {
      this.tab = el.dataset.tab as Tab;
      this.draw();
    } else if (el.hasAttribute('data-retry-load')) void this.load();
    else if (el.hasAttribute('data-optout') || el.hasAttribute('data-optout-cancel')) {
      this.confirmingOptOut = el.hasAttribute('data-optout');
      this.draw();
    } else if (el.hasAttribute('data-optout-confirm') && this.d) void this.optOut(this.d.user.id);
    else if (el.hasAttribute('data-email') && this.d) window.dispatchEvent(new CustomEvent(ADMIN_EMAIL_EVENT, { detail: { userId: this.d.user.id, email: this.d.user.email } }));
    else if (el.hasAttribute('data-quote') && this.d) {
      const opener = el;
      openAdminQuoteDialog((sent) => {
        if (sent) {
          this.pageNote = `Quote sent to ${sent}.`;
          void this.load();
        }
        opener.focus();
      }, this.d.user.email);
    }
  }

  private paintNoteState(): void {
    const btn = this.noteEl.querySelector<HTMLButtonElement>('[data-note-save]')!;
    const msg = this.noteEl.querySelector<HTMLElement>('[data-note-msg]')!;
    const dirty = this.draft !== this.saved;
    btn.setAttribute('aria-disabled', String(!dirty || this.noteState === 'saving'));
    btn.dataset.dirty = String(dirty);
    msg.textContent = this.noteState === 'saving' ? 'Saving…' : typeof this.noteState === 'object' ? this.noteState.err : this.noteState === 'saved' && !dirty ? 'Saved.' : dirty ? 'Not saved yet.' : '';
    msg.classList.toggle('err', typeof this.noteState === 'object');
  }

  /** Redraws what is not typed in; the note box keeps its text, caret and focus. */
  private draw(): void {
    const active = document.activeElement instanceof HTMLElement && this.contains(document.activeElement) ? document.activeElement : null;
    const key = active?.getAttribute('data-focus-key') ?? null;
    const d = this.d;
    this.status.textContent = this.pageNote;
    this.pageNote = '';
    if (this.state !== 'ready' || !d) {
      const msg = this.state === 'loading' ? '<h1>Client</h1><p class="ao-wait" role="status">Loading the client.</p>'
        : this.state === 'missing' ? '<h1>Client not found</h1><p class="ao-wait">There is no account with this address.</p>'
        : '<h1>Client</h1><p class="ao-wait" role="alert">Could not load the client. <button type="button" class="linkbtn" data-retry-load data-focus-key="retry-load">Try again</button></p>';
      this.crumb.innerHTML = '<a class="lnk" href="/admin/clients">Clients</a>';
      this.factsEl.innerHTML = msg;
      this.noteEl.hidden = true;
      this.linksEl.innerHTML = '';
      this.tabsEl.innerHTML = '';
      this.body.hidden = true;
      return this.restore(active, key);
    }
    this.body.hidden = false;
    const title = clientTitle({ ...d.user, company: d.user.company?.trim() || d.billing?.companyName || null });
    this.crumb.innerHTML = `<a class="lnk" href="/admin/clients">Clients</a>${iconSvg('chevron', 14, 1.5)}<span aria-current="page">${esc(title)}</span>`;
    const facts = clientFacts(d).map((f) => `<div class="ac-fact" data-fact="${f.key}"><span class="ac-k">${esc(f.label)}</span><span class="ac-v">${esc(f.text)}</span></div>`).join('');
    this.factsEl.innerHTML = `<div class="ac-id"><span class="ao-x ac-av" aria-hidden="true">${esc((title[0] ?? '?').toUpperCase())}</span>
        <div><h1>${esc(title)}</h1><p class="ao-meta">Account since ${esc(adminDay(d.user.createdAt))}</p></div></div>
      ${facts}
      <div class="ac-money"><div><span class="ac-k">Paid</span><span class="ac-v mono" data-testid="paid-total">${esc(totalsText(d.totals.paid))}</span></div>
        <div><span class="ac-k">Refunded</span><span class="ac-v mono" data-testid="refunded-total">${esc(totalsText(d.totals.refunded))}</span></div></div>`;
    const area = this.noteEl.elements.namedItem('note') as HTMLTextAreaElement;
    this.noteEl.hidden = false;
    if (area.value !== this.draft && document.activeElement !== area) area.value = this.draft;
    this.paintNoteState();
    const contacts = d.holdedContacts.map((c, i) =>
      `<a class="lnk ac-holded" href="${esc(holdedContactUrl(c))}" target="_blank" rel="noopener noreferrer" data-focus-key="holded-${i}">Open in Holded${d.holdedContacts.length > 1 ? ` (contact ${i + 1})` : ''}<span class="as-sr"> (opens in a new tab)</span></a>`).join('');
    this.linksEl.innerHTML = `<div class="ao-acts">${d.marketing.canEmail ? `<button type="button" class="btn btnq ao-sm" data-email data-focus-key="email" aria-label="Email ${esc(d.user.email)}">Email</button>` : ''}
      ${d.marketing.state !== 'opted_out' ? (this.confirmingOptOut
        ? `<button type="button" class="btn btnq ao-sm" data-optout-confirm data-focus-key="optout-confirm">Confirm: record unsubscribe</button><button type="button" class="btn btnq ao-sm" data-optout-cancel data-focus-key="optout-cancel">Cancel</button>`
        : `<button type="button" class="btn btnq ao-sm" data-optout data-focus-key="optout">Record unsubscribe</button>`) : ''}
      <button type="button" class="btn btnq ao-sm" data-quote data-focus-key="new-quote">${iconSvg('plus', 18, 1.6)}New quote</button></div>${contacts ? `<div class="ac-holded-list">${contacts}</div>` : ''}`;
    this.tabsEl.innerHTML = TABS.map((t) => {
      const n = { orders: d.orders.length, scans: d.workflows.length, invoices: d.invoices.length + d.creditNotes.length, quotes: d.quotes.length }[t.id];
      return `<button type="button" class="ao-tab" data-tab="${t.id}" data-focus-key="tab-${t.id}" aria-pressed="${t.id === this.tab}">${t.label} <span class="mono ao-n">${n}</span></button>`;
    }).join('');
    this.body.innerHTML = this.tabHtml(d);
    this.restore(active, key);
  }

  private restore(active: HTMLElement | null, key: string | null): void {
    if (!active || (active.isConnected && document.activeElement === active)) return;
    const target = key ? this.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]`) : null;
    if (target) target.focus();
    else if (!this.contains(document.activeElement) || document.activeElement === document.body) {
      this.aside.tabIndex = -1;
      this.aside.focus();
    }
  }

  private tabHtml(d: AdminClientDetail): string {
    const money = (m: number, c: Parameters<typeof formatMinor>[1]) => esc(formatMinor(m, c));
    const table = (head: string[], rows: string[], empty: string, wide: number[] = []) => rows.length
      ? `<div class="ao-scroll"><table class="ao-t"><thead><tr>${head.map((h, i) => `<th class="th${wide.includes(i) ? ' ao-c-wide' : ''}">${h}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`
      : `<p class="ao-wait">${empty}</p>`;
    if (this.tab === 'orders') {
      return table(['Order', 'Workflow', 'Status', 'Paid', 'Amount'], d.orders.map((o) => {
        const tone = statusTone(o.status);
        return `<tr data-testid="client-order"><td class="td"><a class="as-mail mono" href="${esc(adminOrderHref(o.id))}" data-focus-key="order-${esc(o.id)}">#${o.number}</a></td>
          <td class="td"><span class="mono">${esc(o.names.length === 1 ? o.names[0]! : `${o.names.length} workflows`)}</span><span class="ao-sub">${esc(sizesText(o.sizes))}</span></td>
          <td class="td"><span class="ao-st ao-${tone}"><span class="ao-dot"></span>${esc(ADMIN_STATUS_LABEL[o.status])}</span></td>
          <td class="td ao-c-wide">${esc(dayText(madridIsoDay(o.paidAt)))}</td><td class="td mono ao-r">${money(o.totalMinor, o.currency)}</td></tr>`;
      }), 'No paid orders.', [3]);
    }
    if (this.tab === 'scans') {
      return table(['Workflow', 'Source', 'Hotspots', 'Size', 'Report'], d.workflows.map((w) =>
        `<tr data-testid="client-scan"><td class="td"><span class="mono">${esc(w.name)}</span></td><td class="td">${esc(sourceLabel(w.source))}</td>
          <td class="td mono">${w.hotspots ?? '—'}</td><td class="td">${esc(sizesText(w.size ? [w.size] : []))}</td><td class="td">${esc(scanReportText(w))}</td></tr>`), 'No saved workflows.', [1, 2]);
    }
    if (this.tab === 'invoices') {
      const inv = table(['Invoice', 'Date', 'Status', 'Amount', '<span class="as-sr">PDF</span>'], d.invoices.map((i) =>
        `<tr data-testid="client-invoice"><td class="td"><span class="mono">${esc(i.number)}</span><span class="ao-sub">Order #${i.orderNumber}</span></td><td class="td">${esc(dayText(i.date))}</td>
          <td class="td">${i.status === 'refunded' ? 'Refunded' : 'Paid'}</td><td class="td mono ao-r">${money(i.totalMinor, i.currency)}</td>
          <td class="td ao-r"><a class="lnk" href="${esc(adminInvoiceHref(i.orderId))}" download data-focus-key="inv-${esc(i.orderId)}" aria-label="Download invoice ${esc(i.number)}">PDF</a></td></tr>`), 'No invoices yet.');
      if (!d.creditNotes.length) return inv;
      const cn = table(['Credit note', 'Date', 'Amount', '<span class="as-sr">PDF</span>'], d.creditNotes.map((n) =>
        `<tr data-testid="client-credit-note"><td class="td"><span class="mono">${esc(n.number)}</span><span class="ao-sub">Order #${n.orderNumber}</span></td><td class="td">${esc(dayText(madridIsoDay(n.at)))}</td>
          <td class="td mono ao-r">${money(n.amountMinor, n.currency)}</td>
          <td class="td ao-r"><a class="lnk" href="${esc(adminCreditNoteHref(n.refundId))}" download data-focus-key="cn-${esc(n.refundId)}" aria-label="Download credit note ${esc(n.number)}">PDF</a></td></tr>`), '');
      return `${inv}<h2 class="ac-sub">Credit notes</h2>${cn}`;
    }
    const today = madridIsoDay(Date.now());
    return table(['Quote', 'Workflows', 'Amount', 'Valid until', 'Status'], d.quotes.map((q) => {
      const st = q.acceptedOrderId ? `<a class="as-mail" href="${esc(adminOrderHref(q.acceptedOrderId))}">Accepted</a>` : q.validUntil < today ? 'Expired' : 'Open';
      return `<tr data-testid="client-quote"><td class="td">${esc(q.title)}</td><td class="td mono">${q.workflows}</td><td class="td mono">${money(q.amountMinor, q.currency)}</td>
        <td class="td ao-c-wide">${esc(dayText(q.validUntil, true))}</td><td class="td">${st}</td></tr>`;
    }), 'No quotes.', [3]);
  }
}

if (!customElements.get('admin-client')) customElements.define('admin-client', AdminClient);
