// <n8n-connection>: the n8n connection page (board Portal, "n8n connection"). Reads GET /api/n8n once on the stream's first
// signal and once after each reconnect (the portal shell dispatches both as `reconnect`); everything else comes from the
// stream: `started`, `progress { done, total }`, `done { total, added, changed, noAi }`, `failed { reason }` and
// `disconnected` (another tab). Nothing here fetches on a timer. The API key is typed once, sent once (PUT /api/n8n) and
// never shown again: the connected form shows a fixed mask. Words: src/lib/n8nView.ts. Every value goes through esc().
import { ApiError, connectN8n, disconnectN8n, getN8n, syncN8n } from '../lib/api';
import { iconSvg } from '../lib/icons';
import { onLive, type LiveSignal } from '../lib/live';
import { N8N_COPY, lastSyncLine, n8nErrorText, progressLine, syncFailedText, type N8nState } from '../lib/n8nView';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

class N8nConnection extends HTMLElement {
  private state: N8nState | null = null;
  private loaded: 'loading' | 'ready' | 'error' = 'loading';
  private busy = false;
  private progress: { done: number; total: number } | null = null;
  private draft = { url: '', key: '' };
  private invalid: 'url' | 'key' | null = null;
  private loading: Promise<void> | null = null;

  connectedCallback(): void {
    this.addEventListener('click', (e) => this.onClick(e));
    this.addEventListener('input', (e) => {
      const t = e.target as HTMLInputElement;
      if (t.dataset.nField === 'url') this.draft.url = t.value;
      if (t.dataset.nField === 'key') this.draft.key = t.value;
    });
    this.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.connect();
    });
    onLive((s) => this.onSignal(s));
  }

  private $<T extends HTMLElement>(sel: string): T | null {
    return this.querySelector<T>(sel);
  }

  private onSignal(s: LiveSignal): void {
    if (s.type === 'reconnect') return void this.load();
    if (s.type !== 'n8n') return;
    const st = this.state;
    if (s.phase === 'disconnected') {
      if (st) Object.assign(st, { connected: false, url: null, lastSync: null, syncing: false });
      this.progress = null;
      return this.render();
    }
    // A sync on an account this page shows as not connected: it was connected elsewhere; read the state once.
    if (!st || !st.connected) {
      if (s.phase === 'started') void this.load();
      return;
    }
    if (s.phase === 'started') {
      st.syncing = true;
      this.progress = null;
    } else if (s.phase === 'progress') {
      st.syncing = true;
      this.progress = typeof s.done === 'number' && typeof s.total === 'number' ? { done: s.done, total: s.total } : null;
    } else if (s.phase === 'done') {
      st.syncing = false;
      this.progress = null;
      st.lastSync = { at: Date.now(), total: s.total ?? 0, added: s.added ?? 0, changed: s.changed ?? 0, noAi: s.noAi ?? 0, failed: false };
    } else if (s.phase === 'failed') {
      st.syncing = false;
      this.progress = null;
      st.lastSync = { ...(st.lastSync ?? { total: 0, added: 0, changed: 0, noAi: 0 }), at: Date.now(), failed: true, reason: s.reason ?? null };
    }
    this.render();
  }

  /** One read of the connection; a call while one runs shares it. */
  private load(): Promise<void> {
    this.loading ??= (async () => {
      try {
        this.state = await getN8n();
        this.loaded = 'ready';
        if (!this.state.syncing) this.progress = null;
      } catch {
        this.loaded = this.state ? 'ready' : 'error';
        if (!this.state) this.status(N8N_COPY.loadFailed, true);
      }
      this.render();
    })().finally(() => (this.loading = null));
    return this.loading;
  }

  private status(text: string, error = false): void {
    const el = this.$('[data-status]');
    if (!el) return;
    el.hidden = !text;
    el.classList.toggle('err', error);
    el.textContent = text;
  }

  /* ---------- rendering ---------- */

  private render(): void {
    const host = this.$<HTMLElement>('[data-n8n]');
    if (!host) return;
    const key = (host.querySelector<HTMLElement>(':focus') ?? null)?.getAttribute('data-focus-key') ?? null;
    host.innerHTML = this.html();
    if (key) host.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]:not([disabled])`)?.focus();
  }

  private advice(): string {
    return `<div class="advice" data-testid="n8n-advice">${iconSvg('alert', 20, 1.5)}<p>${esc(N8N_COPY.advice)}</p></div>`;
  }

  private html(): string {
    if (this.loaded === 'loading') return `<p class="loading">Loading your n8n connection.</p>`;
    if (this.loaded === 'error' || !this.state) return '';
    const st = this.state;
    if (!st.connected) {
      const bad = (f: 'url' | 'key') => (this.invalid === f ? ' aria-invalid="true" aria-describedby="n8n-status"' : '');
      return `<form class="card conn" novalidate data-testid="n8n-form">
        <label class="field">${esc(N8N_COPY.url)}<input class="inp" name="url" type="url" inputmode="url" autocomplete="off" spellcheck="false" placeholder="${esc(N8N_COPY.urlPlaceholder)}" value="${esc(this.draft.url)}" data-n-field="url" data-focus-key="url"${bad('url')}${this.busy ? ' disabled' : ''}></label>
        <label class="field">${esc(N8N_COPY.apiKey)}<input class="inp" name="apiKey" type="password" autocomplete="off" spellcheck="false" value="${esc(this.draft.key)}" data-n-field="key" data-focus-key="key"${bad('key')}${this.busy ? ' disabled' : ''}></label>
        ${this.advice()}
        <div class="foot"><button type="submit" class="btn bp" data-focus-key="connect"${this.busy ? ' disabled' : ''}>${esc(N8N_COPY.connect)}</button></div>
      </form>`;
    }
    const last = st.lastSync;
    const sub = st.syncing
      ? `<span class="state-sub" data-testid="n8n-progress">${esc(progressLine(this.progress?.done ?? null, this.progress?.total ?? null))}</span>`
      : `<span class="state-sub" data-testid="n8n-last-sync">${esc(lastSyncLine(last))}</span>${
        last?.failed ? `<span class="state-sub err" data-testid="n8n-sync-failed">${esc(syncFailedText(last.reason))}</span>` : ''}`;
    return `<div class="card conn">
      <div class="state">
        <div class="state-text"><span class="state-h"><span class="dot" aria-hidden="true"></span>${esc(N8N_COPY.connected)}</span>${sub}</div>
        <div class="state-acts">
          <button type="button" class="btn btnq" data-n-sync data-focus-key="sync"${this.busy || st.syncing ? ' disabled' : ''}>${iconSvg('sync', 16, 1.5)}${esc(N8N_COPY.syncNow)}</button>
          <a href="/account" class="btn bp">${esc(N8N_COPY.openWorkflows)}</a>
        </div>
      </div>
      <label class="field">${esc(N8N_COPY.url)}<input class="inp" value="${esc(st.url ?? '')}" readonly></label>
      <label class="field">${esc(N8N_COPY.apiKey)}<input class="inp" type="password" value="${esc(N8N_COPY.keyMask)}" readonly aria-describedby="n8n-key-note"><span class="sr" id="n8n-key-note">${esc(N8N_COPY.keySaved)}</span></label>
      ${this.advice()}
      <div class="foot"><button type="button" class="btn danger" data-n-disconnect data-focus-key="disconnect"${this.busy ? ' disabled' : ''}>${esc(N8N_COPY.disconnect)}</button></div>
    </div>`;
  }

  /* ---------- actions ---------- */

  private onClick(e: Event): void {
    const t = (e.target as HTMLElement).closest<HTMLElement>('[data-n-sync],[data-n-disconnect]');
    if (!t || this.busy) return;
    if (t.hasAttribute('data-n-sync')) void this.sync();
    else void this.disconnect();
  }

  private errorText(err: unknown): string {
    return err instanceof ApiError ? n8nErrorText(err.code, err.reason) : N8N_COPY.failed;
  }

  private async connect(): Promise<void> {
    if (this.busy || !this.state) return;
    const url = this.draft.url.trim();
    const key = this.draft.key.trim();
    if (!url || !key) {
      this.invalid = url ? 'key' : 'url';
      this.status(N8N_COPY.required, true);
      this.render();
      this.$<HTMLElement>(`[data-n-field="${this.invalid}"]`)?.focus();
      return;
    }
    this.busy = true;
    this.invalid = null;
    this.status(N8N_COPY.connecting);
    this.render();
    try {
      const r = await connectN8n(url, key);
      this.draft = { url: '', key: '' };
      Object.assign(this.state, { connected: true, url: r.url, connectedAt: Date.now(), syncing: true, pendingDisconnect: false });
      this.progress = null;
      this.status(N8N_COPY.syncStarted);
    } catch (err) {
      const code = err instanceof ApiError ? err.code : '';
      this.invalid = code === 'n8n_key' ? 'key' : code === 'bad_n8n_url' || code === 'n8n_unreachable' ? 'url' : null;
      this.status(this.errorText(err), true);
    } finally {
      this.busy = false;
    }
    this.render();
    if (this.invalid) this.$<HTMLElement>(`[data-n-field="${this.invalid}"]`)?.focus();
    else if (this.state.connected) this.$<HTMLElement>('[data-n-sync]')?.focus();
  }

  private async sync(): Promise<void> {
    if (!this.state?.connected) return;
    this.busy = true;
    this.render();
    try {
      await syncN8n();
      this.state.syncing = true;
      this.progress = null;
      this.status('');
    } catch (err) {
      this.status(this.errorText(err), true);
    } finally {
      this.busy = false;
    }
    this.render();
    // The sync button is disabled while the sync runs: focus moves to the next control.
    (this.$<HTMLElement>('[data-n-sync]:not([disabled])') ?? this.$<HTMLElement>('.state-acts a'))?.focus();
  }

  private async disconnect(): Promise<void> {
    if (!this.state?.connected) return;
    this.busy = true;
    this.render();
    try {
      const r = await disconnectN8n();
      Object.assign(this.state, { connected: false, url: null, lastSync: null, syncing: false, pendingDisconnect: !r.deleted });
      this.progress = null;
      this.status(r.deleted ? N8N_COPY.disconnected : N8N_COPY.disconnectPending);
    } catch (err) {
      this.status(this.errorText(err), true);
    } finally {
      this.busy = false;
    }
    this.render();
    this.$<HTMLElement>('[data-n-field="url"]')?.focus();
  }
}

if (!customElements.get('n8n-connection')) customElements.define('n8n-connection', N8nConnection);
