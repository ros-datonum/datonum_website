// <admin-scans>: the back office's Scans and leads page (board Backoffice, "scans"): every saved scan grouped by account, and every
// anonymous scan on its own row. Loads on the shell's first live signal (the stream's hello: the account is an admin), then reads
// the first page again on every `admin` event (a scan, a client change such as consent or an unsubscribe) and on a reconnect.
// "Show older scans" pages by the server's cursor. "Email" (a lead that may be emailed) fires ADMIN_EMAIL_EVENT on `window` and
// carries data-email-lead; src/islands/AdminLeadEmailDialog.ts listens for it. Nothing runs on a timer. View logic: src/lib/adminView.ts.
import { listAdminScans } from '../lib/adminApi';
import { ADMIN_EMAIL_EVENT, scanRowView, type AdminScanRow } from '../lib/adminView';
import { onLive } from '../lib/live';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const keyOf = (r: AdminScanRow) => (r.kind === 'account' ? r.userId : r.id);

class AdminScans extends HTMLElement {
  private rows: AdminScanRow[] = [];
  private next: string | null = null;
  private state: 'loading' | 'ready' | 'error' = 'loading';
  private loading: Promise<void> | null = null;
  private again = false;
  private loadingMore = false;
  private list!: HTMLDivElement;

  connectedCallback(): void {
    this.list = document.createElement('div');
    this.list.className = 'card ao-list';
    this.list.dataset.testid = 'scans-list';
    this.replaceChildren(this.list);
    this.addEventListener('click', (e) => {
      const el = (e.target as HTMLElement).closest<HTMLElement>('[data-email-lead],[data-more],[data-retry-load]');
      if (!el) return;
      if (el.hasAttribute('data-more')) void this.loadMore();
      else if (el.hasAttribute('data-retry-load')) void this.load();
      else {
        const row = this.rows.find((r) => r.kind === 'account' && r.userId === el.dataset.emailLead);
        if (row?.kind === 'account') window.dispatchEvent(new CustomEvent(ADMIN_EMAIL_EVENT, { detail: { userId: row.userId, email: row.email } }));
      }
    });
    // Only what the list shows: a scan (new, deleted, opened) or a person's state (consent, unsubscribe, a paid order).
    onLive((sig) => {
      if (sig.type === 'reconnect' || (sig.type === 'admin' && (sig.change === 'scan' || sig.change === 'client'))) void this.load();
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
    try {
      const r = await listAdminScans();
      this.rows = r.rows;
      this.next = r.next;
      this.state = 'ready';
    } catch {
      this.state = 'error';
    }
    this.draw();
  }

  private async loadMore(): Promise<void> {
    if (this.loadingMore || !this.next) return;
    this.loadingMore = true;
    this.draw();
    try {
      const r = await listAdminScans(this.next);
      const seen = new Set(this.rows.map(keyOf));
      this.rows = [...this.rows, ...r.rows.filter((x) => !seen.has(keyOf(x)))];
      this.next = r.next;
    } catch {
      // The button stays; the next click tries again.
    }
    this.loadingMore = false;
    this.draw();
  }

  /** Redraws and puts focus back on the same control (by data-focus-key) when it was inside the list. */
  private draw(): void {
    const active = document.activeElement instanceof HTMLElement && this.list.contains(document.activeElement) ? document.activeElement : null;
    const key = active?.getAttribute('data-focus-key') ?? null;
    this.list.innerHTML = this.html();
    if (!active) return;
    const target = key ? this.list.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]`) : null;
    if (target) return target.focus();
    this.list.tabIndex = -1;
    this.list.focus();
  }

  private html(): string {
    if (this.state === 'loading') return '<p class="ao-wait" role="status">Loading scans.</p>';
    if (this.state === 'error') return '<p class="ao-wait" role="alert">Could not load the scans. <button type="button" class="linkbtn" data-retry-load data-focus-key="retry-load">Try again</button></p>';
    if (!this.rows.length) return '<p class="ao-wait">No scans yet.</p>';
    const body = this.rows.map((r) => {
      const v = scanRowView(r);
      const k = keyOf(r);
      const who = r.kind === 'account'
        ? `<a class="as-mail" href="/admin/client?id=${encodeURIComponent(r.userId)}" data-focus-key="client-${esc(k)}">${esc(v.email)}</a>`
        : `<span class="as-none">${esc(v.email)}</span>`;
      const order = v.order.text ? `<span class="as-ord as-${v.order.tone}">${esc(v.order.text)}</span>` : '';
      const action = v.action.kind === 'email'
        ? `<button type="button" class="btn btnq ao-sm" data-email-lead="${esc(k)}" data-focus-key="email-${esc(k)}" aria-label="Email ${esc(v.email)}">${esc(v.action.label)}</button>`
        : v.action.label ? `<span class="as-none" data-testid="no-email">${esc(v.action.label)}</span>` : '';
      return `<tr class="ao-row as-row" data-kind="${r.kind}" data-row="${esc(k)}" data-testid="scan-row">
        <td class="td">${who}</td><td class="td mono">${esc(v.workflows)}</td><td class="td mono">${esc(v.hotspots)}</td>
        <td class="td mono ao-c-wide">${esc(v.sizes)}</td><td class="td ao-c-wide as-rep">${esc(v.report)}</td>
        <td class="td">${order}</td><td class="td ao-r">${action}</td></tr>`;
    }).join('');
    return `<div class="ao-scroll"><table class="ao-t"><thead><tr><th class="th">Email</th><th class="th">Workflows</th><th class="th">Hotspots</th>
      <th class="th ao-c-wide">Sizes</th><th class="th ao-c-wide">Report</th><th class="th">Order</th><th class="th"><span class="as-sr">Action</span></th></tr></thead>
      <tbody>${body}</tbody></table></div>
      ${this.next ? `<div class="ao-more"><button type="button" class="btn btnq" data-more data-focus-key="more" aria-disabled="${this.loadingMore}">${this.loadingMore ? 'Loading…' : 'Show older scans'}</button></div>` : ''}`;
  }
}

if (!customElements.get('admin-scans')) customElements.define('admin-scans', AdminScans);
