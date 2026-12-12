// <portal-app>: the portal shell and the Workflows page (boards Portal and Portal-Empty).
// Checks the session (signed-out visitors go to /sign-in), fills the user chip and the Workflows count, and on the Workflows page
// lists the account's workflows, takes uploads and saves them through POST /api/workflows (sanitized here, sanitized and scanned
// again by the API). Pure view logic lives in src/lib/portalView.ts.
// It opens the page's one live stream (src/lib/live.ts) once the session is known and re-dispatches every event on `window`
// (`datonum:live`) for the page's own island. The workflow list loads on the first `hello`, then again on a `workflows` event
// and once per reconnect. The selection bar's order button opens the order dialog (src/islands/OrderDialog.ts). A workflow
// synced from n8n and changed there after its scan carries "Changed in n8n after the scan. Scan again" (Task 15).
import { ApiError, deleteWorkflow, listWorkflows, requireSession, rescanWorkflow, saveWorkflows, signOut, type SessionUser, type WorkflowRow } from '../lib/api';
import { CHANGED_COPY, n8nErrorText } from '../lib/n8nView';
import { MAX_FILE_BYTES, parseWorkflowFiles, type ParsedFile } from '../lib/scanner/parse';
import { attachFacts } from '../lib/factsClient';
import { collect, saveItems, skippedLine } from '../lib/scanView';
import { currentCurrency, initCurrency, onCurrencyChange } from '../lib/currencyChoice';
import { iconSvg } from '../lib/icons';
import { connectLive, dispatchLive, expectSignOut } from '../lib/live';
import { openOrderDialog } from './OrderDialog';
import { EMPTY, canSelect, emptyText, n8nEmptyLink, orderBarLink, quoteFor, rowsFor, selectionLine, toggleLabel, type RowView } from '../lib/portalView';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const LOAD_FAILED = 'We couldn’t load your workflows. Try again in a minute.';
const SAVE_FAILED = 'We couldn’t save your files just now. Try again in a minute.';
const TOO_MANY = 'You can keep 200 workflows. Remove some, then upload again.';
const REMOVE_FAILED = 'We couldn’t remove that upload just now. Try again in a minute.';
const RESCAN_FAILED = 'We couldn’t scan this workflow again just now. Try again in a minute.';

class PortalApp extends HTMLElement {
  private rows: WorkflowRow[] = [];
  private selected = new Set<string>();
  private noAiOpen = false;
  private loaded: 'loading' | 'ready' | 'error' = 'loading';
  private busy = false;
  private user: SessionUser | null = null;
  private stopLive: (() => void) | null = null;
  /** Uploads and removals in flight: they reload the list themselves, so their own `workflows` events are skipped. */
  private mutating = 0;

