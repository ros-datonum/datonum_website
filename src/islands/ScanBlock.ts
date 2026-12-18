// <scan-block>: the in-browser n8n cost scan on the homepage.
// Files are read and scanned here; only sanitized workflows and scan results stay in memory.
// Before the visitor confirms an email (6-digit code) or signs in, the only data that leaves the page is
// numbers: class-A facts (features.ts, numbers and enums only) and, once the email is confirmed, leadSummary() (counts,
// sizes, rule ids) via submitScanLead(). After that the sanitized workflows are saved to the account
// (the API sanitizes and scans them again). The one local write is sessionStorage while the visitor
// is away at Google or Microsoft: the sanitized workflows, removed as soon as the page is back.
// States (data-state): idle | dragging | scanning | result | error. Copy: boards Scan-States,
// Concept-6-Combined and Concept-6-Mobile; pure logic lives in src/lib/scanView.ts.
import { MAX_FILE_BYTES, parseWorkflowFiles, type ParsedFile } from '../lib/scanner/parse';
import { leadSummary, quote, type Currency } from '../lib/scanner/summary';
import { submitScanLead } from '../lib/hubspot';
import { attachFacts } from '../lib/factsClient';
import { ApiError, type ApiErrorCode, me, requestCode, saveWorkflows, sendAnonymousScan, verifyCode, type SessionUser } from '../lib/api';
import { clearCode, codeValue, NOTICE_INNER, paintNotice, wireCodeInput } from '../lib/codeInput';
import { COPY as AUTH_COPY, noticeCopy, providerStartHref, type Notice } from '../lib/authView';
import { formatPrice, privateTotalLine } from '../lib/quoteView';
import { SITE_SETTINGS } from '../config/siteSettings';
import { currentCurrency, initCurrency, onCurrencyChange } from '../lib/currencyChoice';
import { iconSvg } from '../lib/icons';
import { esc, hotspotCardsMarkup, mapMarkup, nodeListMarkup } from '../lib/reportHtml';
import {
  ACCURACY_NOTE, CALM_CHECK, checkLine, checkNotes, collect, countLine, coverLine, errorCopy, fileLine, guaranteeNote,
  hotspotLabel, initialState, kindOf, layoutMap, nextState, reportNote, rowViews, showsCustom, totalLabel, workflowsScanned,
  OPEN_REPORT, PENDING_KEY, SAVED_COPY, SAVE_TOO_LARGE, SAVE_TOO_MANY, SCAN_RETURN, codeStepLine, packPending, saveItems, unpackPending,
  applyCollected, type BlockEvent, type BlockState, type Entry, type FileStatus, type Replacement,
  NUMBERS_NOTE, RESEND_IDLE, resendRefused, resendSent, resendTick, resendView, type CodeResend,
} from '../lib/scanView';

/** Sizes, prices and the guarantee. */
const SETTINGS = SITE_SETTINGS;

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)); // timer-ok: scan animation pacing, fetches nothing
const PAGE = () => ({ uri: location.origin + location.pathname, name: 'Home' });
const EMAIL_INVALID = 'Enter your work email, for example you@company.com.';
// HubSpot refused the address: the visitor can fix it. Anything else (no config, network,
// HubSpot down) is not their fault.
const SEND_INVALID = 'We couldn’t send that. Check the address and try again.';
const SEND_FAILED = 'We couldn’t send it just now. Try again in a minute.';
const SAVE_FAILED = 'We couldn’t save your scan just now. Try again in a minute.';
const SESSION_WAIT_MS = 3000;
const looksLikeEmail = (e: string) => /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(e);
const ZOOM_MIN = 0.7, ZOOM_MAX = 1.5, ZOOM_STEP = 0.1;

