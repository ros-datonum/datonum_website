// <admin-orders>: the back office's Orders page (board Backoffice, "orders"): the tabs with their counts, the table, the order
// panel ("Order #1042") and "New quote" (src/islands/AdminQuoteDialog.ts).
// Loads on the shell's first live signal (the stream's hello: the account is an admin), then follows the stream: an `admin`
// event with change 'order' reads that order's row in the current tab (GET /api/admin/orders?tab=&id=: replaced, added or
// removed) and, when it is open, the panel (GET /api/admin/orders/:id); any other `admin` change and a reconnect read the list
// again (first page) and the open panel. The tab counts come from the shell's counts load (ADMIN_COUNTS_EVENT). Nothing runs on
// a timer. `/admin?order=<id>` opens the panel (W7); opening a row puts its id in the address.
// Every control of the panel shows the API's error inline (adminErrorText), is busy while its request runs, and keeps focus
// across redraws by `data-focus-key`. Typed values survive a redraw (an event while typing): they are kept per field until saved.
// "Refund order" opens src/islands/AdminRefundDialog.ts. Pure view logic and copy: src/lib/adminView.ts.
import { AdminApiError, adminExportHref, adminFileHref, adminPatch, adminPost, adminUpload, getAdminOrder, listAdminOrders } from '../lib/adminApi';
import {
  adminDateTime, adminDay, adminErrorText, majorText, moveLabel, moveNeedsNote, orderRowView, parseMajor, parseWhole, refundState, rowBefore, statusRail,
  withdrawalReceivedAt, failedJobText, ADMIN_COUNTS_EVENT, ADMIN_MOVES, ADMIN_STATUS_LABEL, FIX_RULES, NEEDS_ME_LABEL, ORDER_TABS, statusTone, madridIsoDay,
  type AdminCounts, type AdminOrderDetail, type AdminOrderRow, type AdminOrderTab,
} from '../lib/adminView';
import { iconSvg } from '../lib/icons';
import { onLive } from '../lib/live';
import { countryName } from '../lib/countries';
import { claimFullWeeks, FIX_CODES, SPEND_PROVIDERS, WITHDRAW_STATUSES, dayText, type OrderStatusName } from '../lib/orderView';
import { formatMinor } from '../lib/quoteView';
import { openAdminQuoteDialog } from './AdminQuoteDialog';
import { openAdminRefundDialog } from './AdminRefundDialog';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const attr = (on: boolean, name: string) => (on ? ` ${name}` : '');

/** Entries (testing, measurement, spend proof, hours, fixes) apply to a paid order (the server's PAID list). */
const ENTRY_STATUSES: readonly OrderStatusName[] = ['paid', 'data_requested', 'in_progress', 'delivered', 'measuring', 'done'];
/** Deliverables are taken from the start of the work until the order is done. */
const DELIVERY_STATUSES: readonly OrderStatusName[] = ['in_progress', 'delivered', 'measuring'];

type Week = { cost: string; runs: string };
type Fix = { rule: string; code: string; applied: boolean };

class AdminOrders extends HTMLElement {
  private tab: AdminOrderTab = 'active';
  /** The search the list shows (board: "Search client, order or file"), sent as ?q=; '' for none. */
  private query = '';
  private rows: AdminOrderRow[] = [];
  private next: string | null = null;
  private state: 'loading' | 'ready' | 'error' = 'loading';
  private loading: Promise<void> | null = null;
  private again = false;
  /** Orders named by events while the list was loading: read once it is in. */
  private stale = new Set<string>();
  private loadingMore = false;
  private counts: AdminCounts['orders'] = null;
  private started = false;

  private selected: string | null = null;
  private detail: AdminOrderDetail | null = null;
  private panel: 'loading' | 'ready' | 'error' | 'gone' = 'loading';
  /** Controls whose request is running, and the inline messages (errors and done notes) per control. */
  private busy = new Set<string>();
  private msgs = new Map<string, { text: string; err: boolean }>();
  /** Values typed into the panel and not saved yet, by field key: a redraw keeps them. Cleared when another order opens. */
  private drafts = new Map<string, string>();
  private weeks: Week[] | null = null;
  private fixRows: Fix[] | null = null;
  /** The move waiting for its note (delivered → done). */
  private moving: OrderStatusName | null = null;
  private uploadKind: 'fixed' | 'report' | null = null;
  private pageNote = '';

  private bar!: HTMLDivElement;
  private tabsEl!: HTMLDivElement;
  private list!: HTMLDivElement;
  private side!: HTMLElement;
  private grid!: HTMLDivElement;
  private status!: HTMLParagraphElement;
  private picker!: HTMLInputElement;

