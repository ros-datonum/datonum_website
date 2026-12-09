// <scan-block>: the in-browser n8n cost scan on the homepage.
// Files are read and scanned here; only sanitized workflows and scan results stay in memory,
// and nothing is written to storage. The only data that leaves the page is the email plus
// leadSummary() (counts, sizes, rule ids), sent by submitScanLead().
// States (data-state): idle | dragging | scanning | result | error. Copy: boards Scan-States,
// Concept-6-Combined and Concept-6-Mobile; pure logic lives in src/lib/scanView.ts.
import { MAX_FILE_BYTES, parseWorkflowFiles, type ParsedFile } from '../lib/scanner/parse';
import { leadSummary, quote, type Currency } from '../lib/scanner/summary';
import { submitScanLead } from '../lib/hubspot';
import { formatPrice } from '../lib/quoteView';
import { currentCurrency, initCurrency, onCurrencyChange } from '../lib/currencyChoice';
import { iconSvg } from '../lib/icons';
import {
  ACCURACY_NOTE, CALM_CHECK, ROW_GUARANTEE, checkLine, checkNotes, collect, countLine, coverLine, discountNote, errorCopy, fileLine, guaranteeNote, hotspotCards,
  hotspotLabel, initialState, kindOf, layoutMap, nextState, nodeList, reportNote, rowViews, showsCustom, totalLabel, workflowsScanned,
  applyCollected, type BlockEvent, type BlockState, type Entry, type FileStatus, type Replacement,
} from '../lib/scanView';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const PAGE = () => ({ uri: location.origin + location.pathname, name: 'Home' });
const EMAIL_INVALID = 'Enter your work email, for example you@company.com.';
// HubSpot refused the address: the visitor can fix it. Anything else (no config, network,
// HubSpot down) is not their fault.
const SEND_INVALID = 'We couldn’t send that. Check the address and try again.';
const SEND_FAILED = 'We couldn’t send it just now. Try again in a minute.';
const looksLikeEmail = (e: string) => /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(e);
const ZOOM_MIN = 0.7, ZOOM_MAX = 1.5, ZOOM_STEP = 0.1;

class ScanBlock extends HTMLElement {
  private state: BlockState = initialState;
  private seen = new Set<string>();
  private entries: Entry[] = [];
  private lastFiles: FileStatus[] = [];
  private sel = 0;
  /** Rows 0 .. unlockedUpTo-1 were covered by a sent email; rows added later are locked again. */
  private unlockedUpTo = 0;
  private lastEmail = '';
  private sending = false;
  private zoom = 1;
  private dragDepth = 0;
  private input!: HTMLInputElement;
  private resizeTimer = 0;

  connectedCallback(): void {
    this.input = this.querySelector<HTMLInputElement>('input[type=file]')!;
    const zone = this.querySelector<HTMLElement>('[data-drop]')!;

    zone.addEventListener('click', (e) => {
      if (e.target !== this.input) this.openPicker();
    });
    zone.addEventListener('keydown', (e) => {
      if (e.target !== zone) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        this.openPicker();
      }
    });
    this.input.addEventListener('change', () => {
      const files = [...(this.input.files ?? [])];
      this.input.value = '';
      void this.scanFiles(files);
    });

    // Files dragged anywhere over the page.
    document.addEventListener('dragenter', (e) => {
      if (!this.hasFiles(e)) return;
      e.preventDefault();
      if (++this.dragDepth === 1) {
        const n = [...(e.dataTransfer?.items ?? [])].filter((i) => i.kind === 'file').length;
        this.setText('[data-drag-count]', n > 0 ? `${n} ${n === 1 ? 'file' : 'files'}` : '');
        this.dispatch({ type: 'drag-enter' });
      }
    });
    document.addEventListener('dragover', (e) => {
      if (!this.hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = this.state.phase === 'scanning' ? 'none' : 'copy';
    });
    document.addEventListener('dragleave', (e) => {
      if (!this.hasFiles(e)) return;
      this.dragDepth = Math.max(0, this.dragDepth - 1);
      if (this.dragDepth === 0) this.dispatch({ type: 'drag-leave' });
    });
    document.addEventListener('drop', (e) => {
      if (!this.hasFiles(e)) return;
      e.preventDefault();
      this.dragDepth = 0;
      const files = [...(e.dataTransfer?.files ?? [])];
      this.dispatch({ type: 'drag-leave' });
      if (files.length) {
        if (this.getBoundingClientRect().bottom < 0) this.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth' });
        void this.scanFiles(files);
      }
    });

    this.addEventListener('click', (e) => this.onClick(e));
    this.addEventListener('submit', (e) => this.onSubmit(e));
    window.addEventListener('resize', () => {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = window.setTimeout(() => this.renderMap(), 150);
    });

    if (window.matchMedia('(pointer: coarse)').matches) this.querySelector<HTMLElement>('[data-touch]')!.hidden = false;
    // Prices follow the currency picked on the price card, also on a result already shown.
    void initCurrency();
    onCurrencyChange(() => this.refreshPrices());
    this.show();
  }