class ScanBlock extends HTMLElement {
  private state: BlockState = initialState;
  private seen = new Set<string>();
  private entries: Entry[] = [];
  private factsReady: Promise<void> = Promise.resolve();
  private lastFiles: FileStatus[] = [];
  private sel = 0;
  /** Rows 0 .. unlockedUpTo-1 were covered by a sent email; rows added later are locked again. */
  private unlockedUpTo = 0;
  private lastEmail = '';
  private sending = false;
  /** The email step of the report: the field, or the code step once a code was sent. */
  private mail: 'email' | 'code' = 'email';
  /** The tips-and-offers box on the email step (unticked): sent with the code, or as `mc=1` on the provider links. */
  private marketing = false;
  /** The signed-in visitor: undefined until checked, null when signed out. */
  private user: SessionUser | null | undefined;
  /** Keys of the rows already saved to the account. */
  private savedKeys = new Set<string>();
  private saving = false;
  private saveFailed = false;
  /** What the failed save said, for the message under the report button. */
  private saveError: ApiErrorCode | '' = '';
  private codeNotice = '';
  /** The code step's resend control (same line and rules as the sign-in page). */
  private resend: CodeResend = RESEND_IDLE;
  private resendTimer: number | undefined;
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
    this.addEventListener('change', (e) => {
      const t = e.target as HTMLElement;
      if (t instanceof HTMLInputElement && t.hasAttribute('data-marketing')) this.marketing = t.checked;
    });
    window.addEventListener('resize', () => {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = window.setTimeout(() => this.renderMap(), 150); // timer-ok: resize debounce, redraws the map
    });

