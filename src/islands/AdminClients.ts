// <admin-clients>: the back office's Clients list (board Backoffice, "clients"). Tabs "Clients" (an account with a paid order) and
// "All" (every account), a search box (email, company, billing name; runs on Enter, clearing shows the tab again) and a table of
// accounts newest first; a row opens the client page (/admin/client?id=). Loads on the shell's first live signal, then reads the
// first page again on every `admin` event (a new account, a consent change, a paid order) and on a reconnect; "Show more" pages by
// the server's cursor. Nothing runs on a timer. View logic: src/lib/adminView.ts.
import { listAdminClients } from '../lib/adminApi';
import { adminClientHref, clientRowView, type AdminClientRow } from '../lib/adminView';
import { onLive } from '../lib/live';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
type Filter = 'clients' | 'all';
const TABS: { id: Filter; label: string }[] = [{ id: 'clients', label: 'Clients' }, { id: 'all', label: 'All' }];

class AdminClients extends HTMLElement {
  private rows: AdminClientRow[] = [];
  private next: string | null = null;
  private filter: Filter = 'clients';
  private query = '';
  private state: 'loading' | 'ready' | 'error' = 'loading';
  private started = false;
  /** Bumped by every load that replaces the list, so an older answer never overwrites a newer one. */
  private seq = 0;
  private loadingMore = false;
  private tabsEl!: HTMLDivElement;
  private list!: HTMLDivElement;

  connectedCallback(): void {
    this.tabsEl = document.createElement('div');
    this.tabsEl.className = 'ao-bar';
    const search = document.createElement('form');
    search.className = 'ao-search';
    search.setAttribute('role', 'search');
    search.innerHTML = '<input type="search" class="inp" name="q" maxlength="200" placeholder="Search email, company or name" aria-label="Search clients">';
    const q = search.elements.namedItem('q') as HTMLInputElement;
    search.addEventListener('submit', (e) => {
      e.preventDefault();
      this.setQuery(q.value);
    });
    search.addEventListener('input', () => {
      if (!q.value.trim() && this.query) this.setQuery('');
    });
    (document.querySelector('.ad-head') ?? this.tabsEl).append(search);
    this.list = document.createElement('div');
    this.list.className = 'card ao-list';
    this.list.dataset.testid = 'clients-list';
    this.replaceChildren(this.tabsEl, this.list);
    this.addEventListener('click', (e) => {
      const el = (e.target as HTMLElement).closest<HTMLElement>('[data-tab],[data-more],[data-retry-load]');
      if (!el) return;
      if (el.dataset.tab) this.setFilter(el.dataset.tab as Filter);
      else if (el.hasAttribute('data-more')) void this.loadMore();
      else void this.load();
    });
    onLive((sig) => {
      if (sig.type === 'reconnect' || sig.type === 'admin') {
        this.started = true;
        void this.load();
      }
    });
    this.draw();
  }

  private setFilter(f: Filter): void {
    if (f === this.filter) return;
    this.filter = f;
    this.state = 'loading';
    this.draw();
    if (this.started) void this.load();
  }

  private setQuery(text: string): void {
    this.query = text.trim();
    this.state = 'loading';
    this.draw();
    if (this.started) void this.load();
  }

  private async load(): Promise<void> {
    const mine = ++this.seq;
    try {
      const r = await listAdminClients({ filter: this.filter, q: this.query });
      if (mine !== this.seq) return;
      this.rows = r.rows;
      this.next = r.next;
      this.state = 'ready';
    } catch {
      if (mine !== this.seq) return;
      this.state = 'error';
    }
    this.draw();
  }

  private async loadMore(): Promise<void> {
    if (this.loadingMore || !this.next) return;
    const mine = this.seq;
    this.loadingMore = true;
    this.draw();
    try {
      const r = await listAdminClients({ filter: this.filter, q: this.query, before: this.next });
      if (mine === this.seq) {
        const seen = new Set(this.rows.map((x) => x.userId));
        this.rows = [...this.rows, ...r.rows.filter((x) => !seen.has(x.userId))];
        this.next = r.next;
      }
    } catch {
      // The button stays; the next click tries again.
    }
    this.loadingMore = false;
    this.draw();
  }

  /** Redraws the tabs and the list; focus goes back to the same control (by data-focus-key) when it was inside. */
  private draw(): void {
    const active = document.activeElement instanceof HTMLElement && this.contains(document.activeElement) ? document.activeElement : null;
    const key = active?.getAttribute('data-focus-key') ?? null;
    this.tabsEl.innerHTML = `<div class="ao-tabs" role="group" aria-label="Clients">${TABS.map((t) =>
      `<button type="button" class="ao-tab" data-tab="${t.id}" data-focus-key="tab-${t.id}" aria-pressed="${t.id === this.filter}">${t.label}</button>`).join('')}</div>`;
    this.list.innerHTML = this.html();
    if (!active) return;
    const target = key ? this.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]`) : null;
    if (target) return target.focus();
    this.list.tabIndex = -1;
    this.list.focus();
  }

  private html(): string {
    if (this.state === 'loading') return '<p class="ao-wait" role="status">Loading clients.</p>';
    if (this.state === 'error') return '<p class="ao-wait" role="alert">Could not load the clients. <button type="button" class="linkbtn" data-retry-load data-focus-key="retry-load">Try again</button></p>';
    if (!this.rows.length) return `<p class="ao-wait">${this.query ? 'No clients match the search.' : this.filter === 'clients' ? 'No paid orders yet. All shows every account.' : 'No accounts yet.'}</p>`;
    const body = this.rows.map((r) => {
      const v = clientRowView(r);
      return `<tr class="ao-row as-row" data-row="${esc(r.userId)}" data-testid="client-row">
        <td class="td"><a class="as-mail" href="${esc(adminClientHref(r.userId))}" data-focus-key="client-${esc(r.userId)}">${esc(v.title)}</a>${v.sub ? `<span class="ao-sub">${esc(v.sub)}</span>` : ''}</td>
        <td class="td ao-c-wide">${esc(v.created)}</td><td class="td ao-c-wide">${esc(v.lastSeen)}</td>
        <td class="td mono ao-r">${esc(v.orders)}</td><td class="td mono ao-r">${esc(v.paid)}</td>
        <td class="td ao-c-wide as-rep">${esc(v.marketing)}</td></tr>`;
    }).join('');
    return `<div class="ao-scroll"><table class="ao-t"><thead><tr><th class="th">Client</th><th class="th ao-c-wide">Created</th><th class="th ao-c-wide">Last seen</th>
      <th class="th ao-r">Paid orders</th><th class="th ao-r">Paid</th><th class="th ao-c-wide">Marketing email</th></tr></thead><tbody>${body}</tbody></table></div>
      ${this.next ? `<div class="ao-more"><button type="button" class="btn btnq" data-more data-focus-key="more" aria-disabled="${this.loadingMore}">${this.loadingMore ? 'Loading…' : 'Show more clients'}</button></div>` : ''}`;
  }
}

if (!customElements.get('admin-clients')) customElements.define('admin-clients', AdminClients);