  private get page(): string {
    return this.dataset.page ?? '';
  }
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
    this.addEventListener('click', (e) => this.onClick(e));
    this.addEventListener('change', (e) => this.onChange(e));
    this.$<HTMLInputElement>('[data-file]')?.addEventListener('change', (e) => {
      const input = e.target as HTMLInputElement;
      const files = [...(input.files ?? [])];
      input.value = '';
      void this.upload(files);
    });
    void initCurrency();
    onCurrencyChange(() => this.renderList());
    void requireSession().then((user) => {
      this.user = user;
      this.renderChip();
      // The list loads on the stream's first hello (or its first failure), so a change between this load and the
      // subscription cannot be missed.
      this.stopLive ??= connectLive({
        onReady: () => {
          // The page's own island (report, later orders) loads on this first signal too.
          dispatchLive({ type: 'reconnect' });
          void this.load();
        },
        onEvent: (e) => {
          dispatchLive(e);
          if (e.type === 'workflows' && !this.mutating) void this.load();
        },
        onReconnect: () => {
          dispatchLive({ type: 'reconnect' });
          void this.load();
        },
      });
    });
  }

  disconnectedCallback(): void {
    this.stopLive?.();
    this.stopLive = null;
  }

  private renderChip(): void {
    const u = this.user;
    if (!u) return;
    const label = u.name?.trim() || u.email;
    this.$('[data-avatar]')!.textContent = (label[0] ?? '?').toUpperCase();
    this.$('[data-who]')!.textContent = u.email;
    this.$('[data-company]')!.textContent = u.company ?? '';
    this.$('[data-chip]')!.hidden = false;
  }

  private async load(): Promise<void> {
    try {
      this.rows = await listWorkflows();
      this.loaded = 'ready';
    } catch {
      this.loaded = 'error';
    }
    const ids = new Set(this.rows.map((r) => r.id));
    for (const id of this.selected) if (!ids.has(id)) this.selected.delete(id);
    this.renderCount();
    this.renderList();
  }

  private renderCount(): void {
    const el = this.$('[data-count]');
    if (!el) return;
    const n = rowsFor(this.rows, currentCurrency()).shown.length;
    el.textContent = String(n);
    el.hidden = this.loaded !== 'ready' || n === 0;
  }

  private status(lines: { text: string; error?: boolean }[]): void {
    const el = this.$('[data-status]');
    if (!el) return;
    el.hidden = lines.length === 0;
    el.classList.toggle('err', lines.some((l) => l.error));
    el.innerHTML = lines.length === 1 ? esc(lines[0]!.text) : `<ul>${lines.map((l) => `<li>${esc(l.text)}</li>`).join('')}</ul>`;
  }

  /* ---------- rendering ---------- */

  /** Redraws the list and keeps keyboard focus: on the same control (by data-focus-key), else on the list itself. */
  private renderList(): void {
    const host = this.$<HTMLElement>('[data-list]');
    const key = (host?.querySelector<HTMLElement>(':focus') ?? null)?.getAttribute('data-focus-key') ?? null;
    this.draw();
    if (!host || !key) return;
    const again = host.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]`);
    (again ?? host).focus();
  }

  private draw(): void {
    const host = this.$('[data-list]');
    if (!host || this.page !== 'workflows') return;
    const acts = this.$('[data-head-acts]');
    const currency = currentCurrency();
    if (this.loaded === 'loading') return;
    if (this.loaded === 'error') {
      if (acts) acts.hidden = true;
      host.innerHTML = `<p class="note err" role="alert">${esc(LOAD_FAILED)} <button type="button" class="linkbtn" data-retry data-focus-key="retry">Try again</button></p>`;
      return;
    }
    if (!this.rows.length) {
      if (acts) acts.hidden = true;
      const second = n8nEmptyLink();
      host.innerHTML = `<section class="card empty">
        <span class="tile">${iconSvg('grid', 24, 1.5)}</span>
        <h2>${esc(EMPTY.workflows.title)}</h2>
        <p>${esc(emptyText('workflows'))}</p>
        <div class="acts">
          <button type="button" class="btn bp" data-upload${this.busy ? ' disabled' : ''}>${iconSvg('upload', 18, 1.5)}${esc(EMPTY.workflows.action)}</button>
          ${second ? `<a href="${esc(second.href)}" class="btn btnq">${iconSvg('plug', 18, 1.5)}${esc(second.label)}</a>` : ''}
        </div></section>`;
      return;
    }
    if (acts) {
      acts.hidden = false;
      for (const b of acts.querySelectorAll<HTMLButtonElement>('[data-upload]')) b.disabled = this.busy;
    }
    const { shown, noAi } = rowsFor(this.rows, currency);
    const select = canSelect();
    const picked = select ? this.rows.filter((r) => this.selected.has(r.id)) : [];
    let html = `<div class="card table"><table class="wf${select ? '' : ' no-select'}"><thead><tr>${select ? '<th scope="col"><span class="sr">Select</span></th>' : ''}<th scope="col">Workflow</th><th scope="col">Source</th><th scope="col">Found</th><th scope="col">Size</th><th scope="col" class="r nw">Fix price</th><th scope="col"><span class="sr">Report</span></th></tr></thead><tbody>`;
    html += shown.map((r) => this.rowHtml(r, select)).join('');
    if (this.noAiOpen) html += noAi.map((r) => this.rowHtml(r, select)).join('');
    html += '</tbody></table>';
    if (noAi.length) html += `<div class="more"><button type="button" class="linkbtn" data-toggle-noai data-focus-key="toggle-noai" aria-expanded="${this.noAiOpen}">${esc(toggleLabel(noAi.length, this.noAiOpen))}</button></div>`;
    if (picked.length) {
      const q = quoteFor(picked, currency);
      const order = orderBarLink(picked.length, q, currency);
      html += `<div class="bar"><span data-selection>${selectionLineHtml(selectionLine(picked.length, q, currency))}</span>${
        order ? `<button type="button" class="btn bp" data-order data-focus-key="order">${esc(order.label)}</button>` : ''
      }</div>`;
    }
    html += '</div>';
    host.innerHTML = html;
  }

  private rowHtml(r: RowView, select: boolean): string {
    const dup = r.duplicate;
    const icon = r.source.startsWith('n8n') ? 'plug' : 'upload';
    return `<tr class="${dup ? 'is-dup' : ''}" data-row="${esc(r.id)}">
      ${select ? `<td class="chk"><input type="checkbox" data-pick="${esc(r.id)}" data-focus-key="pick-${esc(r.id)}" aria-label="Select ${esc(r.name)}"${this.selected.has(r.id) ? ' checked' : ''}${r.selectable ? '' : ' disabled'}></td>` : ''}
      <td class="c-wf"><div class="name"><b>${esc(r.name)}</b><small>${esc(r.nodes)}</small></div>${
        dup
          ? `<p class="dup">${iconSvg('alert', 15, 1.5)}Same workflow as <span class="mono">${esc(dup.of)}</span>. <button type="button" class="linkbtn" data-remove="${esc(r.id)}">Remove this upload</button></p>`
          : ''
      }${
        r.n8nChanged
          ? `<p class="dup changed" data-testid="n8n-changed">${iconSvg('sync', 15, 1.5)}${esc(CHANGED_COPY.text)} <button type="button" class="linkbtn" data-rescan="${esc(r.id)}" data-focus-key="rescan-${esc(r.id)}">${esc(CHANGED_COPY.action)}<span class="sr"> ${esc(r.name)}</span></button></p>`
          : ''
      }</td>
      <td class="c-src nw"><span class="src">${iconSvg(icon, 16, 1.5)}${esc(r.source)}</span></td>
      <td class="c-found nw"><span class="found${r.hasHotspots ? '' : ' none'}">${esc(r.found)}</span></td>
      <td class="c-size nw">${r.size ? `Size <b>${esc(r.size)}</b>` : '—'}</td>
      <td class="c-price r mono nw">${esc(r.price)}</td>
      <td class="c-act r nw"><a href="${esc(r.reportHref)}" class="btn btnq sm">Open report</a></td></tr>`;
  }

  /* ---------- events ---------- */

  private onClick(e: Event): void {
    const t = (e.target as HTMLElement).closest<HTMLElement>('[data-upload],[data-toggle-noai],[data-remove],[data-retry],[data-order],[data-rescan]');
    if (!t) return;
    if (t.hasAttribute('data-order')) {
      // The order dialog prices the selection on the server (src/islands/OrderDialog.ts).
      const picked = this.rows.filter((r) => this.selected.has(r.id));
      openOrderDialog(picked.map((r) => ({ id: r.id, name: r.fileName || r.name, nodes: r.nodes, hotspots: r.hotspots })), t);
    } else if (t.hasAttribute('data-upload')) this.$<HTMLInputElement>('[data-file]')?.click();
    else if (t.hasAttribute('data-toggle-noai')) {
      this.noAiOpen = !this.noAiOpen;
      this.renderList();
    } else if (t.hasAttribute('data-retry')) {
      this.loaded = 'loading';
      void this.load();
    } else if (t.dataset.remove) void this.removeWorkflow(t.dataset.remove);
    else if (t.dataset.rescan) void this.rescan(t.dataset.rescan);
  }

  /** "Scan again" on a workflow n8n changed after its scan (Task 15, QA40): the API fetches it from n8n, stores and scans it, the mark goes. */
  private async rescan(id: string): Promise<void> {
    this.mutating += 1;
    try {
      await rescanWorkflow(id);
      this.status([{ text: 'Scanned again with the current rules.' }]);
    } catch (err) {
      // A workflow changed in n8n is fetched from n8n (QA40): say why when the connection or n8n is the reason.
      const n8n = err instanceof ApiError && ['not_connected', 'n8n_key', 'bad_n8n_url', 'n8n_unreachable', 'unavailable'].includes(err.code);
      this.status([{ text: n8n ? n8nErrorText((err as ApiError).code, (err as ApiError).reason) : RESCAN_FAILED, error: true }]);
    } finally {
      this.mutating -= 1;
    }
    await this.load();
    this.$<HTMLElement>('[data-list]')?.focus();
  }

  private onChange(e: Event): void {
    const t = e.target as HTMLInputElement;
    if (!t.dataset.pick) return;
    if (t.checked) this.selected.add(t.dataset.pick);
    else this.selected.delete(t.dataset.pick);
    this.renderList();
  }

  private async removeWorkflow(id: string): Promise<void> {
    this.mutating += 1;
    try {
      await deleteWorkflow(id);
    } catch (err) {
      if (!(err instanceof ApiError && err.code === 'not_found')) {
        this.status([{ text: REMOVE_FAILED, error: true }]);
        return;
      }
    } finally {
      this.mutating -= 1;
    }
    this.selected.delete(id);
    this.status([{ text: 'Upload removed.' }]);
    await this.load();
    // The removed button is gone and has no focus key: focus goes to the list region, whatever renderList did.
    this.$<HTMLElement>('[data-list]')?.focus();
  }

  /** Reads the chosen files here, then saves their sanitized workflows. Nothing else is sent. */
  private async upload(files: File[]): Promise<void> {
    if (!files.length || this.busy) return;
    this.busy = true;
    this.mutating += 1;
    this.renderList();
    const lines: { text: string; error?: boolean }[] = [];
    try {
      const parsed: ParsedFile[] = [];
      for (const f of files) {
        const text = f.size > MAX_FILE_BYTES ? '' : await f.text().catch(() => '');
        parsed.push(parseWorkflowFiles([{ name: f.name, text, bytes: f.size }])[0]!);
      }
      const { entries, files: statuses } = collect(parsed, new Set(), []);
      for (const s of statuses) if (s.error) lines.push({ text: `${s.name}: ${skippedLine(s.error)}`, error: true });
      await attachFacts(entries, { source: 'upload', page: 'portal', currency: currentCurrency() });
      const items = saveItems(entries);
      let saved = 0;
      try {
        saved = items.length ? (await saveWorkflows(items, currentCurrency(), 'portal')).saved.length : 0;
      } catch (err) {
        lines.push({ text: err instanceof ApiError && err.code === 'too_many_workflows' ? TOO_MANY : SAVE_FAILED, error: true });
      }
      if (saved) lines.unshift({ text: `Saved ${saved} ${saved === 1 ? 'workflow' : 'workflows'}.` });
    } catch {
      lines.push({ text: SAVE_FAILED, error: true });
    } finally {
      this.busy = false;
      this.mutating -= 1;
    }
    this.status(lines);
    await this.load();
  }
}

/** "2 selected · $1,380 · volume discount…": the first two parts in the text colour, the rest muted. */
function selectionLineHtml(line: string): string {
  const parts = line.split(' · ');
  const head = parts.shift()!;
  const [count, ...word] = head.split(' ');
  return `<b>${esc(count!)} ${esc(word.join(' '))}</b>${parts.map((p, i) => ` · ${i === parts.length - 1 && parts.length > 1 ? `<span class="rest">${esc(p)}</span>` : esc(p)}`).join('')}`;
}

if (!customElements.get('portal-app')) customElements.define('portal-app', PortalApp);