  /* ---------- state ---------- */

  private dispatch(e: BlockEvent): void {
    const next = nextState(this.state, e);
    if (next === this.state) return;
    this.state = next;
    this.show();
  }

  /** Which parts are visible for the current state. */
  private show(): void {
    const { phase, base } = this.state;
    this.dataset.state = phase;
    const under = base === 'result' ? 'result' : 'example';
    const visible = new Set<string>(
      phase === 'idle' ? ['idle', 'example'] :
      phase === 'dragging' ? ['dragging', under] :
      phase === 'scanning' ? ['scanning', under] :
      phase === 'error' ? ['error', 'example'] : ['result'],
    );
    this.querySelectorAll<HTMLElement>(':scope > [data-view]').forEach((el) => {
      el.hidden = !visible.has(el.dataset.view!);
    });
  }

  private hasFiles(e: DragEvent): boolean {
    return !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  }

  private openPicker(): void {
    if (this.state.phase !== 'scanning') this.input.click();
  }

  /* ---------- scanning ---------- */

  private async scanFiles(files: File[]): Promise<void> {
    if (!files.length || this.state.phase === 'scanning') return;
    this.dispatch({ type: 'start' });
    let entries: Entry[] = [];
    let replaced: Replacement[] = [];
    let statuses: FileStatus[] = [];
    try {
      const parsed: ParsedFile[] = [];
      const pause = reducedMotion() ? 60 : 160;
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        this.setText('[data-scan-file]', f.name);
        this.setText('[data-scan-of]', `file ${i + 1} of ${files.length}`);
        this.setBar(i / files.length);
        // A file over the limit is not read at all.
        const text = f.size > MAX_FILE_BYTES ? '' : await f.text().catch(() => '');
        const [p] = parseWorkflowFiles([{ name: f.name, text, bytes: f.size }]);
        parsed.push(p);
        const nodes = p.ok ? p.workflows.reduce((s, w) => s + w.nodes.length, 0) : 0;
        this.setText('[data-scan-note]', nodes
          ? `Checking ${nodes} ${nodes === 1 ? 'node' : 'nodes'} for the six cost patterns. Nothing leaves your browser.`
          : 'Nothing leaves your browser.');
        this.setBar((i + 1) / files.length);
        await wait(pause);
      }
      ({ entries, replaced, files: statuses } = collect(parsed, this.seen, this.entries));
    } catch {
      // Anything unexpected: report every file of this batch as unreadable instead of hanging in "scanning".
      entries = [];
      replaced = [];
      statuses = files.map((f) => ({ name: f.name, error: 'not-workflow' as const, workflows: 0, hotspots: 0, size: null, kind: null }));
    } finally {
      const failed = statuses.filter((s) => s.error).length;
      // A new export of a workflow already shown updates its row in place; new workflows are appended.
      if (entries.length) this.sel = this.entries.length;
      else if (replaced.length) this.sel = replaced[replaced.length - 1].index;
      this.entries = applyCollected(this.entries, { entries, replaced });
      this.lastFiles = statuses;
      this.dispatch({ type: 'done', rows: this.entries.length, failed });
      try {
        if (this.state.phase === 'error') this.renderError();
        if (this.state.phase === 'result') {
          this.renderResult();
          this.querySelector<HTMLElement>('[data-focus]')?.focus({ preventScroll: true });
        }
      } catch {
        /* a render failure must not leave the block stuck; the state is already set */
      }
    }
  }

  private setBar(f: number): void {
    const bar = this.querySelector<HTMLElement>('[data-scan-bar]');
    if (bar) bar.style.width = `${Math.round(f * 100)}%`;
  }

  /* ---------- error ---------- */

  private renderError(): void {
    const first = this.lastFiles.find((f) => f.error)!;
    const copy = errorCopy(first.error!);
    const list = this.lastFiles.length > 1 ? this.fileList(this.lastFiles) : '';
    const box = this.querySelector<HTMLElement>('[data-view=error]')!;
    box.innerHTML = `
      <div class="st-row">
        <span class="st-ico">${iconSvg('alert', 22, 1.5)}</span>
        <div class="st-main"><p class="st-h2">${esc(copy.title)}</p><p class="st-p">${esc(copy.text)}</p></div>
        <button type="button" class="btn btnq" data-act="pick">Choose another file</button>
      </div>${list}`;
  }

  private fileList(files: FileStatus[]): string {
    return `<div class="files">${files.map((f) => `
      <div class="file-row">
        <span class="${f.error ? 'f-bad' : 'f-ok'}">${iconSvg(f.error ? 'alert' : 'check', 18, 1.5)}</span>
        <span class="mono f-name">${esc(f.name)}</span><span class="f-note">${esc(fileLine(f))}</span>
      </div>`).join('')}</div>`;
  }

  /* ---------- result ---------- */

  private currency(): Currency {
    return currentCurrency();
  }

  private quoteNow(cur: Currency): ReturnType<typeof quote> {
    return quote(this.entries.map((e) => ({ name: e.name, result: e.result })), cur);
  }

  /** New currency: rewrite the row prices and the totals in place (a typed email stays). */
  private refreshPrices(): void {
    if (this.state.base !== 'result' || !this.querySelector('[data-totals]')) return;
    const cur = this.currency();
    const q = this.quoteNow(cur);
    rowViews(this.entries, q, cur).forEach((r, i) => {
      const el = this.querySelector<HTMLElement>(`[data-row="${i}"] [data-row-price]`);
      if (el) el.textContent = r.price;
    });
    this.querySelector<HTMLElement>('[data-totals]')!.innerHTML = this.totalsHtml(q, cur);
  }

  private renderResult(): void {
    const box = this.querySelector<HTMLElement>('[data-view=result]')!;
    const cur = this.currency();
    const q = this.quoteNow(cur);
    const failedNow = this.lastFiles.some((f) => f.error);
    const partial = failedNow ? `
      <div class="partial">
        <p class="partial-h">${esc(countLine(this.lastFiles))}</p>
        ${this.fileList(this.lastFiles)}
        <p class="partial-s">${esc(coverLine(this.entries.length))}</p>
      </div>` : '';
    const single = this.entries.length === 1 && kindOf(this.entries[0].result) !== 'hotspots';
    box.innerHTML = partial + (single ? this.calmHtml(this.entries[0]) : this.listHtml(q, cur));
    if (!single) this.renderSelection();
  }

  /** The email step for rows with hotspots: a form while any of them is locked, else a thank-you line. */
  private mailHtml(): string {
    const withHotspots = this.entries.filter((e) => e.result.hotspots.length > 0).length;
    if (withHotspots === 0) return '';
    const locked = this.entries.some((e, i) => i >= this.unlockedUpTo && e.result.hotspots.length > 0);
    if (!locked) return `<p class="mail-ok" role="status">Thanks. The full report is open below.</p>`;
    return `
      <form class="mail" data-form="report" novalidate>
        <div class="mail-row">
          <label class="mail-l"><span class="sr">Work email</span><input class="inp" type="email" name="email" autocomplete="email" placeholder="you@company.com" value="${esc(this.lastEmail)}" /></label>
          <button type="submit" class="btn bp">Send me the full report</button>
        </div>
        <p class="mail-note">${esc(reportNote(withHotspots))}</p>
        <p class="msg err" role="alert" data-mail-err hidden></p>
      </form>`;
  }

  private calmHtml(e: Entry): string {
    const kind = kindOf(e.result);
    let title: string, body: string, buttons: string;
    const again = '<button type="button" class="btn bp" data-act="again">Scan another workflow</button>';
    if (kind === 'no-ai') {
      title = `No AI nodes in ${e.name}`;
      body = '<p class="calm-p">This workflow doesn’t call a model, so it doesn’t add to your AI bill. If the bill went up, the cause is in another workflow. Scan the ones that use an AI Agent, a Chat Model or an LLM chain.</p>';
      buttons = again;
    } else if (kind === 'sub-workflow') {
      const nodes = e.result.notes.filter((n) => n.rule === 'sub-workflow');
      title = nodes[0].found;
      body = `<p class="calm-p">${nodes.map((n) => `<span class="mono">${esc(e.name)} · ${esc(n.node)}</span>`).join('<br>')}</p><p class="calm-p">${esc(nodes[0].fix)}</p>`;
      buttons = again;
    } else {
      const n = e.result.sizePoints;
      const checks = checkNotes(e.result);
      title = `No cost hotspots in ${e.name}`;
      body = `<p class="calm-p">It has ${n} AI ${n === 1 ? 'node' : 'nodes'}, and none of the six patterns showed up. If the bill still grew, check whether this workflow now runs more often or gets more items per run.${checks.length ? ' ' + esc(CALM_CHECK) : ''}</p>` +
        checks.map((c) => `<p class="calm-check" data-testid="scan-check"><span class="ck-k">Check:</span> <span class="mono">${esc(c.node)}</span> · ${esc(checkLine(c))}</p>`).join('');
      buttons = again + '<a href="/custom" class="btn btnq">Ask us to take a look</a>';
    }
    return `
      <div class="calm" data-testid="scan-summary">
        <div class="calm-main">
          <span class="calm-ico">${iconSvg('check', 24, 1.5)}</span>
          <div class="calm-text">
            <p class="calm-h" tabindex="-1" data-focus>${esc(title)}</p>
            ${body}
            <div class="calm-btns">${buttons}</div>
          </div>
        </div>
        <p class="acc">${esc(ACCURACY_NOTE)}</p>
      </div>`;
  }

  /** The total (or the custom-size path) under the rows, with the guarantee footnote. */
  private totalsHtml(q: ReturnType<typeof quote>, cur: Currency): string {
    const priced = q.lines.filter((l) => l.price !== null).length;
    if (showsCustom(q)) {
      return `
        <div class="custom">
          <p class="custom-h">Need a custom size?</p>
          <p class="custom-p">16+ AI nodes in one workflow, or more than 10 workflows at once. We price it from your scan.</p>
          <a href="/custom" class="btn btnq">Send request ${iconSvg('arrow', 18)}</a>
        </div>`;
    }
    if (priced === 0) return '';
    const disc = q.discountPct > 0 ? `
        <div class="sub-line"><span>Subtotal <b class="mono">${esc(formatPrice(q.subtotal, cur))}</b></span><span>${priced} workflows <b class="mono acx">−${esc(formatPrice(q.subtotal - q.total, cur))}</b> <span class="dim">${esc(discountNote(q.discountPct))}</span></span></div>` : '';
    const note = guaranteeNote(q);
    return `
        <div class="totals">${disc}
          <div class="total-line"><span class="total-l">${esc(totalLabel(priced))}</span><span class="mono total-v" data-testid="scan-total">${esc(formatPrice(q.total, cur))}</span><span class="dim small">one-time · ex. VAT</span></div>${note ? `
          <p class="g-note" data-testid="scan-guarantee">${esc(note)}</p>` : ''}
        </div>`;
  }

  private listHtml(q: ReturnType<typeof quote>, cur: Currency): string {
    const rows = rowViews(this.entries, q, cur);
    return `
      <div class="res-card" data-testid="scan-summary">
        <div class="res-head">
          <span class="res-count" tabindex="-1" data-focus><b>${esc(workflowsScanned(this.entries.length))}</b> · read in your browser</span>
          <button type="button" class="lnk" data-act="reset">Scan other files</button>
        </div>
        <div class="rows" role="group" aria-label="Scanned workflows">${rows.map((r, i) => `
          <button type="button" class="row" data-testid="workflow-row" data-row="${i}" aria-pressed="${i === this.sel}">
            <span class="r-name">${iconSvg('file', 18)}<span class="mono r-file">${esc(r.name)}</span><span class="r-nodes">${esc(r.nodes)}</span></span>
            <span class="r-hot${r.hot ? ' wn' : ''}">${esc(r.hotspots)}</span>
            <span class="r-size">Size <b>${esc(r.size)}</b></span>
            <span class="r-price"><span class="mono" data-row-price>${esc(r.price)}</span>${r.guarantee ? `<span class="r-g" data-testid="row-guarantee">${esc(ROW_GUARANTEE)}</span>` : ''}</span>
          </button>`).join('')}
        </div>
        <div class="res-foot"><div data-totals>${this.totalsHtml(q, cur)}</div><div class="res-mail">${this.mailHtml()}</div></div>
        <p class="acc">${esc(ACCURACY_NOTE)}</p>
      </div>
      <div class="map-card" data-map-card></div>
      <div class="cards" data-cards></div>`;
  }

  /** The map card and, after the email, the hotspot cards for the selected workflow. */
  private renderSelection(): void {
    const e = this.entries[this.sel];
    const card = this.querySelector<HTMLElement>('[data-map-card]');
    if (!e || !card) return;
    this.querySelectorAll<HTMLElement>('[data-row]').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.row) === this.sel)));
    const items = nodeList(e);
    const open = this.sel < this.unlockedUpTo;
    const legend = open ? 'Cost hotspot. Details below.' : 'Cost hotspot. Details in the full report.';
    card.innerHTML = `
      <div class="map-head">
        <span class="map-title">Workflow map <span class="mono dim">${esc(e.name)}</span></span>
        <span class="zoom"><button type="button" class="btn zb" data-act="zoom-out" aria-label="Zoom out">−</button><span class="mono zl" data-zoom-label></span><button type="button" class="btn zb" data-act="zoom-in" aria-label="Zoom in">+</button></span>
      </div>
      <div class="map-view" data-map aria-hidden="true"></div>
      <ul class="nodes" data-testid="node-list" aria-label="Nodes in ${esc(e.name)}">${items.map((n) => `
        <li><span class="li-ico${n.hot ? ' hot' : ''}">${iconSvg(n.icon, 18)}</span>
          <span class="li-text"><span class="li-name">${esc(n.name)}</span>${n.note ? `<span class="li-note${n.hot ? '' : ' calm-note'}">${esc(n.note)}</span>` : ''}${(n.checks ?? []).map((c) => `<span class="li-check" data-testid="scan-check"><span class="ck-k">Check:</span> ${esc(c)}</span>`).join('')}</span></li>`).join('')}
      </ul>
      <div class="map-foot">
        <span class="legend"><span class="badge">${open ? '' : iconSvg('lock', 12)}</span>${esc(legend)}</span>
        ${this.entries.length > 1 ? '<span class="dim">Pick a workflow above to see its map.</span>' : ''}
      </div>`;
    this.renderMap();
    this.renderCards();
  }

  private renderMap(): void {
    const e = this.entries[this.sel];
    const view = this.querySelector<HTMLElement>('[data-map]');
    if (!e || !view || this.state.phase === 'idle') return;
    const hot = new Set(e.result.hotspots.map((h) => h.node));
    const m = layoutMap(e.wf, hot);
    const avail = (view.clientWidth || 1100) - 32;
    const fit = Math.min(1.1, avail / m.width);
    const s = fit * this.zoom;
    const lock = this.sel < this.unlockedUpTo ? '' : `<span class="badge lock" title="Details in the full report">${iconSvg('lock', 12)}</span>`;
    view.innerHTML = `
      <div class="map-size" style="width:${Math.ceil(m.width * s)}px;height:${Math.ceil(m.height * s)}px">
        <div class="map-canvas" style="width:${m.width}px;height:${m.height}px;transform:scale(${s})">
          <svg width="${m.width}" height="${m.height}" viewBox="0 0 ${m.width} ${m.height}" class="wires">
            <g fill="none" stroke-width="2.5" stroke-linecap="round">${m.edges.map((x) =>
              `<path d="${x.d}" class="${x.hot ? 'w-hot' : 'w-cold'}"${x.dashed ? ' stroke-dasharray="1 6"' : ''}></path>`).join('')}</g>
          </svg>
          ${m.nodes.map((n) => `
            <div class="m-node" style="left:${n.x}px;top:${n.y}px;width:${n.w}px">
              <div class="m-tile${n.hot ? ' hot' : ''}${n.wide ? ' wide' : ''}">${iconSvg(n.icon, 24)}${n.wide ? `<span class="m-wide">${esc(n.label)}</span>` : ''}${n.hot ? lock : ''}</div>
              ${n.wide ? '' : `<span class="m-label">${esc(n.label)}</span>`}
            </div>`).join('')}
        </div>
      </div>`;
    this.setText('[data-zoom-label]', `${Math.round(this.zoom * 100)}%`);
  }

  private renderCards(): void {
    const box = this.querySelector<HTMLElement>('[data-cards]');
    const e = this.entries[this.sel];
    if (!box || !e) return;
    if (this.sel >= this.unlockedUpTo || e.result.hotspots.length === 0) {
      box.innerHTML = '';
      return;
    }
    box.innerHTML = `<h3 class="cards-h" tabindex="-1" data-cards-h>${esc(hotspotLabel(e.result.hotspots.length))} in <span class="mono">${esc(e.name)}</span></h3>` + hotspotCards(e).map((c) => `
      <article class="hcard" data-testid="hotspot-card">
        <span class="h-ico">${iconSvg(c.icon, 20)}</span>
        <div class="h-main">
          <div class="h-top"><h4 class="h-title">${esc(c.title)}</h4><span class="h-eff"><span class="dot"></span>${esc(c.effect)}</span></div>
          <p class="mono h-found">${esc(c.found)}</p>
          <div class="h-cols">
            <div><p class="h-k">Why it adds to your bill</p><p class="h-why">${esc(c.why)}</p></div>
            <div><p class="h-k">What to change</p><p class="h-fix">${esc(c.fix)}</p></div>
          </div>
        </div>
      </article>`).join('');
  }

  /* ---------- events ---------- */

  private onClick(ev: Event): void {
    const t = ev.target as HTMLElement;
    const row = t.closest<HTMLElement>('[data-row]');
    if (row) {
      this.sel = Number(row.dataset.row);
      this.renderSelection();
      return;
    }
    const act = t.closest<HTMLElement>('[data-act]')?.dataset.act;
    if (act === 'pick') this.openPicker();
    else if (act === 'reset' || act === 'again') {
      this.reset();
      if (act === 'again') this.openPicker();
      else this.querySelector<HTMLElement>('[data-drop]')?.focus();
    } else if (act === 'zoom-in' || act === 'zoom-out') {
      const z = this.zoom + (act === 'zoom-in' ? ZOOM_STEP : -ZOOM_STEP);
      this.zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(z * 10) / 10));
      this.renderMap();
    } else if (t.closest('[data-touch-open]')) {
      const btn = t.closest<HTMLElement>('[data-touch-open]')!;
      const form = this.querySelector<HTMLFormElement>('[data-touch-form]')!;
      form.hidden = !form.hidden;
      btn.setAttribute('aria-expanded', String(!form.hidden));
      if (!form.hidden) form.querySelector('input')?.focus();
    }
  }

  private reset(): void {
    this.entries = [];
    this.seen.clear();
    this.lastFiles = [];
    this.unlockedUpTo = 0;
    this.sel = 0;
    this.zoom = 1;
    this.querySelector<HTMLElement>('[data-view=result]')!.innerHTML = '';
    this.dispatch({ type: 'reset' });
  }

  private async onSubmit(ev: SubmitEvent): Promise<void> {
    const form = ev.target as HTMLFormElement;
    ev.preventDefault();
    if (this.sending) return;
    const touch = form.hasAttribute('data-touch-form');
    const input = form.querySelector<HTMLInputElement>('input[type=email]')!;
    const err = form.querySelector<HTMLElement>(touch ? '[data-touch-err]' : '[data-mail-err]')!;
    const button = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
    const email = input.value.trim();
    input.value = email;
    const fail = (msg: string) => {
      err.textContent = msg;
      err.hidden = false;
      input.setAttribute('aria-invalid', 'true');
      input.focus();
    };
    if (!looksLikeEmail(email)) return fail(EMAIL_INVALID);
    err.hidden = true;
    input.removeAttribute('aria-invalid');
    this.sending = true;
    button.disabled = true;
    form.setAttribute('aria-busy', 'true');
    const summary = touch ? null : leadSummary(this.entries.map((e) => ({ name: e.name, result: e.result })));
    const res = await submitScanLead(email, summary, PAGE());
    this.sending = false;
    button.disabled = false;
    form.removeAttribute('aria-busy');
    if (res === 'invalid') return fail(SEND_INVALID);
    if (res !== 'ok') return fail(SEND_FAILED);
    if (touch) {
      form.hidden = true;
      this.querySelector<HTMLElement>('[data-touch-open]')!.hidden = true;
      const ok = this.querySelector<HTMLElement>('[data-touch-ok]')!;
      ok.textContent = 'Thanks. We’ll email you the link.';
      ok.hidden = false;
      return;
    }
    this.lastEmail = email;
    this.unlockedUpTo = this.entries.length;
    this.renderResult();
    const h = this.querySelector<HTMLElement>('[data-cards-h]') ?? this.querySelector<HTMLElement>('.mail-ok');
    h?.setAttribute('tabindex', '-1');
    h?.focus();
  }

  private setText(sel: string, text: string): void {
    const el = this.querySelector<HTMLElement>(sel);
    if (el && el.textContent !== text) el.textContent = text;
  }
}

if (!customElements.get('scan-block')) customElements.define('scan-block', ScanBlock);
