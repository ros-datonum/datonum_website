// <report-view>: the full report of one workflow (boards Portal "Full report" and Portal-Report-Dollars).
// Loads GET /api/workflows/:id (the sanitized workflow and the stored scan), draws the map, the hotspot cards and the fix card, and
// with runs per month saved it estimates dollars in the browser (estimateCosts) and shows the dollar view. Without the
// client's own runs, a workflow synced from n8n uses the runs read from its executions ("Read from n8n executions, 5 Dec",
// Task 15), for the estimate and for the guarantee line alike. Pure view logic is in
// src/lib/portalView.ts; markup shared with the scan block is in src/lib/reportHtml.ts. Every name from the file goes through esc().
import { ApiError, getWorkflow, rescanWorkflow, saveEstimateInputs, sendEvent, type WorkflowDetail } from '../lib/api';
import { currentCurrency, initCurrency, onCurrencyChange } from '../lib/currencyChoice';
import { onLive } from '../lib/live';
import { openOrderDialog } from './OrderDialog';
import { iconSvg } from '../lib/icons';
import { esc, hotspotCardsMarkup, mapMarkup, nodeListMarkup } from '../lib/reportHtml';
import { hotspotCards, hotspotLabel, layoutMap, type Entry } from '../lib/scanView';
import { estimateCosts } from '../lib/scanner/estimate';
import { estimatedMonthlySpend } from '../lib/spend';
import { PRICES, priceOf } from '../lib/scanner/prices';
import type { N8nWorkflow, ScanResult } from '../lib/scanner/scan';
import { formatPrice, guaranteeCovered, guaranteeIfLine, privateTotalLine, sizeCopy } from '../lib/quoteView';
import { DEFAULT_SETTINGS, rangeText } from '../lib/settings';
import type { Currency } from '../lib/scanner/summary';
import { readFromN8n, reportRuns, runsToSave } from '../lib/n8nView';
import { ESTIMATE_CAVEAT, REPORT, dollarRows, dollarsText, reportConnectN8n, reportOrderLink, longDate, parseRuns, paybackSentence, usd, withAgentModel } from '../lib/portalView';

/** Sizes, delivery, inputs and the guarantee (plan 4: the build's settings; Task 4 swaps in SITE_SETTINGS). Prices are the row's own, from the API. */
const SETTINGS = DEFAULT_SETTINGS;

const LOAD_FAILED = 'We couldn’t load this report. Try again in a minute.';
const NOT_FOUND = 'We couldn’t find this report. It may have been removed.';
const SAVE_FAILED = 'We couldn’t save those numbers just now. Try again in a minute.';
const RESCAN_FAILED = 'We couldn’t scan this workflow again just now. Try again in a minute.';
const BAD_RUNS = 'Enter a whole number of runs, from 1 to 10,000,000.';
const BAD_MODEL = 'We don’t have a list price for that model. Pick one from the list.';
const NO_FIGURE = 'No dollar figure for this one yet.';
const NO_SAVING = 'At this run count the fixes save nothing, so there is no payback.';
const NO_FIGURE_YET = 'We have no dollar figure for these hotspots yet.';

/** `runsEdited`: the client typed in the runs field (a figure read from n8n is saved only then, QA41). */
type Draft = { runs: string; runsEdited: boolean; model: string; error: { field: 'runs' | 'model'; text: string } | null };

class ReportView extends HTMLElement {
  private detail: WorkflowDetail | null = null;
  private state: 'loading' | 'ready' | 'error' | 'missing' = 'loading';
  private busy = false;
  private draft: Draft | null = null;
  private editing = false;
  private opened = false;

  private $<T extends HTMLElement>(sel: string): T | null {
    return document.querySelector<T>(sel);
  }
  private get workflowId(): string {
    return new URLSearchParams(location.search).get('id') ?? '';
  }

