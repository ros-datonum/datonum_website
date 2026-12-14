// <admin-app>: the back-office shell (board Backoffice). Checks the session first: signed out goes to /sign-in and back; a signed-in
// account that is not an admin sees "Page not found" in place and nothing else happens (no /api/admin request, no stream). An admin
// gets the chip, one live stream (src/lib/live.ts) and the nav counts: loaded on the stream's first `hello`, on every `admin`
// event and once per reconnect. Every event is re-dispatched on `window` (`datonum:live`) for the page's own island, as in
// <portal-app>. Each counts load is re-dispatched too (ADMIN_COUNTS_EVENT), for the Orders tabs. Nothing here polls.
import { requireAdminSession, signOut, type SessionUser } from '../lib/api';
import { getCounts } from '../lib/adminApi';
import { adminChip, badgeCount, ADMIN_COUNTS_EVENT, ADMIN_NAV, type AdminCounts } from '../lib/adminView';
import { connectLive, dispatchLive, expectSignOut } from '../lib/live';

class AdminApp extends HTMLElement {
  private user: SessionUser | null = null;
  /** The last counts loaded (read by the page's island when it starts after them). */
  counts: AdminCounts | null = null;
  private stopLive: (() => void) | null = null;
  /** Counts loading now, and whether another load was asked for meanwhile (events during a load coalesce into one more). */
  private loading: Promise<void> | null = null;
  private again = false;

  private $<T extends HTMLElement>(sel: string): T | null {
    return this.querySelector<T>(sel);
  }

  connectedCallback(): void {
    for (const b of this.querySelectorAll<HTMLButtonElement>('[data-sign-out]')) {
      b.addEventListener('click', async () => {
        b.disabled = true;
        expectSignOut();
        await signOut().catch(() => {});
        location.assign('/');
      });
    }
    void requireAdminSession().then((s) => {
      if (!s.isAdmin) return this.showNotFound();
      this.user = s.user;
      this.dataset.state = 'admin';
      this.renderChip();
      this.stopLive ??= connectLive({
        onReady: () => {
          dispatchLive({ type: 'reconnect' });
          void this.loadCounts();
        },
        onEvent: (e) => {
          dispatchLive(e);
          if (e.type === 'admin') void this.loadCounts();
        },
        onReconnect: () => {
          dispatchLive({ type: 'reconnect' });
          void this.loadCounts();
        },
      });
    });
  }

  disconnectedCallback(): void {
    this.stopLive?.();
    this.stopLive = null;
  }

  /** Any /admin address for a signed-in account that is not an admin: the page is missing, whatever was asked for. */
  private showNotFound(): void {
    this.dataset.state = 'not-found';
    this.$<HTMLElement>('[data-content]')!.hidden = true;
    const nf = this.$<HTMLElement>('[data-not-found]')!;
    nf.hidden = false;
    document.title = 'Page not found · Datonum';
    this.$<HTMLElement>('#main')?.focus();
  }

  private renderChip(): void {
    const chip = adminChip(this.user!);
    this.$('[data-avatar]')!.textContent = chip.initial;
    this.$('[data-who]')!.textContent = chip.who;
    this.$('[data-sub]')!.textContent = chip.sub;
    this.$('[data-chip]')!.hidden = false;
  }

  /** One counts request at a time; an event that lands during it asks for exactly one more. */
  private loadCounts(): Promise<void> {
    if (this.loading) {
      this.again = true;
      return this.loading;
    }
    this.loading = (async () => {
      do {
        this.again = false;
        try {
          this.counts = await getCounts();
          this.renderCounts();
          window.dispatchEvent(new CustomEvent<AdminCounts>(ADMIN_COUNTS_EVENT, { detail: this.counts }));
        } catch {
          // Keep the last numbers; the next event or reconnect loads them again.
        }
      } while (this.again);
    })().finally(() => (this.loading = null));
    return this.loading;
  }

  private renderCounts(): void {
    for (const item of ADMIN_NAV) {
      if (!item.count) continue;
      const el = this.$<HTMLElement>(`[data-count="${item.count}"]`);
      if (!el) continue;
      const n = badgeCount(item, this.counts);
      el.textContent = n === null ? '' : String(n);
      el.hidden = n === null;
    }
  }
}

if (!customElements.get('admin-app')) customElements.define('admin-app', AdminApp);