  connectedCallback(): void {
    this.bar = document.createElement('div');
    this.bar.className = 'ao-bar';
    // The search form is drawn once (a redraw would move the caret while typing); the tabs and "New quote" redraw.
    this.tabsEl = document.createElement('div');
    this.tabsEl.className = 'ao-bar-in';
    const search = document.createElement('form');
    search.className = 'ao-search';
    search.setAttribute('role', 'search');
    search.dataset.search = '';
    search.innerHTML = `<input type="search" class="inp" name="q" maxlength="200" placeholder="Search client, order or file" aria-label="Search client, order or file">`;
    const q = search.elements.namedItem('q') as HTMLInputElement;
    search.addEventListener('submit', (e) => {
      e.preventDefault();
      this.setQuery(q.value);
    });
    // Clearing the box (its × or deleting the text) shows the whole tab again at once; a search runs on Enter.
    search.addEventListener('input', () => {
      if (!q.value.trim() && this.query) this.setQuery('');
    });
    this.bar.append(this.tabsEl);
    // The board puts the search box on the page head's right; without that head it sits above the tabs.
    (document.querySelector('.ad-head') ?? this.bar).append(search);
    this.status = document.createElement('p');
    this.status.className = 'ao-status';
    this.status.setAttribute('role', 'status');
    this.grid = document.createElement('div');
    this.grid.className = 'ao-grid';
    this.list = document.createElement('div');
    this.list.className = 'card ao-list';
    this.side = document.createElement('aside');
    this.side.className = 'card ao-panel';
    this.side.setAttribute('aria-label', 'Order');
    this.side.dataset.testid = 'order-panel';
    this.side.hidden = true;
    this.grid.append(this.list, this.side);
    // One file picker for the deliverables, outside the redrawn panel, so an event while it is open loses no file.
    this.picker = document.createElement('input');
    this.picker.type = 'file';
    this.picker.hidden = true;
    this.picker.setAttribute('aria-label', 'Deliverable file');
    this.replaceChildren(this.bar, this.status, this.grid, this.picker);

    this.addEventListener('click', (e) => this.onClick(e));
    this.addEventListener('input', (e) => this.onInput(e));
    this.addEventListener('change', (e) => this.onInput(e));
    this.addEventListener('submit', (e) => this.onSubmit(e));
    this.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.selected && this.side.contains(e.target as Node)) this.closePanel();
    });
    this.picker.addEventListener('change', () => void this.onPicked());
    this.counts = (document.querySelector('admin-app') as (HTMLElement & { counts?: AdminCounts | null }) | null)?.counts?.orders ?? null;
    window.addEventListener(ADMIN_COUNTS_EVENT, (e) => {
      this.counts = (e as CustomEvent<AdminCounts>).detail.orders;
      this.drawBar();
    });
    onLive((sig) => {
      if (sig.type === 'reconnect') {
        if (!this.started) {
          this.started = true;
          const deep = new URLSearchParams(location.search).get('order');
          if (deep) void this.open(deep, false);
        } else if (this.selected) void this.refreshPanel(this.selected);
        return void this.load();
      }
      if (sig.type !== 'admin' || !this.started) return;
      if (sig.change === 'order' && sig.orderId) {
        if (this.loading) this.stale.add(sig.orderId);
        else void this.refreshRow(sig.orderId);
        if (sig.orderId === this.selected) void this.refreshPanel(sig.orderId);
        return;
      }
      void this.load();
      if (this.selected) void this.refreshPanel(this.selected);
    });
    this.drawBar();
    this.drawList();
  }

  /* ---------- loading ---------- */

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
      for (const id of ids) void this.refreshRow(id);
    });
    return this.loading;
  }

  private async loadOnce(): Promise<void> {
    const tab = this.tab;
    const query = this.query;
    try {
      const r = await listAdminOrders(tab, { q: query });
      if (tab !== this.tab || query !== this.query) return;
      this.rows = r.orders;
      this.next = r.next;
      this.state = 'ready';
    } catch {
      if (tab !== this.tab || query !== this.query) return;
      if (this.state !== 'ready') this.state = 'error';
    }
    this.drawList();
  }

  private async loadMore(): Promise<void> {
    if (this.loadingMore || !this.next) return;
    this.loadingMore = true;
    this.drawList();
    const tab = this.tab;
    try {
      const r = await listAdminOrders(tab, { before: this.next, q: this.query });
      if (tab === this.tab) {
        const seen = new Set(this.rows.map((x) => x.id));
        this.rows = [...this.rows, ...r.orders.filter((x) => !seen.has(x.id))];
        this.next = r.next;
      }
    } catch {
      // The button stays; the next click tries again.
    }
    this.loadingMore = false;
    this.drawList();
  }

  /** One order's row again, after its event: replaced, added in its place (when inside the loaded range) or removed. */
  private async refreshRow(id: string): Promise<void> {
    const tab = this.tab;
    const query = this.query;
    let row: AdminOrderRow | null;
    try {
      row = (await listAdminOrders(tab, { id, q: this.query })).orders[0] ?? null;
    } catch {
      return;
    }
    if (tab !== this.tab || query !== this.query) return;
    const rest = this.rows.filter((x) => x.id !== id);
    if (row && (!this.next || rest.length === 0 || !rowBefore(rest[rest.length - 1]!, row))) {
      const at = rest.findIndex((x) => rowBefore(row!, x));
      rest.splice(at < 0 ? rest.length : at, 0, row);
    }
    this.rows = rest;
    this.drawList();
  }

  private async open(id: string, focus = true): Promise<void> {
    if (this.selected !== id) {
      this.drafts.clear();
      this.msgs.clear();
      this.weeks = null;
      this.fixRows = null;
      this.moving = null;
      this.detail = null;
      this.panel = 'loading';
    }
    this.selected = id;
    history.replaceState(null, '', `${location.pathname}?order=${encodeURIComponent(id)}`);
    this.drawPanel();
    this.drawList();
    await this.refreshPanel(id);
    if (focus && this.selected === id) {
      this.side.querySelector<HTMLElement>('[data-focus-key="panel-h"]')?.focus();
      if (matchMedia('(max-width: 860px)').matches) this.side.scrollIntoView({ block: 'start' });
    }
  }

  private async refreshPanel(id: string): Promise<void> {
    try {
      const d = await getAdminOrder(id);
      if (this.selected !== id) return;
      this.detail = d;
      this.panel = 'ready';
    } catch (err) {
      if (this.selected !== id) return;
      if (err instanceof AdminApiError && err.adminCode === 'not_found') this.panel = 'gone';
      else if (!this.detail) this.panel = 'error';
    }
    this.drawPanel();
  }

  private closePanel(): void {
    const id = this.selected;
    this.selected = null;
    this.detail = null;
    history.replaceState(null, '', location.pathname);
    this.drawPanel();
    this.drawList();
    if (id) this.list.querySelector<HTMLElement>(`[data-focus-key="open-${CSS.escape(id)}"]`)?.focus();
  }

  /* ---------- input ---------- */

  private onInput(e: Event): void {
    const t = e.target as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
    const key = t.getAttribute('data-field');
    if (key) {
      this.drafts.set(key, t instanceof HTMLInputElement && t.type === 'checkbox' ? String(t.checked) : t.value);
      return;
    }
    const w = t.getAttribute('data-week');
    if (w) {
      const [i, f] = w.split(':') as [string, 'cost' | 'runs'];
      this.weekRows()[Number(i)]![f] = t.value;
      return;
    }
    const fx = t.getAttribute('data-fix');
    if (fx) {
      const [i, f] = fx.split(':') as [string, 'rule' | 'code' | 'applied'];
      const row = this.fixList()[Number(i)]!;
      if (f === 'applied') row.applied = (t as HTMLInputElement).checked;
      else row[f] = t.value;
    }
  }

  private onClick(e: Event): void {
    const t = e.target as HTMLElement;
    const btn = t.closest<HTMLElement>('button,a,[data-row]');
    if (!btn || btn.getAttribute('aria-disabled') === 'true') {
      if (btn) e.preventDefault();
      return;
    }
    const d = btn.dataset;
    if (d.tab) return void this.setTab(d.tab as AdminOrderTab);
    if (d.open !== undefined || (d.row && btn.tagName === 'TR')) return void this.open(d.open || d.row!);
    if (d.more !== undefined) return void this.loadMore();
    if (d.retryLoad !== undefined) {
      this.state = 'loading';
      this.drawList();
      return void this.load();
    }
    if (d.retryPanel !== undefined && this.selected) return void this.refreshPanel(this.selected);
    if (d.newQuote !== undefined) return this.newQuote();
    if (d.closePanel !== undefined) return this.closePanel();
    if (d.move) return void this.move(d.move as OrderStatusName);
    if (d.moveCancel !== undefined) {
      this.moving = null;
      this.msgs.delete('status');
      return this.drawPanel('status-moves');
    }
    if (d.reminder !== undefined) return void this.act('reminder', () => adminPost(`/orders/${this.enc()}/reminder`, {}), 'Reminder queued.');
    if (d.upload) {
      this.uploadKind = d.upload as 'fixed' | 'report';
      this.picker.accept = d.upload === 'fixed' ? '.json,application/json' : '.pdf,application/pdf';
      this.picker.value = '';
      return this.picker.click();
    }
    if (d.weekAdd !== undefined) {
      this.weekRows().push({ cost: '', runs: '' });
      return this.drawPanel(`week-cost-${this.weekRows().length - 1}`);
    }
    if (d.weekDel) {
      this.weekRows().splice(Number(d.weekDel), 1);
      return this.drawPanel('week-add');
    }
    if (d.fixAdd !== undefined) {
      this.fixList().push({ rule: FIX_RULES[0], code: FIX_CODES[0], applied: true });
      return this.drawPanel(`fix-rule-${this.fixList().length - 1}`);
    }
    if (d.fixDel) {
      this.fixList().splice(Number(d.fixDel), 1);
      return this.drawPanel('fix-add');
    }
    if (d.jobRetry) return void this.act(`job-${d.jobRetry}`, () => adminPost(`/jobs/${encodeURIComponent(d.jobRetry!)}/retry`, {}), 'Queued again.');
    if (d.jobHandled) {
      const key = `j.note.${d.jobHandled}`;
      const note = (this.drafts.get(key) ?? '').trim();
      return void this.act(`job-${d.jobHandled}`, () => adminPost(`/jobs/${encodeURIComponent(d.jobHandled!)}/handled`, note ? { note } : {}), 'Marked handled.', () => this.drafts.delete(key));
    }
    if (d.retryRefund) return void this.act(`retry-${d.retryRefund}`, () => adminPost(`/refunds/${encodeURIComponent(d.retryRefund!)}/retry`, {}), 'Retry queued.');
    if (d.refund !== undefined && this.selected) {
      const id = this.selected;
      if (this.detail?.id !== id) return;
      openAdminRefundDialog(this.detail, (queued) => {
        if (queued) {
          this.pageNote = `Refund queued for order #${this.detail?.number ?? ''}.`;
          this.status.textContent = this.pageNote;
          void this.refreshPanel(id);
        }
        this.side.querySelector<HTMLElement>('[data-focus-key="refund"]')?.focus();
      });
    }
  }

  private onSubmit(e: Event): void {
    const form = (e.target as HTMLElement).closest<HTMLFormElement>('form[data-form]');
    if (!form) return;
    e.preventDefault();
    void this.save(form.dataset.form!);
  }

  private setQuery(text: string): void {
    const q = text.trim().slice(0, 200);
    if (q === this.query) return;
    this.query = q;
    this.rows = [];
    this.next = null;
    this.state = 'loading';
    this.drawList();
    void this.load();
  }

  private setTab(tab: AdminOrderTab): void {
    if (tab === this.tab) return;
    this.tab = tab;
    this.rows = [];
    this.next = null;
    this.state = 'loading';
    this.drawBar();
    this.drawList();
    void this.load();
  }

  private newQuote(): void {
    openAdminQuoteDialog((sent) => {
      if (sent) {
        this.pageNote = `Quote sent to ${sent}.`;
        this.status.textContent = this.pageNote;
      }
      this.tabsEl.querySelector<HTMLElement>('[data-new-quote]')?.focus();
    });
  }

  /* ---------- actions ---------- */

  private enc(): string {
    return encodeURIComponent(this.selected!);
  }

  /** Runs one request for control `key`: busy while it runs, its error (or done note) inline, focus kept. */
  private async act(key: string, run: () => Promise<unknown>, done?: string, after?: () => void): Promise<boolean> {
    if (this.busy.has(key) || !this.selected) return false;
    const id = this.selected;
    this.busy.add(key);
    this.msgs.delete(key);
    this.drawPanel();
    let ok = false;
    try {
      await run();
      ok = true;
      if (done) this.msgs.set(key, { text: done, err: false });
      after?.();
    } catch (err) {
      this.msgs.set(key, { text: adminErrorText(err instanceof AdminApiError ? err.adminCode : 'server_error'), err: true });
    }
    this.busy.delete(key);
    if (this.selected === id) this.drawPanel();
    return ok;
  }

  private async move(to: OrderStatusName): Promise<void> {
    const d = this.detail;
    if (!d) return;
    if (moveNeedsNote(d.status, to) && this.moving !== to) {
      this.moving = to;
      return this.drawPanel('move-note');
    }
    const note = this.moving === to ? (this.drafts.get('move.note') ?? '').trim() : '';
    if (this.moving === to && !note) {
      this.msgs.set('status', { text: adminErrorText('note_required'), err: true });
      return this.drawPanel('move-note');
    }
    await this.act('status', () => adminPost(`/orders/${this.enc()}/status`, { to, ...(note ? { note } : {}) }), `Moved to ${ADMIN_STATUS_LABEL[to]}.`, () => {
      this.moving = null;
      this.drafts.delete('move.note');
    });
  }

  private async onPicked(): Promise<void> {
    const file = this.picker.files?.[0];
    const kind = this.uploadKind;
    if (!file || !kind) return;
    const form = new FormData();
    form.set('kind', kind);
    form.set('file', file, file.name);
    await this.act(kind, () => adminUpload(`/orders/${this.enc()}/deliverables`, form), `Uploaded ${file.name}.`);
    this.picker.value = '';
  }

  private bad(key: string): void {
    this.msgs.set(key, { text: adminErrorText('bad_request'), err: true });
    this.drawPanel();
  }

  private async save(form: string): Promise<void> {
    const d = this.detail;
    if (!d) return;
    const v = (k: string, fallback: string) => this.drafts.get(k) ?? fallback;
    const clear = (prefix: string) => () => {
      for (const k of [...this.drafts.keys()]) if (k.startsWith(prefix)) this.drafts.delete(k);
    };
    const path = `/orders/${this.enc()}`;
    switch (form) {
      case 'testing': {
        const testedOn = parseWhole(v('t.tested', String(d.testedOn ?? '')), 1, 100_000);
        const equalOn = parseWhole(v('t.equal', String(d.equalOn ?? '')), 0, 100_000);
        if (testedOn === null || equalOn === null || equalOn > testedOn) return this.bad('testing');
        await this.act('testing', () => adminPost(`${path}/testing`, { testedOn, equalOn }), 'Saved.', clear('t.'));
        return;
      }
      case 'measurement': {
        const weekBeforeMinor = parseMajor(v('m.before', d.measurement ? majorText(d.measurement.weekBeforeMinor) : ''));
        const runsBefore = parseWhole(v('m.runs', d.measurement ? String(d.measurement.runsBefore) : ''), 1, 1e9);
        const weeks = this.weekRows().map((w) => ({ costMinor: parseMajor(w.cost), runs: parseWhole(w.runs, 0, 1e9) }));
        if (weekBeforeMinor === null || runsBefore === null || !weeks.length || weeks.some((w) => w.costMinor === null || w.runs === null)) return this.bad('measurement');
        await this.act('measurement', () => adminPost(`${path}/measurement`, { weekBeforeMinor, runsBefore, weeks }), 'Saved.', () => {
          clear('m.')();
          this.weeks = null;
        });
        return;
      }
      case 'spend': {
        const checked = v('s.checked', String(d.spendProofChecked === true)) === 'true';
        const monthlySpendMinor = parseMajor(v('s.monthly', d.spendProofMonthlyMinor !== null ? majorText(d.spendProofMonthlyMinor) : ''));
        const provider = v('s.provider', d.spendProvider ?? SPEND_PROVIDERS[0]);
        if (monthlySpendMinor === null) return this.bad('spend');
        await this.act('spend', () => adminPost(`${path}/spend-proof`, { checked, monthlySpendMinor, provider }), 'Saved.', clear('s.'));
        return;
      }
      case 'hours': {
        const text = v('h.hours', d.outcome?.hoursSpent != null ? String(d.outcome.hoursSpent) : '').trim();
        const hours = /^\d+(\.\d{1,2})?$/.test(text) ? Number(text) : NaN;
        if (!(hours > 0 && hours <= 200)) return this.bad('hours');
        await this.act('hours', () => adminPost(`${path}/hours`, { hours }), 'Saved.', clear('h.'));
        return;
      }
      case 'fixes': {
        const fixes = this.fixList().map((f) => ({ ruleId: f.rule, fixCode: f.code, applied: f.applied }));
        await this.act('fixes', () => adminPost(`${path}/fixes`, { fixes }), 'Saved.', () => (this.fixRows = null));
        return;
      }
      case 'patch': {
        const dueDate = v('p.due', d.dueDate ?? '');
        const note = v('p.note', d.adminNote ?? '');
        await this.act('patch', () => adminPatch(path, { ...(dueDate ? { dueDate } : {}), note }), 'Saved.', clear('p.'));
        return;
      }
      case 'claim': {
        const note = v('c.note', '').trim();
        if (!note) {
          this.msgs.set('claim', { text: adminErrorText('note_required'), err: true });
          return this.drawPanel();
        }
        await this.act('claim', () => adminPost(`${path}/claim/close`, { note }), 'Claim closed without a refund.', clear('c.'));
        return;
      }
      case 'withdraw': {
        const day = v('w.day', '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return this.bad('withdraw');
        await this.act('withdraw', () => adminPost(`${path}/withdraw`, { receivedAt: withdrawalReceivedAt(day, Date.now()) }), 'Withdrawal recorded.', clear('w.'));
        return;
      }
    }
  }

  private weekRows(): Week[] {
    if (!this.weeks) {
      const m = this.detail?.measurement;
      this.weeks = m && m.weeks.length ? m.weeks.map((w) => ({ cost: majorText(w.costMinor), runs: String(w.runs) })) : [{ cost: '', runs: '' }];
    }
    return this.weeks;
  }

  private fixList(): Fix[] {
    this.fixRows ??= (this.detail?.fixes ?? []).map((f) => ({ rule: f.ruleId, code: f.fixCode, applied: f.applied }));
    return this.fixRows;
  }

  /* ---------- drawing ---------- */

  /** Replaces `el`'s markup and puts focus back on the same control (by data-focus-key), or on `want`, or the region. */
  private paint(el: HTMLElement, html: string, want?: string): void {
    const active = document.activeElement instanceof HTMLElement && el.contains(document.activeElement) ? document.activeElement : null;
    const key = want ?? active?.getAttribute('data-focus-key') ?? null;
    el.innerHTML = html;
    if (!active && !want) return;
    const target = key ? el.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]`) : null;
    if (target) return target.focus();
    el.tabIndex = -1;
    el.focus();
  }

  private drawBar(): void {
    const tabs = ORDER_TABS.map((t) => {
      const n = this.counts ? this.counts[t.count] : null;
      return `<button type="button" class="ao-tab" data-tab="${t.id}" data-focus-key="tab-${t.id}" aria-pressed="${t.id === this.tab}">${esc(t.label)}${n === null ? '' : ` <span class="mono ao-n">${n}</span>`}</button>`;
    }).join('');
    this.paint(this.tabsEl, `<div class="ao-tabs" role="group" aria-label="Order tabs">${tabs}</div>
      <button type="button" class="btn btnq ao-new" data-new-quote data-focus-key="new-quote">${iconSvg('plus', 18, 1.6)}New quote</button>`);
  }

  private drawList(): void {
    let html: string;
    if (this.state === 'loading') html = '<p class="ao-wait" role="status">Loading orders.</p>';
    else if (this.state === 'error') html = '<p class="ao-wait" role="alert">Could not load the orders. <button type="button" class="linkbtn" data-retry-load data-focus-key="retry-load">Try again</button></p>';
    else if (!this.rows.length) html = `<p class="ao-wait">${this.query ? 'No orders match the search.' : this.tab === 'needs_me' ? 'Nothing needs you right now.' : 'No orders here.'}</p>`;
    else {
      const body = this.rows.map((r) => {
        const v = orderRowView(r);
        const sel = r.id === this.selected;
        return `<tr class="ao-row${sel ? ' sel' : ''}" data-row="${esc(r.id)}" data-testid="order-row"${sel ? ' aria-current="true"' : ''}>
          <td class="td"><button type="button" class="ao-open mono" data-open="${esc(r.id)}" data-focus-key="open-${esc(r.id)}" aria-label="Open order ${esc(v.number)}">${esc(v.number)}</button></td>
          <td class="td"><span class="ao-client">${esc(v.client)}</span><span class="mono ao-sub">${esc(v.sub)}</span></td>
          <td class="td ao-c-wide">${esc(v.sizes)}</td>
          <td class="td mono ao-r">${esc(v.amount)}</td>
          <td class="td ao-c-wide">${esc(v.paid)}</td>
          <td class="td"><span class="ao-st ao-${v.status.tone}"><span class="ao-dot"></span>${esc(v.status.label)}</span>${v.needs.length ? `<span class="ao-needs">${esc(v.needs.join(' · '))}</span>` : ''}</td>
          <td class="td mono ao-c-wide">${esc(v.due)}</td></tr>`;
      }).join('');
      html = `<div class="ao-scroll"><table class="ao-t"><thead><tr><th class="th">Order</th><th class="th">Client</th><th class="th ao-c-wide">Sizes</th><th class="th ao-r">Amount</th><th class="th ao-c-wide">Paid</th><th class="th">Status</th><th class="th ao-c-wide">Due</th></tr></thead>
        <tbody>${body}</tbody></table></div>
        ${this.next ? `<div class="ao-more"><button type="button" class="btn btnq" data-more data-focus-key="more" aria-disabled="${this.loadingMore}">${this.loadingMore ? 'Loading…' : 'Show older orders'}</button></div>` : ''}`;
    }
    this.paint(this.list, html);
  }

  private msg(key: string): string {
    const m = this.msgs.get(key);
    return m ? `<p class="ao-msg${m.err ? ' err' : ''}" role="${m.err ? 'alert' : 'status'}" data-testid="msg-${esc(key)}">${esc(m.text)}</p>` : '';
  }

  /** A panel button: `key` names its request (busy state, message); `focusKey` defaults to it. */
  private btn(key: string, label: string, attrs: string, cls = 'btn btnq ao-sm', focusKey = key): string {
    const busy = this.busy.has(key);
    return `<button class="${cls}" ${attrs} data-focus-key="${esc(focusKey)}" aria-disabled="${busy}">${esc(busy ? 'Working…' : label)}</button>`;
  }

  private drawPanel(want?: string): void {
    this.side.hidden = this.selected === null;
    this.grid.classList.toggle('has-panel', this.selected !== null);
    if (this.selected === null) return void (this.side.innerHTML = '');
    const d = this.detail;
    let html: string;
    if (!d) {
      html = this.panel === 'gone'
        ? `<div class="ao-sec"><p>This order does not exist.</p><button type="button" class="btn btnq ao-sm" data-close-panel data-focus-key="close">Close</button></div>`
        : this.panel === 'error'
          ? `<div class="ao-sec"><p role="alert">Could not load the order. <button type="button" class="linkbtn" data-retry-panel data-focus-key="retry-panel">Try again</button></p></div>`
          : '<div class="ao-sec"><p class="ao-wait" role="status">Loading the order.</p></div>';
    } else html = this.panelHtml(d);
    this.paint(this.side, html, want);
  }

  private panelHtml(d: AdminOrderDetail): string {
    const cur = d.currency;
    const money = (m: number) => formatMinor(m, cur);
    const head = [`Order #${d.number}`, d.paidAt !== null ? `paid ${dayText(madridIsoDay(d.paidAt))}` : 'not paid', d.dueDate ? `due ${dayText(d.dueDate)}` : null].filter(Boolean).join(' · ');
    const parts: string[] = [];
    parts.push(`<div class="ao-sec ao-head"><div class="ao-hrow"><span class="mono ao-k">${esc(head)}</span>
        <button type="button" class="ao-x" data-close-panel data-focus-key="close" aria-label="Close the order">${iconSvg('close', 18, 1.6)}</button></div>
      <h2 tabindex="-1" data-focus-key="panel-h">${esc(d.companyName || d.email || 'Deleted account')}</h2>
      <span class="ao-meta">${esc([d.email ?? 'no account', countryName(d.country), cur].join(' · '))}</span>
      ${d.userId ? `<a class="lnk ao-small" href="/admin/client?id=${encodeURIComponent(d.userId)}" data-focus-key="client">Client page</a>` : ''}
      ${d.needsMeWhy.length ? `<p class="ao-needs-p" data-testid="needs-me">${esc(d.needsMeWhy.map((c) => NEEDS_ME_LABEL[c] ?? c).join(' · '))}</p>` : ''}</div>`);

    const lines = d.lines.map((l) => `<div class="ao-line"><span class="mono ao-wf">${esc(l.name)}</span>
        <span class="ao-meta">${esc(l.size === 'custom' ? 'Custom quote' : `Size ${l.size}`)}${l.hotspots !== null ? ` · ${l.hotspots} ${l.hotspots === 1 ? 'hotspot' : 'hotspots'}` : ''}${l.delivery ? ` · ${l.delivery.min === l.delivery.max ? l.delivery.min : `${l.delivery.min}–${l.delivery.max}`} working days` : ''}</span></div>`).join('');
    parts.push(`<div class="ao-sec ao-two"><div><p class="ao-label">${d.lines.length === 1 ? 'Workflow' : 'Workflows'}</p>${lines}</div>
      <div><p class="ao-label">Payment</p><p class="mono ao-v">${esc(money(d.totalMinor))}${d.paidAt !== null ? ' · Stripe' : ''}${d.taxMinor ? ` <span class="ao-meta">incl. ${esc(money(d.taxMinor))} VAT</span>` : ''}</p>
        <p class="mono ao-meta">${esc(d.holdedInvoiceNumber ?? 'No invoice yet')}</p><p class="ao-meta" data-testid="terms">${esc(d.termsLabel)}</p></div></div>`);

    // Status: the rail as read-only history, then the moves the server allows.
    const rail = statusRail(d).map((s) => `<li class="ao-rs${s.current ? ' cur' : ''}${s.date ? ' on' : ''}"${s.current ? ' aria-current="step"' : ''}>
        <span class="ao-dot ao-${statusTone(s.status)}"></span><span>${esc(s.label)}</span><span class="mono ao-meta">${esc(s.date ?? '')}</span></li>`).join('');
    const moves = ADMIN_MOVES[d.status];
    const noteField = this.moving ? `<label class="ao-field">Why it closes (the client does not see this)<textarea class="inp" data-field="move.note" data-focus-key="move-note" maxlength="500">${esc(this.drafts.get('move.note') ?? '')}</textarea></label>` : '';
    const moveBtns = moves.map((to) => this.btn('status', this.moving === to ? 'Confirm' : moveLabel(d.status, to), `type="button" data-move="${to}"`, undefined, `move-${to}`)).join('');
    parts.push(`<div class="ao-sec"><p class="ao-label">Status</p><ol class="ao-rail" aria-label="Status history">${rail}</ol>
      ${moves.length ? `${noteField}<div class="ao-acts" data-focus-key="status-moves" tabindex="-1">${moveBtns}${this.moving ? '<button type="button" class="btn btnq ao-sm" data-move-cancel data-focus-key="move-cancel">Cancel</button>' : ''}</div>
        <p class="ao-meta">The client sees each change in the portal and gets an email.</p>` : ''}${this.msg('status')}</div>`);

    // From the client.
    const inputs = d.files.filter((f) => f.kind === 'input' && f.deletedAt === null);
    const proofs = d.files.filter((f) => f.kind === 'spend_proof' && f.deletedAt === null);
    const fileLink = (f: AdminOrderDetail['files'][number], meta: string) => `<div class="ao-file"><a class="lnk mono" href="${esc(adminFileHref(d.id, f.id))}" download data-focus-key="file-${esc(f.id)}">${esc(f.name)}</a><span class="ao-meta">${esc(meta)}</span></div>`;
    const range = d.inputs.min === d.inputs.max ? `${d.inputs.min}` : `${d.inputs.min}–${d.inputs.max}`;
    const inputsLine = d.inputsReceivedAt !== null ? `Received ${adminDay(d.inputsReceivedAt)}` : d.inputsRequestedAt !== null ? `Requested ${adminDay(d.inputsRequestedAt)} · not uploaded yet` : 'Not requested yet';
    const reminder = d.status === 'data_requested' && d.inputsReceivedAt === null && d.userId;
    parts.push(`<div class="ao-sec"><p class="ao-label">From the client</p>
      ${d.lines.filter((l) => l.export && l.workflowId).map((l) => `<div class="ao-item" data-testid="workflow-export">${iconSvg('check', 18, 1.6)}<div><p class="ao-it">Workflow export</p>
        <a class="lnk mono ao-small" href="${esc(adminExportHref(d.id, l.workflowId!))}" download data-focus-key="export-${l.id}">${esc(l.export!.fileName)}</a>
        <p class="ao-meta">Uploaded ${esc(adminDay(l.export!.savedAt))} · keys removed</p></div></div>`).join('')}
      <div class="ao-item ao-warn-${d.inputsReceivedAt !== null ? 'no' : 'yes'}">${iconSvg(d.inputsReceivedAt !== null ? 'check' : 'alert', 18, 1.6)}<div><p class="ao-it">${esc(range)} past inputs</p><p class="ao-meta">${esc(inputsLine)}</p></div></div>
      ${inputs.map((f) => fileLink(f, `${f.items ?? 0} items · ${adminDay(f.createdAt)}`)).join('')}
      ${d.usesN8n ? '<p class="ao-meta">n8n connected · execution data read via API</p>' : ''}
      ${proofs.length ? `<p class="ao-it">Spend proof</p>${proofs.map((f) => fileLink(f, adminDay(f.createdAt))).join('')}` : ''}
      ${reminder ? `<div class="ao-acts">${this.btn('reminder', 'Send a reminder', 'type="button" data-reminder')}</div>` : ''}${this.msg('reminder')}</div>`);

    // Deliverables.
    const live = (kind: 'fixed' | 'report') => d.files.find((f) => f.kind === kind && f.deletedAt === null);
    const deliver = DELIVERY_STATUSES.includes(d.status);
    const up = (kind: 'fixed' | 'report', label: string) => {
      const f = live(kind);
      return `<div class="ao-up">${f ? fileLink(f, adminDay(f.createdAt)) : `<span class="ao-meta">${esc(label)}: none yet</span>`}
        ${deliver ? this.btn(kind, `${f ? 'Replace' : 'Upload'} ${label.toLowerCase()}`, `type="button" data-upload="${kind}"`, 'btn btnq ao-sm ao-upbtn') : ''}${this.msg(kind)}</div>`;
    };
    parts.push(`<div class="ao-sec"><p class="ao-label">Deliverables</p>${up('fixed', 'Fixed workflow (.json)')}${up('report', 'Report (.pdf)')}
      ${deliver ? '' : '<p class="ao-meta">Deliverables are uploaded while the order is in progress, delivered or measuring.</p>'}</div>`);

    if (ENTRY_STATUSES.includes(d.status)) parts.push(this.entries(d));

    // Due date and internal note.
    parts.push(`<form class="ao-sec" data-form="patch"><p class="ao-label">Due date and internal note</p>
      <label class="ao-field">Due date<input class="inp mono" type="date" data-field="p.due" data-focus-key="p-due" value="${esc(this.drafts.get('p.due') ?? d.dueDate ?? '')}"></label>
      <label class="ao-field">Internal notes<textarea class="inp" data-field="p.note" data-focus-key="p-note" maxlength="2000">${esc(this.drafts.get('p.note') ?? d.adminNote ?? '')}</textarea></label>
      <div class="ao-acts">${this.btn('patch', 'Save', 'type="submit"')}</div>${this.msg('patch')}</form>`);

    // Failed jobs (ruling T8-r1): retry, or mark handled with an optional note.
    if (d.jobs.length) {
      const rows = d.jobs.map((j) => `<li class="ao-ref" data-testid="failed-job"><p class="mono ao-meta">${esc(failedJobText(j))}</p>
          <label class="ao-field">Note (optional)<input class="inp" data-field="j.note.${j.id}" data-focus-key="job-note-${j.id}" maxlength="500" value="${esc(this.drafts.get(`j.note.${j.id}`) ?? '')}"></label>
          <div class="ao-acts">${this.btn(`job-${j.id}`, 'Retry', `type="button" data-job-retry="${j.id}"`, undefined, `job-retry-${j.id}`)}${this.btn(`job-${j.id}`, 'Mark handled', `type="button" data-job-handled="${j.id}"`, undefined, `job-handled-${j.id}`)}</div>${this.msg(`job-${j.id}`)}</li>`).join('');
      parts.push(`<div class="ao-sec"><p class="ao-label">Failed jobs</p><ul class="ao-refs">${rows}</ul></div>`);
    }

    // Refunds.
    if (d.refunds.length) {
      const rows = d.refunds.map((r) => `<li class="ao-ref"><div><span class="mono">${esc(money(r.amountMinor))}</span> <span class="ao-meta">${esc(r.reason)} · ${esc(adminDay(r.createdAt))}${r.steps.creditNote?.number ? ` · credit note ${esc(r.steps.creditNote.number)}` : ''}</span></div>
          <p class="ao-meta" data-testid="refund-state">${esc(refundState(r))}</p>
          ${r.steps.failed && !r.steps.retriedBy ? `<div class="ao-acts">${this.btn(`retry-${r.id}`, 'Retry', `type="button" data-retry-refund="${esc(r.id)}"`)}</div>` : ''}${this.msg(`retry-${r.id}`)}</li>`).join('');
      parts.push(`<div class="ao-sec"><p class="ao-label">Refunds</p><ul class="ao-refs">${rows}</ul></div>`);
    }

    // The open claim.
    const claim = d.claims.find((c) => c.status === 'open');
    if (claim) {
      const weeks = d.measurement?.weeks.length ?? 0;
      const facts = [
        ['Filed', adminDateTime(claim.at)],
        ['Went live', d.liveAt !== null ? adminDay(d.liveAt) : 'Not live'],
        ['Measured weeks', `${weeks} of ${claimFullWeeks(d)}`],
        ['Saved so far', d.saving ? money(d.saving.savedMinor) : 'No measurement'],
        ['Spend proof', d.spendProofChecked === true ? `Checked · ${d.spendProofMonthlyMinor !== null ? `${money(d.spendProofMonthlyMinor)}/month` : ''}` : d.spendProofChecked === false ? 'Not confirmed' : 'Not checked'],
        ['Guarantee', d.guaranteeVoid ? `Void (${d.guaranteeVoid})` : 'Applies'],
      ];
      parts.push(`<form class="ao-sec" data-form="claim" data-testid="claim"><p class="ao-label">Guarantee claim</p>
        ${claim.message ? `<blockquote class="ao-quote">${esc(claim.message)}</blockquote>` : '<p class="ao-meta">No message.</p>'}
        <dl class="ao-facts">${facts.map(([k, val]) => `<div><dt>${esc(k!)}</dt><dd class="mono">${esc(val!)}</dd></div>`).join('')}</dl>
        <label class="ao-field">Why it closes without a refund<textarea class="inp" data-field="c.note" data-focus-key="c-note" maxlength="2000">${esc(this.drafts.get('c.note') ?? '')}</textarea></label>
        <div class="ao-acts">${this.btn('claim', 'Close without refund', 'type="submit"')}</div>${this.msg('claim')}</form>`);
    }

    // A withdrawal an individual sent by email.
    if (d.buyerKind === 'private' && WITHDRAW_STATUSES.includes(d.status) && d.paidAt !== null && d.withdrawnAt === null) {
      parts.push(`<form class="ao-sec" data-form="withdraw"><p class="ao-label">Record a withdrawal received by email</p>
        <label class="ao-field">Received on<input class="inp mono" type="date" data-field="w.day" data-focus-key="w-day" max="${madridIsoDay(Date.now())}" value="${esc(this.drafts.get('w.day') ?? '')}"></label>
        <div class="ao-acts">${this.btn('withdraw', 'Record withdrawal', 'type="submit"')}</div>${this.msg('withdraw')}</form>`);
    }

    if (d.paidAt !== null && d.status !== 'refunded') {
      parts.push(`<div class="ao-sec"><button type="button" class="btn danger ao-sm" data-refund data-focus-key="refund">Refund order</button></div>`);
    }
    return parts.join('');
  }

  /** Testing, measurement, spend proof, hours and fixes. */
  private entries(d: AdminOrderDetail): string {
    const v = (k: string, fallback: string) => esc(this.drafts.get(k) ?? fallback);
    const cur = d.currency;
    const field = (label: string, key: string, value: string, extra = '') => `<label class="ao-field">${esc(label)}<input class="inp mono" data-field="${key}" data-focus-key="${key.replace('.', '-')}" value="${value}" ${extra}></label>`;
    const out: string[] = [];
    out.push(`<form class="ao-sec" data-form="testing"><p class="ao-label">Testing</p><div class="ao-grid2">
      ${field('Tested on (inputs)', 't.tested', v('t.tested', d.testedOn !== null ? String(d.testedOn) : ''), 'inputmode="numeric"')}
      ${field('Same results on', 't.equal', v('t.equal', d.equalOn !== null ? String(d.equalOn) : ''), 'inputmode="numeric"')}</div>
      <div class="ao-acts">${this.btn('testing', 'Save', 'type="submit"')}</div>${this.msg('testing')}</form>`);

    const weeks = this.weekRows().map((w, i) => `<div class="ao-week"><span class="mono ao-meta">${i + 1}</span>
        <input class="inp mono" aria-label="Week ${i + 1} cost, ${cur}" data-week="${i}:cost" data-focus-key="week-cost-${i}" inputmode="decimal" placeholder="0.00" value="${esc(w.cost)}">
        <input class="inp mono" aria-label="Week ${i + 1} runs" data-week="${i}:runs" data-focus-key="week-runs-${i}" inputmode="numeric" placeholder="runs" value="${esc(w.runs)}">
        <button type="button" class="ao-x" data-week-del="${i}" data-focus-key="week-del-${i}" aria-label="Remove week ${i + 1}">${iconSvg('close', 16, 1.6)}</button></div>`).join('');
    out.push(`<form class="ao-sec" data-form="measurement"><p class="ao-label">Measurement, from the client's invoice</p><div class="ao-grid2">
      ${field(`Week before, ${cur}`, 'm.before', v('m.before', d.measurement ? majorText(d.measurement.weekBeforeMinor) : ''), 'inputmode="decimal" placeholder="0.00"')}
      ${field('Runs that week', 'm.runs', v('m.runs', d.measurement ? String(d.measurement.runsBefore) : ''), 'inputmode="numeric"')}</div>
      <p class="ao-meta">Weeks after go-live: cost, ${esc(cur)} and runs</p><div class="ao-weeks">${weeks}</div>
      <div class="ao-acts"><button type="button" class="btn btnq ao-sm" data-week-add data-focus-key="week-add">Add a week</button>${this.btn('measurement', 'Save', 'type="submit"')}</div>
      ${d.saving ? `<p class="ao-meta">Saved so far ${esc(formatMinor(d.saving.savedMinor, cur))} over ${d.saving.weeksMeasured} ${d.saving.weeksMeasured === 1 ? 'week' : 'weeks'}</p>` : ''}${this.msg('measurement')}</form>`);

    const checked = (this.drafts.get('s.checked') ?? String(d.spendProofChecked === true)) === 'true';
    const provider = this.drafts.get('s.provider') ?? d.spendProvider ?? SPEND_PROVIDERS[0];
    out.push(`<form class="ao-sec" data-form="spend"><p class="ao-label">Spend proof</p>
      <label class="ao-check"><input type="checkbox" data-field="s.checked" data-focus-key="s-checked"${attr(checked, 'checked')}>Proof checked</label>
      <div class="ao-grid2">${field(`Monthly spend, ${cur}`, 's.monthly', v('s.monthly', d.spendProofMonthlyMinor !== null ? majorText(d.spendProofMonthlyMinor) : ''), 'inputmode="decimal" placeholder="0.00"')}
      <label class="ao-field">Provider<select class="inp" data-field="s.provider" data-focus-key="s-provider">${SPEND_PROVIDERS.map((p) => `<option${attr(p === provider, 'selected')}>${p}</option>`).join('')}</select></label></div>
      <div class="ao-acts">${this.btn('spend', 'Save', 'type="submit"')}</div>${this.msg('spend')}</form>`);

    out.push(`<form class="ao-sec" data-form="hours"><p class="ao-label">Hours</p>
      ${field('Hours spent', 'h.hours', v('h.hours', d.outcome?.hoursSpent != null ? String(d.outcome.hoursSpent) : ''), 'inputmode="decimal"')}
      <div class="ao-acts">${this.btn('hours', 'Save', 'type="submit"')}</div>${this.msg('hours')}</form>`);

    const fixes = this.fixList().map((f, i) => `<div class="ao-fix">
        <select class="inp mono" aria-label="Fix ${i + 1} rule" data-fix="${i}:rule" data-focus-key="fix-rule-${i}">${FIX_RULES.map((r) => `<option${attr(r === f.rule, 'selected')}>${r}</option>`).join('')}</select>
        <select class="inp mono" aria-label="Fix ${i + 1} fix" data-fix="${i}:code" data-focus-key="fix-code-${i}">${FIX_CODES.map((c) => `<option${attr(c === f.code, 'selected')}>${c}</option>`).join('')}</select>
        <label class="ao-check"><input type="checkbox" data-fix="${i}:applied" data-focus-key="fix-applied-${i}"${attr(f.applied, 'checked')}>Applied</label>
        <button type="button" class="ao-x" data-fix-del="${i}" data-focus-key="fix-del-${i}" aria-label="Remove fix ${i + 1}">${iconSvg('close', 16, 1.6)}</button></div>`).join('');
    out.push(`<form class="ao-sec" data-form="fixes"><p class="ao-label">Fixes</p>${fixes || '<p class="ao-meta">None entered.</p>'}
      <div class="ao-acts"><button type="button" class="btn btnq ao-sm" data-fix-add data-focus-key="fix-add">Add a fix</button>${this.btn('fixes', 'Save', 'type="submit"')}</div>${this.msg('fixes')}</form>`);
    return out.join('');
  }
}

if (!customElements.get('admin-orders')) customElements.define('admin-orders', AdminOrders);