  connectedCallback(): void {
    document.addEventListener('click', (e) => this.onClick(e));
    this.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.saveNumbers();
    });
    this.addEventListener('input', (e) => {
      const t = e.target as HTMLInputElement;
      if (!this.draft || !t.dataset.rField) return;
      if (t.dataset.rField === 'runs') (this.draft.runs = t.value), (this.draft.runsEdited = true);
      else this.draft.model = t.value;
    });
    void initCurrency();
    onCurrencyChange(() => this.render());
    // No load of its own here: the portal shell checks the session, opens the live stream and sends the first `reconnect`
    // signal on its first hello (src/lib/live.ts onReady), so a change made before the subscription cannot be missed.
    // Later: reload after a reconnect or a change to the account's workflows, unless this page's own action is running
    // (it reloads itself) or the reader is typing numbers.
    onLive((sig) => {
      if (sig.type !== 'reconnect' && sig.type !== 'workflows') return;
      const typing = (document.activeElement as HTMLElement | null)?.dataset.rField !== undefined;
      if (this.detail === null || (!this.busy && !typing)) void this.load();
    });
  }

  private fetching: Promise<void> | null = null;
  private again = false;

  /** Loads the workflow; a call while a load runs makes one more load after it, never two at once. */
  private load(): Promise<void> {
    if (this.fetching) {
      this.again = true;
      return this.fetching;
    }
    this.fetching = this.loadOnce().finally(() => {
      this.fetching = null;
      if (this.again) {
        this.again = false;
        void this.load();
      }
    });
    return this.fetching;
  }

  private async loadOnce(): Promise<void> {
    if (!this.workflowId) {
      this.state = 'missing';
      return this.render();
    }
    try {
      this.detail = await getWorkflow(this.workflowId);
      this.state = 'ready';
      this.draft = null;
      // One funnel event per page view, not per rescan or reload of the data.
      if (!this.opened) { this.opened = true; void sendEvent('report_opened', this.detail.id); }
    } catch (err) {
      this.state = err instanceof ApiError && err.code === 'not_found' ? 'missing' : 'error';
    }
    this.render();
  }

  /* ---------- derived ---------- */

  private entry(): Entry {
    const d = this.detail!;
    return { file: d.fileName, name: d.fileName, key: d.id, wf: d.workflow as N8nWorkflow, result: d.result as ScanResult };
  }

  private priceOf(): { text: string; amount: number; usd: number | null; currency: Currency } | null {
    const d = this.detail!;
    if (d.size !== 'S' && d.size !== 'M' && d.size !== 'L') return null;
    const cur = currentCurrency();
    const own = d.price[cur];
    return own !== null
      ? { text: formatPrice(own, cur), amount: own, usd: d.price.USD, currency: cur }
      : { text: formatPrice(d.price.USD as number, 'USD'), amount: d.price.USD as number, usd: d.price.USD, currency: 'USD' };
  }

  /** The estimate's "before" monthly figure in USD (a lower bound of model spend); null without a dollar estimate. */
  private monthlySpend(): number | null {
    const d = this.detail!;
    return estimatedMonthlySpend(d.workflow as N8nWorkflow, d.result as ScanResult, reportRuns(d).runs, d.agentModel);
  }

  /* ---------- rendering ---------- */

  private render(): void {
    const host = this.$<HTMLElement>('[data-report]');
    if (!host) return;
    const key = (host.querySelector<HTMLElement>(':focus') ?? null)?.getAttribute('data-focus-key') ?? null;
    this.draw(host);
    if (key) (host.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]`) ?? host).focus();
  }

  private head(): void {
    const d = this.detail;
    this.$('[data-crumb-name]')!.textContent = d ? d.fileName : '';
    this.$('[data-sub]')!.textContent = d ? `${d.fileName} · ${d.nodes} ${d.nodes === 1 ? 'node' : 'nodes'} · scanned ${longDate(d.scannedAt)}` : '';
    const acts = this.$('[data-head-acts]');
    if (acts) acts.hidden = !d;
    for (const b of document.querySelectorAll<HTMLButtonElement>('[data-r-rescan]')) b.disabled = this.busy;
  }

  private draw(host: HTMLElement): void {
    this.head();
    if (this.state === 'loading') return;
    if (this.state === 'error') {
      host.innerHTML = `<p class="note err" role="alert">${esc(LOAD_FAILED)} <button type="button" class="linkbtn" data-r-retry data-focus-key="retry">Try again</button></p>`;
      return;
    }
    if (this.state === 'missing') {
      host.innerHTML = `<p class="note err" role="alert">${esc(NOT_FOUND)} <a class="lnk" href="/account">Back to workflows</a></p>`;
      return;
    }
    const d = this.detail!;
    const e = this.entry();
    const n = e.result.hotspots.length;
    const hot = new Set(e.result.hotspots.map((h) => h.node));
    const dollars = reportRuns(d).runs !== null && n > 0 ? this.dollars(e) : null;
    const mapCard = `<section class="map-card" aria-label="Workflow map">
      <div class="map-head"><span class="map-title">Workflow map <span class="mono dim">${esc(d.fileName)}</span></span></div>
      <div class="map-view" data-r-map aria-hidden="true"></div>
      ${nodeListMarkup(e)}
      ${n ? '<div class="map-foot"><span class="legend"><span class="badge"></span>Cost hotspot. Details below.</span></div>' : ''}
    </section>`;
    let main = mapCard;
    if (n === 0) main += `<h2 class="cards-h">No cost hotspots in <span class="mono">${esc(d.fileName)}</span></h2>`;
    else if (dollars) main = this.inputsCard() + mapCard + dollars.main;
    else main += `<h2 class="cards-h">${esc(hotspotLabel(n))} in <span class="mono">${esc(d.fileName)}</span></h2><div class="cards">${hotspotCardsMarkup(e)}</div>`;
    const aside = n ? `${dollars ? dollars.totals : ''}${this.fixCard(n)}${dollars ? dollars.caveat : this.numbersCard()}` : '';
    host.innerHTML = `<div class="rpt-grid"><div class="rpt-main">${main}</div>${aside ? `<aside class="rpt-aside">${aside}</aside>` : ''}</div>`;
    this.drawMap(e, hot);
  }

  private drawMap(e: Entry, hot: Set<string>): void {
    const view = this.$<HTMLElement>('[data-r-map]');
    if (!view) return;
    const m = layoutMap(e.wf, hot);
    const fit = Math.min(1.1, ((view.clientWidth || 760) - 32) / m.width);
    view.innerHTML = mapMarkup(m, fit);
  }

  private fixCard(n: number): string {
    const d = this.detail!;
    const p = this.priceOf();
    const size = d.size;
    if (!p || (size !== 'S' && size !== 'M' && size !== 'L')) {
      return `<section class="card fix"><p class="fix-h">Custom size</p>
        <p class="fix-p">${SETTINGS.sizeLimits.L + 1}+ AI nodes in one workflow. We price it from your scan.</p>
        <a href="/custom" class="btn btnq">Send request ${iconSvg('arrow', 18)}</a></section>`;
    }
    // The guarantee is a covered item only when the estimate shows spend at or above the size's threshold; otherwise the condition.
    const covered = guaranteeCovered(size, this.monthlySpend(), SETTINGS);
    const items = [...REPORT.includes(n, SETTINGS), ...(covered ? [REPORT.guarantee(SETTINGS)] : [])];
    const condition = covered ? null : guaranteeIfLine(size, currentCurrency(), SETTINGS);
    const order = reportOrderLink(p.text);
    return `<section class="card fix" data-testid="fix-card" aria-labelledby="fix-h">
      <p class="fix-h" id="fix-h">${esc(REPORT.fixTitle)}</p>
      <div class="fix-row"><span class="fix-size">Size <b>${esc(size)}</b> · ${esc(sizeCopy(SETTINGS)[size].range)}</span><span class="mono fix-price" data-testid="fix-price">${esc(p.text)}</span></div>
      <ul class="fix-list">${items.map((t) => `<li>${iconSvg('check', 16, 1.8)}${esc(t)}</li>`).join('')}</ul>
      ${condition ? `<p class="fix-cond" data-testid="fix-guarantee-condition">${esc(condition)}</p>` : ''}
      ${order ? `<button type="button" class="btn bp fix-order" data-r-order data-focus-key="order">${esc(order.label)}</button>` : ''}
      <p class="fix-terms">${esc(REPORT.terms(rangeText(SETTINGS.delivery[size])))}<br><span data-testid="fix-private">${esc(privateTotalLine([p.amount], p.currency))}</span></p></section>`;
  }

  /** The "Want numbers in dollars?" card (no numbers saved yet). */
  private numbersCard(): string {
    const connect = reportConnectN8n();
    return `<section class="card numbers" aria-labelledby="num-h">
      <div class="num-top">${iconSvg('bars', 20, 1.5)}<div><p class="num-h" id="num-h">${esc(REPORT.dollarsTitle)}</p><p class="num-p">${esc(dollarsText())}</p></div></div>
      ${this.form()}
      ${connect ? `<a href="${esc(connect.href)}" class="lnk">${esc(connect.label)}</a>` : ''}
    </section>`;
  }

  private inputsCard(): string {
    return `<section class="card inputs" aria-label="Estimate inputs">${this.form()}</section>`;
  }

  private form(): string {
    const d = this.detail!;
    const runs = reportRuns(d);
    const dr = (this.draft ??= { runs: runs.runs === null ? '' : runs.runs.toLocaleString('en-US'), runsEdited: false, model: d.agentModel ?? '', error: null });
    const err = (f: 'runs' | 'model') => (dr.error?.field === f ? `<span class="f-err" id="r-${f}-err" role="alert">${esc(dr.error.text)}</span>` : '');
    const bad = (f: 'runs' | 'model') => (dr.error?.field === f ? ` aria-invalid="true" aria-describedby="r-${f}-err"` : '');
    return `<form class="est-form" data-r-form novalidate>
      <label class="field">Runs per month<input class="inp mono" name="runs" inputmode="numeric" autocomplete="off" value="${esc(dr.runs)}" data-r-field="runs" data-focus-key="runs"${bad('runs')}>${err('runs')}</label>
      <label class="field">Agent model<input class="inp" name="model" list="r-models" autocomplete="off" placeholder="From the workflow" value="${esc(dr.model)}" data-r-field="model" data-focus-key="model"${bad('model')}>${err('model')}</label>
      <datalist id="r-models">${Object.keys(PRICES).map((k) => `<option value="${esc(k)}"></option>`).join('')}</datalist>
      <button type="submit" class="btn ${runs.runs === null ? 'bp' : 'btnq'}" data-focus-key="save"${this.busy ? ' disabled' : ''}>${runs.runs === null ? 'Show dollars' : 'Update estimate'}</button>
      ${runs.from === 'n8n' ? `<span class="est-from" data-testid="runs-from-n8n">${esc(readFromN8n(runs.at))}</span>` : ''}
    </form>`;
  }

  /** The dollar view: cards, totals card and caveat card. Null cards of unpriced hotspots say so. */
  private dollars(e: Entry): { main: string; totals: string; caveat: string } {
    const d = this.detail!;
    const result = withAgentModel(e.result, d.agentModel);
    const est = estimateCosts(e.wf, result, { runsPerMonth: reportRuns(d).runs! });
    const dr = dollarRows(e, est);
    const icons = hotspotCards(e);
    const cards = dr.rows.map((r, i) => {
      return `<article class="dcard" data-testid="dollar-card">
        <span class="h-ico">${iconSvg(icons[i]!.icon, 20)}</span>
        <div class="dc-main"><h3 class="h-title">${esc(r.title)}</h3><p class="mono dc-found">${esc(r.found)}</p><p class="dc-change"><span class="dim">Change:</span> ${esc(r.change)}</p></div>
        <div class="dc-fig"><span class="dc-k">Per month, estimate</span>${r.now === null
          ? `<span class="dc-none">${esc(NO_FIGURE)}</span>`
          : `<span class="dc-nums"><span class="mono dc-now">${esc(usd(r.now))}</span>${iconSvg('arrow', 16, 1.8)}<span class="mono dc-after">${esc(usd(r.after!))}</span></span>`}</div>
      </article>`;
    }).join('');
    const price = this.priceOf();
    const sentence = price && price.usd !== null ? paybackSentence(price.usd, dr.saved) : null;
    const totals = dr.priced
      ? `<section class="card totals" data-testid="dollar-totals" aria-label="Totals"><p class="num-h">These ${dr.priced} ${dr.priced === 1 ? 'hotspot' : 'hotspots'}, per month</p>
        <div class="tot-nums"><span class="mono tot-now">${esc(usd(dr.totalNow))}</span>${iconSvg('arrow', 18, 1.8)}<span class="mono tot-after">${esc(usd(dr.totalAfter))}</span></div>
        ${sentence ? `<p class="tot-pay" data-testid="payback">${esc(sentence)}</p>` : ''}</section>`
      : `<section class="card totals"><p class="tot-pay" data-testid="${dr.estimated > 0 ? 'no-saving' : 'no-figure'}">${esc(dr.estimated > 0 ? NO_SAVING : NO_FIGURE_YET)}</p></section>`;
    const caveat = `<section class="card caveat" data-testid="estimate-caveat">${iconSvg('alert', 20, 1.5)}<p>${esc(ESTIMATE_CAVEAT)}</p></section>`;
    return { main: `<div class="cards dcards">${cards}</div>`, totals, caveat };
  }

  /* ---------- events ---------- */

  private onClick(e: Event): void {
    const t = (e.target as HTMLElement).closest<HTMLElement>('[data-r-rescan],[data-r-print],[data-r-retry],[data-r-order]');
    if (!t) return;
    if (t.hasAttribute('data-r-order')) {
      const d = this.detail;
      if (d) openOrderDialog([{ id: d.id, name: d.fileName, nodes: d.nodes, hotspots: d.hotspots }], t);
    } else if (t.hasAttribute('data-r-print')) window.print();
    else if (t.hasAttribute('data-r-retry')) {
      this.state = 'loading';
      void this.load();
    } else void this.rescan();
  }

  private setStatus(text: string, error = false): void {
    const el = this.$('[data-status]');
    if (!el) return;
    el.hidden = !text;
    el.classList.toggle('err', error);
    el.textContent = text;
  }

  private async rescan(): Promise<void> {
    if (this.busy || !this.detail) return;
    this.busy = true;
    this.head();
    try {
      await rescanWorkflow(this.detail.id);
      this.setStatus('Scanned again with the current rules.');
      await this.load();
    } catch {
      this.setStatus(RESCAN_FAILED, true);
    } finally {
      this.busy = false;
      this.head();
    }
  }

  private async saveNumbers(): Promise<void> {
    const d = this.detail;
    const dr = this.draft;
    if (!d || !dr || this.busy) return;
    const runs = runsToSave(parseRuns(dr.runs), dr.runsEdited, reportRuns(d).from);
    if ('invalid' in runs) {
      dr.error = { field: 'runs', text: BAD_RUNS };
      this.render();
      this.$<HTMLElement>('[data-r-field="runs"]')?.focus();
      return;
    }
    const model = dr.model.trim();
    if (model && !priceOf(model)) {
      dr.error = { field: 'model', text: BAD_MODEL };
      this.render();
      this.$<HTMLElement>('[data-r-field="model"]')?.focus();
      return;
    }
    this.busy = true;
    dr.error = null;
    this.setStatus('');
    try {
      const saved = await saveEstimateInputs(d.id, { ...(runs.send ? { runsPerMonth: runs.runs } : {}), agentModel: model ? priceOf(model)!.key : null });
      d.runsPerMonth = saved.runsPerMonth;
      d.agentModel = saved.agentModel;
      this.draft = null;
      this.setStatus('Saved. The estimate is below.');
      void sendEvent('dollars_used', d.id);
    } catch {
      this.setStatus(SAVE_FAILED, true);
    } finally {
      this.busy = false;
    }
    this.render();
  }
}

if (!customElements.get('report-view')) customElements.define('report-view', ReportView);