    if (window.matchMedia('(pointer: coarse)').matches) this.querySelector<HTMLElement>('[data-touch]')!.hidden = false;
    // Prices follow the currency picked on the price card, also on a result already shown.
    void initCurrency();
    onCurrencyChange(() => this.refreshPrices());
    this.show();
    void this.restorePending();
  }

  disconnectedCallback(): void {
    window.clearInterval(this.resendTimer);
    this.resendTimer = undefined;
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
    // Know whether the visitor is signed in before the result: the notes during and after the scan say where the file goes.
    // Asked on the first file pick, not on page load, so a visit that never scans makes no extra session request.
    void this.loadUser();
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
        const where = this.user ? SAVED_COPY : NUMBERS_NOTE;
        this.setText('[data-scan-note]', nodes
          ? `Checking ${nodes} ${nodes === 1 ? 'node' : 'nodes'} for the six cost patterns. ${where}`
          : where);
        this.setBar((i + 1) / files.length);
        await wait(pause);
      }
      ({ entries, replaced, files: statuses } = collect(parsed, this.seen, this.entries, { limits: SETTINGS.sizeLimits }));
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
      const fresh = [...entries, ...replaced.map((r) => r.entry)];
      // A signed-in visitor skips the email step: know before the result renders.
      if (this.entries.length) await this.loadUser();
      this.dispatch({ type: 'done', rows: this.entries.length, failed });
      try {
        if (this.state.phase === 'error') this.renderError();
        if (this.state.phase === 'result') {
          this.renderResult();
          this.querySelector<HTMLElement>('[data-focus]')?.focus({ preventScroll: true });
          // Class-A facts, once per scan result and only after the result is shown (features.ts loads by dynamic import).
          // Set before the save starts: the save waits for it, so a signed-in save carries the facts.
          if (fresh.length) this.factsReady = this.captureFacts(fresh);
          if (this.user) void this.syncSaved();
        } else if (fresh.length) this.factsReady = this.captureFacts(fresh);
      } catch {
        /* a render failure must not leave the block stuck; the state is already set */
      }
    }
  }

  /** Facts of the fresh entries; a visitor without a session sends them (numbers and enums only), a signed-in one saves them with the workflows. */
  private async captureFacts(fresh: Entry[]): Promise<void> {
    const signedIn = !!this.user;
    await attachFacts(fresh, { source: signedIn ? 'upload' : 'anonymous', page: 'home', currency: this.currency() });
    if (!signedIn) void sendAnonymousScan(fresh.flatMap((e) => (e.facts ? [e.facts] : [])));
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
    return quote(this.entries.map((e) => ({ name: e.name, result: e.result })), cur, SETTINGS.prices);
  }

  /** New currency: rewrite the row prices and the totals in place (a typed email stays). */
  private refreshPrices(): void {
    if (this.state.base !== 'result' || !this.querySelector('[data-totals]')) return;
    const cur = this.currency();
    const q = this.quoteNow(cur);
    rowViews(this.entries, q, cur, SETTINGS).forEach((r, i) => {
      const el = this.querySelector<HTMLElement>(`[data-row="${i}"] [data-row-price]`);
      if (el) el.textContent = r.price;
      const g = this.querySelector<HTMLElement>(`[data-row="${i}"] [data-row-g]`);
      if (g && r.guarantee) g.textContent = r.guarantee;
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
    if (this.mail === 'code') this.wireCode(false);
  }

  private hasLocked(): boolean {
    return this.entries.some((e, i) => i >= this.unlockedUpTo && e.result.hotspots.length > 0);
  }

  /** The email step for rows with hotspots: the field, then the code step (board Auth, state 4), then a thank-you line. */
  private mailHtml(): string {
    const withHotspots = this.entries.filter((e) => e.result.hotspots.length > 0).length;
    if (withHotspots === 0) return '';
    if (!this.hasLocked()) return `<p class="mail-ok" role="status">Thanks. The full report is open below.</p>`;
    if (this.user) {
      // Signed in: nothing to confirm. A failed save can be tried again.
      if (!this.saveFailed) return '';
      return `
      <div class="mail">
        <p class="msg err" role="alert">${esc(this.saveError === 'too_many_workflows' ? SAVE_TOO_MANY : this.saveError === 'too_large' ? SAVE_TOO_LARGE : SAVE_FAILED)}</p>
        <button type="button" class="btn bp" data-act="retry-save">${esc(OPEN_REPORT)}</button>
      </div>`;
    }
    if (this.mail === 'code') return this.codeHtml(withHotspots);
    return `
      <form class="mail" data-form="report" novalidate>
        <div class="mail-row">
          <label class="mail-l"><span class="sr">Work email</span><input class="inp" type="email" name="email" autocomplete="email" placeholder="you@company.com" value="${esc(this.lastEmail)}" /></label>
          <button type="submit" class="btn bp">Send me the full report</button>
        </div>
        <label class="mail-chk"><input type="checkbox" name="marketing" data-marketing${this.marketing ? ' checked' : ''} /><span>${esc(AUTH_COPY.marketing)}</span></label>
        <p class="mail-note">${esc(reportNote(withHotspots))}</p>
        <p class="msg err" role="alert" data-mail-err hidden></p>
      </form>`;
  }

  /** Board Auth state 4: the field turns into the code step in the same place. */
  private codeHtml(withHotspots: number): string {
    // The box ticked on the email step goes with a provider sign-in too (mc=1): the API applies it if the account is new.
    const href = (p: 'google' | 'microsoft') => esc(providerStartHref(p, SCAN_RETURN, this.marketing));
    const wrong = !!this.codeNotice;
    return `
      <form class="mail code" data-form="code" novalidate>
        <span class="code-line">${esc(codeStepLine(this.lastEmail)).replace(esc(this.lastEmail), `<b>${esc(this.lastEmail)}</b>`)}</span>
        <div class="code-digits" role="group" aria-label="6-digit code">${[1, 2, 3, 4, 5, 6].map((n) => `
          <input class="inp mono dig" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="1" autocomplete="${n === 1 ? 'one-time-code' : 'off'}" aria-label="Digit ${n}" data-digit${wrong ? ' aria-invalid="true"' : ''} />`).join('')}
        </div>
        <p class="msg err" data-code-err hidden>${NOTICE_INNER}</p>
        <div class="code-act">
          <button type="submit" class="btn bp" data-code-cta>${esc(OPEN_REPORT)}</button>
          <span class="code-or">or <a class="lnk" href="${href('google')}" data-provider="google">Google</a> · <a class="lnk" href="${href('microsoft')}" data-provider="microsoft">Microsoft</a></span>
        </div>
        <p class="mail-note">${esc(reportNote(withHotspots))}</p>
        <p class="mail-note code-resend" data-resend hidden><span data-resend-before></span><span class="wait" data-resend-wait></span><button type="button" class="lnk linkbtn" data-act="code-resend" data-resend-action hidden></button><span data-resend-after></span></p>
        <span class="code-links"><button type="button" class="btn btnq sm" data-act="code-back">${esc(AUTH_COPY.back)}</button><button type="button" class="btn btnq sm" data-act="code-new" hidden>${esc(AUTH_COPY.sendNew)}</button></span>
      </form>`;
  }

  /** Called after the code step is drawn: boxes empty, wired, first box focused. */
  private wireCode(focus: boolean): void {
    const digits = [...this.querySelectorAll<HTMLInputElement>('[data-digit]')];
    if (!digits.length) return;
    wireCodeInput(digits, {
      onEdit: () => {
        if (!this.codeNotice) return;
        this.codeNotice = '';
        digits.forEach((d) => d.removeAttribute('aria-invalid'));
        this.paintResend();
      },
      onComplete: () => void this.submitCode(),
    });
    this.paintResend();
    this.syncResendTimer();
    if (focus) digits[0]!.focus();
  }

  /**
   * Fills the resend line in place (the countdown ticks without redrawing the step, so typed digits stay): the wait, then
   * the action; after a wrong or expired code "Send a new code" instead. The error line carries a too-many wait while no
   * code problem is shown.
   */
  private paintResend(): void {
    const line = this.querySelector<HTMLElement>('[data-resend]');
    if (!line) return;
    const v = resendView(this.resend, !!this.codeNotice);
    line.hidden = !v.showLine;
    line.querySelector('[data-resend-before]')!.textContent = v.line.before;
    line.querySelector('[data-resend-wait]')!.textContent = v.line.wait ?? '';
    const action = line.querySelector<HTMLButtonElement>('[data-resend-action]')!;
    action.hidden = !v.line.action;
    action.textContent = v.line.action ?? '';
    line.querySelector('[data-resend-after]')!.textContent = v.line.after;
    const sendNew = this.querySelector<HTMLButtonElement>('[data-act=code-new]');
    if (sendNew) sendNew.hidden = !v.sendNew;
    // The sentence is announced once; a too-many countdown ticks beside it, outside the live region.
    const err = this.querySelector<HTMLElement>('[data-code-err]');
    if (err) paintNotice(err, this.codeNotice ? { alert: this.codeNotice, wait: '' } : v.notice);
  }

  /** One-second countdown while a wait runs on the code step; stops at zero or when the step goes. */
  private syncResendTimer(): void {
    const on = this.mail === 'code' && this.resend.resendIn > 0;
    if (on && this.resendTimer === undefined) {
      this.resendTimer = window.setInterval(() => this.tickResend(), 1000); // timer-ok: resend countdown, local only, fetches nothing
    } else if (!on && this.resendTimer !== undefined) {
      window.clearInterval(this.resendTimer);
      this.resendTimer = undefined;
    }
  }

  private tickResend(): void {
    this.resend = resendTick(this.resend);
    this.paintResend();
    this.syncResendTimer();
  }

  /** "send a new code" (after the wait) or "Send a new code" (after a wrong or expired code). The ticked box is kept. */
  private resendCode(): void {
    if (this.sending || !resendView(this.resend, !!this.codeNotice).canSend) return;
    void this.sendCode(this.lastEmail, true);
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
    if (showsCustom(q, SETTINGS)) {
      return `
        <div class="custom">
          <p class="custom-h">Need a custom size?</p>
          <p class="custom-p">${SETTINGS.sizeLimits.L + 1}+ AI nodes in one workflow, or more than ${SETTINGS.sizeLimits.workflows} workflows at once. We price it from your scan.</p>
          <a href="/custom" class="btn btnq">Send request ${iconSvg('arrow', 18)}</a>
        </div>`;
    }
    if (priced === 0) return '';
    const note = guaranteeNote(q, SETTINGS);
    return `
        <div class="totals">
          <div class="total-line"><span class="total-l">${esc(totalLabel(priced))}</span><span class="mono total-v" data-testid="scan-total">${esc(formatPrice(q.total, cur))}</span><span class="dim small">one-time · ex. VAT</span></div>
          <p class="dim small private-line" data-testid="scan-private">${esc(privateTotalLine(q.lines.flatMap((l) => (l.price === null ? [] : [l.price])), cur))}</p>${note ? `
          <p class="g-note" data-testid="scan-guarantee">${esc(note)}</p>` : ''}
        </div>`;
  }

  private listHtml(q: ReturnType<typeof quote>, cur: Currency): string {
    const rows = rowViews(this.entries, q, cur, SETTINGS);
    return `
      <div class="res-card" data-testid="scan-summary">
        <div class="res-head">
          <span class="res-count" tabindex="-1" data-focus><b>${esc(workflowsScanned(this.entries.length))}</b> · ${this.user ? 'a copy without keys is saved to your account' : 'read in your browser'}</span>
          <button type="button" class="btn btnq sm" data-act="reset">Scan other files</button>
        </div>
        <div class="rows" role="group" aria-label="Scanned workflows">${rows.map((r, i) => `
          <button type="button" class="row" data-testid="workflow-row" data-row="${i}" aria-pressed="${i === this.sel}">
            <span class="r-name">${iconSvg('file', 18)}<span class="mono r-file">${esc(r.name)}</span><span class="r-nodes">${esc(r.nodes)}</span></span>
            <span class="r-hot${r.hot ? ' wn' : ''}">${esc(r.hotspots)}</span>
            <span class="r-size">Size <b>${esc(r.size)}</b></span>
            <span class="r-price"><span class="mono" data-row-price>${esc(r.price)}</span>${r.guarantee ? `<span class="r-g" data-testid="row-guarantee" data-row-g>${esc(r.guarantee)}</span>` : ''}</span>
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
    const open = this.sel < this.unlockedUpTo;
    const legend = open ? 'Cost hotspot. Details below.' : 'Cost hotspot. Details in the full report.';
    card.innerHTML = `
      <div class="map-head">
        <span class="map-title">Workflow map <span class="mono dim">${esc(e.name)}</span></span>
        <span class="zoom"><button type="button" class="btn zb" data-act="zoom-out" aria-label="Zoom out">−</button><span class="mono zl" data-zoom-label></span><button type="button" class="btn zb" data-act="zoom-in" aria-label="Zoom in">+</button></span>
      </div>
      <div class="map-view" data-map aria-hidden="true"></div>
      ${nodeListMarkup(e)}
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
    view.innerHTML = mapMarkup(m, s, lock);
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
    box.innerHTML = `<h3 class="cards-h" tabindex="-1" data-cards-h>${esc(hotspotLabel(e.result.hotspots.length))} in <span class="mono">${esc(e.name)}</span></h3>` + hotspotCardsMarkup(e);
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
    const provider = t.closest<HTMLElement>('[data-provider]');
    if (provider) {
      // Keep the scan (sanitized workflows) in this tab while the visitor is at the provider; the page removes it on return.
      try { sessionStorage.setItem(PENDING_KEY, packPending(this.entries)); } catch { /* storage full or blocked: the scan can be run again */ }
      return;
    }
    const act = t.closest<HTMLElement>('[data-act]')?.dataset.act;
    if (act === 'retry-save') void this.syncSaved();
    else if (act === 'code-back') {
      this.mail = 'email';
      this.codeNotice = '';
      this.resend = RESEND_IDLE;
      this.syncResendTimer();
      this.renderResult();
      this.querySelector<HTMLInputElement>('input[type=email]')?.focus();
    } else if (act === 'code-new' || act === 'code-resend') this.resendCode();
    else if (act === 'pick') this.openPicker();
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
    this.savedKeys.clear();
    this.mail = 'email';
    this.marketing = false;
    this.codeNotice = '';
    this.resend = RESEND_IDLE;
    this.syncResendTimer();
    this.saveFailed = false;
    this.sel = 0;
    this.zoom = 1;
    this.querySelector<HTMLElement>('[data-view=result]')!.innerHTML = '';
    this.dispatch({ type: 'reset' });
  }

  private async onSubmit(ev: SubmitEvent): Promise<void> {
    const form = ev.target as HTMLFormElement;
    ev.preventDefault();
    if (form.dataset.form === 'code') return void this.submitCode();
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
    if (!touch) {
      // The report step: a code goes to the address; nothing about the workflows is sent yet.
      this.lastEmail = email;
      const problem = await this.sendCode(email, false);
      this.sending = false;
      button.disabled = false;
      form.removeAttribute('aria-busy');
      if (problem) fail(problem);
      return;
    }
    const res = await submitScanLead(email, null, PAGE());
    this.sending = false;
    button.disabled = false;
    form.removeAttribute('aria-busy');
    if (res === 'invalid') return fail(SEND_INVALID);
    if (res !== 'ok') return fail(SEND_FAILED);
    form.hidden = true;
    this.querySelector<HTMLElement>('[data-touch-open]')!.hidden = true;
    const ok = this.querySelector<HTMLElement>('[data-touch-ok]')!;
    ok.textContent = 'Thanks. We’ll email you the link.';
    ok.hidden = false;
  }

  /**
   * Asks for a code. On success the field turns into the code step (or a fresh code step, `again`) and the resend wait
   * starts from the API's `resendAfter`; otherwise returns the line to show. A refused resend (429) shows its wait on the
   * code step, as the sign-in page does. Nothing here touches the tips-and-offers box.
   */
  private async sendCode(email: string, again: boolean): Promise<string | null> {
    let resendAfter: number;
    if (again) this.sending = true;
    try {
      ({ resendAfter } = await requestCode(email));
    } catch (err) {
      if (again) this.sending = false;
      const e = err instanceof ApiError ? err : null;
      const kind: Notice['kind'] = e?.code === 'too_many' || e?.code === 'bad_email' || e?.code === 'mail_failed' ? e.code : 'network';
      if (kind === 'bad_email') return EMAIL_INVALID;
      const line = noticeCopy({ kind }, Math.ceil(e?.retryAfter ?? 30));
      if (again) {
        // Painted in place, not redrawn: typed digits stay, and focus goes to the first empty box (the button that was
        // pressed is hidden during the wait).
        if (kind === 'too_many') {
          this.codeNotice = '';
          this.resend = resendRefused(e?.retryAfter);
        } else this.codeNotice = line;
        this.paintResend();
        this.syncResendTimer();
        const digits = [...this.querySelectorAll<HTMLInputElement>('[data-digit]')];
        // The boxes are not redrawn here, so a wrong code's aria-invalid would outlive its message: it goes with it. The
        // notice now is the send's own (too many, or not sent), never the wrong-code one.
        digits.forEach((d) => d.removeAttribute('aria-invalid'));
        (digits.find((d) => !d.value) ?? digits[digits.length - 1])?.focus();
      }
      return line;
    }
    if (again) this.sending = false;
    this.mail = 'code';
    this.codeNotice = '';
    this.resend = resendSent(resendAfter);
    this.renderResult();
    this.wireCode(true);
    return null;
  }

  private async submitCode(): Promise<void> {
    if (this.sending) return;
    const digits = [...this.querySelectorAll<HTMLInputElement>('[data-digit]')];
    const code = codeValue(digits);
    if (code.length !== 6) return void digits[Math.max(0, code.length)]?.focus();
    this.sending = true;
    const cta = this.querySelector<HTMLButtonElement>('[data-code-cta]');
    if (cta) { cta.disabled = true; cta.setAttribute('aria-busy', 'true'); }
    digits.forEach((d) => (d.disabled = true));
    let user: SessionUser | null = null;
    let problem = '';
    try {
      user = (await verifyCode(this.lastEmail, code, this.marketing)).user;
    } catch (err) {
      const c = err instanceof ApiError ? err.code : 'network';
      problem = c === 'wrong_code' ? AUTH_COPY.wrong : c === 'expired' ? AUTH_COPY.expired : noticeCopy({ kind: 'network' }, 0);
    }
    this.sending = false;
    if (!user) {
      this.codeNotice = problem;
      this.renderResult();
      // A wrong or expired code starts again from an empty row.
      const fresh = [...this.querySelectorAll<HTMLInputElement>('[data-digit]')];
      clearCode(fresh, true);
      return;
    }
    this.user = user;
    await this.syncSaved();
  }

  /**
   * The visitor is signed in (a live session, or the code just confirmed): save every row that is not saved yet, however
   * it got here (new, a newer export replacing a row, dropped while a save was running, a calm result). Rows with hotspots
   * open. A file added during a save is picked up by the next round of the loop.
   */
  private async syncSaved(): Promise<void> {
    if (this.saving || !this.user) return;
    this.saving = true;
    this.saveFailed = false;
    this.saveError = '';
    let hotspotsOpened = false;
    try {
      for (;;) {
        const todo = this.entries.filter((e) => !this.savedKeys.has(e.key));
        if (!todo.length) break;
        const covered = this.entries.length;
        const withHotspots = todo.some((e) => e.result.hotspots.length > 0);
        if (withHotspots) {
          // The lead summary (counts, sizes, rule ids) goes to HubSpot now, not before. Its answer holds nothing up.
          this.lastEmail = this.user.email;
          void submitScanLead(this.user.email, leadSummary(this.entries.map((e) => ({ name: e.name, result: e.result }))), PAGE()).catch(() => {});
        }
        try {
          await this.factsReady;
          await saveWorkflows(saveItems(todo), this.currency(), 'scan');
        } catch (err) {
          this.saveFailed = true;
          this.saveError = err instanceof ApiError ? err.code : '';
          break;
        }
        todo.forEach((e) => this.savedKeys.add(e.key));
        this.unlockedUpTo = Math.max(this.unlockedUpTo, covered);
        this.mail = 'email';
        hotspotsOpened ||= withHotspots;
      }
    } finally {
      this.saving = false;
    }
    if (this.state.phase !== 'result') return;
    const hasMail = this.entries.some((e) => e.result.hotspots.length > 0);
    if (!hasMail) return;
    this.renderResult();
    if (this.saveFailed || !hotspotsOpened) return;
    const h = this.querySelector<HTMLElement>('[data-cards-h]') ?? this.querySelector<HTMLElement>('.mail-ok');
    h?.setAttribute('tabindex', '-1');
    h?.focus();
  }

  private userLookup: Promise<void> | undefined;
  /** One session lookup per page, shared by every caller (the first file pick starts it; later calls wait for it). */
  private loadUser(): Promise<void> {
    this.userLookup ??= (async () => {
      const timeout = new Promise<null>((r) => setTimeout(() => r(null), SESSION_WAIT_MS)); // timer-ok: one-shot cap on the session lookup
      this.user = await Promise.race([me().catch(() => null), timeout]);
      if (this.user && this.state.phase === 'scanning') this.setText('[data-scan-note]', SAVED_COPY);
    })();
    return this.userLookup;
  }

  /** Back from Google or Microsoft: the scan kept in sessionStorage opens as a result; signed in, it is saved and the report opens. */
  private async restorePending(): Promise<void> {
    const q = new URLSearchParams(location.search);
    if (q.get('scan') !== 'report') return;
    let text: string | null = null;
    try {
      text = sessionStorage.getItem(PENDING_KEY);
      sessionStorage.removeItem(PENDING_KEY);
    } catch { /* blocked: nothing to restore */ }
    history.replaceState(null, '', location.pathname + location.hash);
    const rows = unpackPending(text, SETTINGS.sizeLimits);
    if (!rows) return;
    this.entries = rows;
    rows.forEach((e) => this.seen.add(e.key));
    this.lastFiles = [];
    this.dispatch({ type: 'start' });
    await this.loadUser();
    this.dispatch({ type: 'done', rows: rows.length, failed: 0 });
    this.renderResult();
    this.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth' });
    if (this.user) await this.syncSaved();
  }

  private setText(sel: string, text: string): void {
    const el = this.querySelector<HTMLElement>(sel);
    if (el && el.textContent !== text) el.textContent = text;
  }
}

if (!customElements.get('scan-block')) customElements.define('scan-block', ScanBlock);
