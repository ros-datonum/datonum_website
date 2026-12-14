// The inputs dialog (board Portal-Dialogs #1): "Upload inputs" on the Orders page. The visitor picks files (.json, .csv, .txt);
// each one is read here to show its item count and a warning when it looks like it holds email addresses or phone numbers
// (a hint, never a block). "Send N inputs" stays disabled until the consent box is ticked. Sending posts one file per request
// (POST /api/orders/:id/inputs, which needs the same box) and then POST /api/orders/:id/inputs/done with the ids sent. Fewer
// than 10 items is allowed, with the hint "10–20 needed". The page updates from the order's `files` stream event.
// "Pick from n8n" (Task 15): with FEATURES.n8n on, an order line synced from n8n and the connection up (one GET /api/n8n when
// the dialog opens), the dialog opens on that tab: the last 50 executions of the workflow (GET /api/n8n/executions, read once
// per workflow), 10–20 per workflow, each one input. Before anything is stored, "Check for personal data" reads the picked
// executions (POST /api/orders/:id/inputs/from-n8n/check, nothing stored) and shows, under each one, the upload's
// personal-data hint and whether it is over 8 MB (QA40); a changed selection needs a new check. Then the same consent box,
// and sending posts them (POST /api/orders/:id/inputs/from-n8n, one request per workflow), which reads them again and
// stores them; the API checks each execution belongs to the order.
// Pure copy and checks: src/lib/orderView.ts and src/lib/n8nView.ts. Every name goes through esc().
import { ApiError, checkN8nInputs, getN8n, inputsDone, listExecutions, sendN8nInputs, uploadOrderFile, type ExecutionItem, type N8nCheckItem } from '../lib/api';
import { iconSvg } from '../lib/icons';
import {
  INPUTS_COPY, INPUT_EXTS, UPLOAD_COPY, countItems, fileExt, inputsDialogView, maxUploadBytes, personalDataHints, personalDataWarning, uploadErrorText, uploadTooLarge,
  type InputExt, type OrderDetail,
} from '../lib/orderView';
import { PICK_COPY, dayTime, executionLabel, executionWarning, n8nErrorText, pickLimits, pickReady, pickTooLarge, recentExecutions, selectedLine, sendOutcomeAll } from '../lib/n8nView';
import { DEFAULT_SETTINGS } from '../lib/settings';

/** The upload cap (plan 4: the build's settings; Task 4 swaps in SITE_SETTINGS). The past-inputs range is the order's own (as sold). The API checks both again. */
const SETTINGS = DEFAULT_SETTINGS;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

type Picked = { key: number; file: File; name: string; items: number; warning: string | null; error: string | null };
type Line = { workflowId: string; name: string };

/** What the dialog shows for one picked file: its item count and warning, or why it can't be sent. */
export async function readPicked(file: File, key: number): Promise<Picked> {
  const base = { key, file, name: file.name, items: 0, warning: null, error: null };
  const ext = fileExt(file.name);
  if (!ext || !(INPUT_EXTS as readonly string[]).includes(ext)) return { ...base, error: UPLOAD_COPY.inputType };
  if (file.size > maxUploadBytes(SETTINGS)) return { ...base, error: uploadTooLarge(SETTINGS) };
  const text = await file.text();
  const items = countItems(ext as InputExt, text);
  if (items === null) return { ...base, error: UPLOAD_COPY.badJson };
  return { ...base, items, warning: personalDataWarning(personalDataHints(text)) };
}

class InputsDialog {
  private readonly el: HTMLDialogElement;
  private files: Picked[] = [];
  private agreed = false;
  private sending = false;
  private status = '';
  private statusErr = false;
  private seq = 0;
  private closed = false;
  /** Order lines synced from n8n; the pick tab exists once the connection is known to be up. */
  private readonly lines: Line[];
  private n8nUp = false;
  private tab: 'pick' | 'upload' = 'upload';
  private current = 0;
  private executions = new Map<string, ExecutionItem[] | 'loading' | 'error'>();
  private picks = new Map<string, Set<string>>();
  /** The last check per workflow: the selection it was for (sorted ids) and what it found. */
  private checks = new Map<string, { key: string; items: Map<string, N8nCheckItem> }>();
  private checking = false;
  private checkError: string | null = null;

  constructor(
    private readonly order: OrderDetail,
    private readonly opener: HTMLElement | null,
    private readonly onClosed: (() => void) | null = null,
    n8n = false,
  ) {
    this.lines = n8n ? order.lines.filter((l) => l.n8n && l.workflowId).map((l) => ({ workflowId: l.workflowId!, name: l.name })) : [];
    this.el = document.createElement('dialog');
    this.el.className = 'odlg idlg';
    this.el.setAttribute('aria-labelledby', 'idlg-h');
    this.el.addEventListener('click', (e) => this.onClick(e));
    this.el.addEventListener('change', (e) => this.onChange(e));
    this.el.addEventListener('keydown', (e) => this.onKey(e));
    this.el.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.send();
    });
    this.el.addEventListener('cancel', (e) => {
      if (this.sending) e.preventDefault();
    });
    this.el.addEventListener('close', () => {
      this.closed = true;
      this.el.remove();
      // The page may have redrawn the opener away (the order's `files` event): the page decides where focus goes (QA30).
      if (this.onClosed) this.onClosed();
      else this.opener?.focus();
    });
    document.body.append(this.el);
    this.render();
    this.el.showModal();
    this.el.querySelector<HTMLElement>('[data-i-pick]')?.focus();
    if (this.lines.length) void this.checkN8n();
  }

  /** One read of the connection when the dialog opens: the pick tab only with n8n connected. */
  private async checkN8n(): Promise<void> {
    try {
      this.n8nUp = (await getN8n()).connected;
    } catch {
      this.n8nUp = false;
    }
    if (this.closed || !this.n8nUp) return;
    this.tab = 'pick';
    this.render('tab-pick');
    void this.loadExecutions();
  }

  private line(): Line {
    return this.lines[this.current]!;
  }

  /** The current workflow's executions, read once per workflow while the dialog is open. */
  private async loadExecutions(): Promise<void> {
    const id = this.line().workflowId;
    const have = this.executions.get(id);
    if (have && have !== 'error') return;
    this.executions.set(id, 'loading');
    this.render();
    try {
      this.executions.set(id, await listExecutions(id));
    } catch {
      this.executions.set(id, 'error');
    }
    if (!this.closed) this.render();
  }

  private ready(): Picked[] {
    return this.files.filter((f) => !f.error);
  }

  private pickedCount(): number {
    let n = 0;
    for (const s of this.picks.values()) n += s.size;
    return n;
  }

  private picksOk(): boolean {
    return [...this.picks.values()].every((s) => pickReady(s.size, this.order));
  }

  private selectionKey(set: Set<string>): string {
    return [...set].sort().join(',');
  }

  /** The check of workflow `wid` when it matches the current selection, else null. */
  private checkOf(wid: string): Map<string, N8nCheckItem> | null {
    const set = this.picks.get(wid);
    const c = this.checks.get(wid);
    return set && c && c.key === this.selectionKey(set) ? c.items : null;
  }

  /** Every picked workflow is checked for its current selection, and nothing picked is over the size limit. */
  private picksChecked(): boolean {
    for (const [wid, set] of this.picks) {
      const items = this.checkOf(wid);
      if (!items || [...set].some((id) => items.get(id)?.tooLarge)) return false;
    }
    return true;
  }

  /** Reads the current workflow's picked executions; nothing is stored. */
  private async check(): Promise<void> {
    const wid = this.line().workflowId;
    const set = this.picks.get(wid);
    if (!set || !pickReady(set.size, this.order) || this.checking) return;
    this.checking = true;
    this.checkError = null;
    this.render('check');
    const key = this.selectionKey(set);
    try {
      const items = await checkN8nInputs(this.order.id, [...set]);
      this.checks.set(wid, { key, items: new Map(items.map((i) => [i.id, i])) });
    } catch (err) {
      this.checkError = err instanceof ApiError
        ? ['too_large', 'too_many', 'not_accepting_inputs'].includes(err.code) ? uploadErrorText(err.code, SETTINGS) : n8nErrorText(err.code, err.reason)
        : UPLOAD_COPY.failed;
    } finally {
      this.checking = false;
    }
    if (!this.closed) this.render('check');
  }

  private onClick(e: Event): void {
    const t = (e.target as HTMLElement).closest<HTMLElement>('[data-i-close],[data-i-pick],[data-i-remove],[data-i-tab],[data-i-retry],[data-i-check]');
    if (!t || this.sending) return;
    if (t.hasAttribute('data-i-check')) return void this.check();
    if (t.hasAttribute('data-i-tab')) {
      this.tab = t.getAttribute('data-i-tab') === 'pick' ? 'pick' : 'upload';
      this.render(`tab-${this.tab}`);
      if (this.tab === 'pick') void this.loadExecutions();
      return;
    }
    if (t.hasAttribute('data-i-retry')) {
      this.executions.delete(this.line().workflowId);
      return void this.loadExecutions();
    }
    if (t.hasAttribute('data-i-pick')) return this.el.querySelector<HTMLInputElement>('[data-i-file]')!.click();
    if (t.hasAttribute('data-i-remove')) {
      const key = Number(t.getAttribute('data-i-remove'));
      this.files = this.files.filter((f) => f.key !== key);
      this.render('pick');
      return;
    }
    this.el.close();
  }

  /** Left and right arrows move between the two tabs (WAI-ARIA tabs). */
  private onKey(e: KeyboardEvent): void {
    const t = e.target as HTMLElement;
    if (!t.hasAttribute('data-i-tab') || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
    e.preventDefault();
    this.tab = this.tab === 'pick' ? 'upload' : 'pick';
    this.render(`tab-${this.tab}`);
    if (this.tab === 'pick') void this.loadExecutions();
  }

  private onChange(e: Event): void {
    const t = e.target as HTMLInputElement | HTMLSelectElement;
    if (t.hasAttribute('data-i-agree')) {
      this.agreed = (t as HTMLInputElement).checked;
      return this.render('agree');
    }
    if (t.hasAttribute('data-i-workflow')) {
      this.current = Math.max(0, Math.min(this.lines.length - 1, Number(t.value)));
      this.render('workflow');
      return void this.loadExecutions();
    }
    if (t.hasAttribute('data-i-exec')) {
      const wid = this.line().workflowId;
      const set = this.picks.get(wid) ?? new Set<string>();
      const id = t.getAttribute('data-i-exec')!;
      if ((t as HTMLInputElement).checked && set.size < pickLimits(this.order).max) set.add(id);
      else set.delete(id);
      if (set.size) this.picks.set(wid, set);
      else this.picks.delete(wid);
      this.checkError = null;
      return this.render(`exec-${id}`);
    }
    if (t.hasAttribute('data-i-file')) {
      const input = t as HTMLInputElement;
      const picked = [...(input.files ?? [])];
      input.value = '';
      void this.add(picked);
    }
  }

  private async add(picked: File[]): Promise<void> {
    const read = await Promise.all(picked.map((f) => readPicked(f, ++this.seq)));
    if (this.closed) return;
    this.files = [...this.files, ...read];
    this.status = '';
    this.render('pick');
  }

  private async send(): Promise<void> {
    const todo = this.ready();
    const picks = [...this.picks.entries()].filter(([, s]) => s.size > 0);
    if (!this.agreed || (!todo.length && !picks.length) || !this.picksOk() || !this.picksChecked() || this.sending) return;
    this.sending = true;
    this.status = INPUTS_COPY.sending;
    this.statusErr = false;
    this.render();
    const sent: string[] = [];
    let failed: string | null = null;
    for (const f of todo) {
      try {
        const r = await uploadOrderFile(this.order.id, 'inputs', f.file);
        sent.push(r.id);
        this.files = this.files.filter((x) => x.key !== f.key);
      } catch (err) {
        const code = err instanceof ApiError ? err.code : 'server_error';
        failed = uploadErrorText(code, SETTINGS);
        if (code === 'too_large' || code === 'bad_file') f.error = failed;
        break;
      }
    }
    // The funnel event for what did arrive, even when a later file failed.
    if (sent.length) await inputsDone(this.order.id, sent).catch(() => undefined);
    // Every execution of a pick already on the order (a retry after a lost answer): nothing new, so not a success.
    let notice: string | null = null;
    const results: { files: readonly unknown[]; skipped: readonly string[] }[] = [];
    if (!failed) {
      for (const [wid, set] of picks) {
        try {
          const r = await sendN8nInputs(this.order.id, [...set]);
          this.picks.delete(wid);
          this.checks.delete(wid);
          results.push(r);
        } catch (err) {
          failed = err instanceof ApiError
            ? ['too_large', 'too_many', 'not_accepting_inputs'].includes(err.code) ? uploadErrorText(err.code, SETTINGS) : n8nErrorText(err.code, err.reason)
            : UPLOAD_COPY.failed;
          break;
        }
      }
    }
    if (!failed) notice = sendOutcomeAll({ uploaded: sent.length, picks: results });
    this.sending = false;
    if (this.closed) return;
    if (!failed && !notice) return this.el.close();
    this.status = failed ?? notice!;
    this.statusErr = !!failed;
    this.render();
  }

  private pickPanel(): string {
    const line = this.line();
    const list = this.executions.get(line.workflowId);
    const set = this.picks.get(line.workflowId) ?? new Set<string>();
    const full = set.size >= pickLimits(this.order).max;
    const select = this.lines.length > 1
      ? `<label class="idlg-wf">${esc(PICK_COPY.workflow)}<select class="inp" data-i-workflow data-focus-key="workflow"${this.sending ? ' disabled' : ''}>${
        this.lines.map((l, i) => `<option value="${i}"${i === this.current ? ' selected' : ''}>${esc(l.name)}</option>`).join('')}</select></label>`
      : '';
    let body: string;
    if (!list || list === 'loading') body = `<p class="odlg-hint">${esc(PICK_COPY.loading)}</p>`;
    else if (list === 'error') body = `<p class="idlg-err" role="alert">${esc(PICK_COPY.loadFailed)} <button type="button" class="linkbtn" data-i-retry data-focus-key="retry">Try again</button></p>`;
    else if (!list.length) body = `<p class="odlg-hint">${esc(PICK_COPY.none)}</p>`;
    else {
      const found = this.checkOf(line.workflowId);
      body = `<ul class="idlg-execs" data-testid="n8n-executions">${list.map((x) => {
        const on = set.has(x.id);
        const c = on ? found?.get(x.id) : undefined;
        const note = c ? (c.tooLarge ? pickTooLarge(SETTINGS) : executionWarning(c.hints)) : null;
        return `<li><label class="idlg-exec"><input type="checkbox" data-i-exec="${esc(x.id)}" data-focus-key="exec-${esc(x.id)}"${on ? ' checked' : ''}${(full && !on) || this.sending ? ' disabled' : ''}${note ? ` aria-describedby="idlg-w-${esc(x.id)}"` : ''}>
          <span class="mono">${esc(executionLabel(x.id))}</span><span class="idlg-when">${x.startedAt === null ? '' : esc(dayTime(x.startedAt))}</span></label>${
          note ? `<p class="idlg-warn idlg-exec-warn" id="idlg-w-${esc(x.id)}" data-testid="n8n-warning">${iconSvg('alert', 15, 1.6)}${esc(note)}</p>` : ''}</li>`;
      }).join('')}</ul>`;
      const ready = pickReady(set.size, this.order) && set.size > 0;
      const clean = found && [...set].every((id) => { const c = found.get(id); return c && !c.tooLarge && !c.hints.length; });
      body += this.checkError
        ? `<p class="idlg-err" role="alert">${esc(this.checkError)}</p>`
        : found ? (clean ? `<p class="odlg-hint" data-testid="n8n-checked">${esc(PICK_COPY.checkedClean)}</p>` : '')
        : ready ? `<div><button type="button" class="btn btnq" data-i-check data-focus-key="check"${this.checking || this.sending ? ' disabled' : ''}>${esc(this.checking ? PICK_COPY.checking : PICK_COPY.check)}</button></div>` : '';
    }
    return `<div class="idlg-n8n" role="tabpanel" id="idlg-panel-pick" aria-labelledby="idlg-tab-pick">
      ${select}
      <div class="idlg-execs-head"><span>${esc(recentExecutions(line.name))}</span><span data-testid="n8n-selected"><b>${set.size}</b> ${esc(selectedLine(set.size, this.order).replace(/^\d+ /, ''))}</span></div>
      ${body}
      <p class="odlg-hint">${esc(INPUTS_COPY.mix)}</p>
    </div>`;
  }

  /** Draws the dialog; focus goes back to the control `key` names (or the one that had it). */
  private render(key?: string): void {
    const had = (this.el.querySelector<HTMLElement>(':focus') ?? null)?.getAttribute('data-focus-key') ?? null;
    const counted = [...this.ready(), ...Array.from({ length: this.pickedCount() }, () => ({ items: 1 }))];
    const v = inputsDialogView(this.order, counted);
    const canSend = this.agreed && counted.length > 0 && this.picksOk() && this.picksChecked() && !this.sending;
    const list = this.files.map((f) => `<li class="idlg-file" data-testid="input-file">
        <span class="idlg-ico">${iconSvg('file', 18, 1.5)}</span>
        <span class="idlg-main"><span class="mono idlg-name">${esc(f.name)}</span>
          ${f.error ? `<span class="idlg-err" role="alert">${esc(f.error)}</span>` : `<span class="idlg-meta">${f.items} ${f.items === 1 ? 'item' : 'items'}</span>`}
          ${f.warning ? `<span class="idlg-warn" data-testid="input-warning">${iconSvg('alert', 15, 1.6)}${esc(f.warning)}</span>` : ''}</span>
        <button type="button" class="linkbtn" data-i-remove="${f.key}" data-focus-key="remove-${f.key}"${this.sending ? ' disabled' : ''}>${esc(INPUTS_COPY.remove)}<span class="sr"> ${esc(f.name)}</span></button>
      </li>`).join('');
    const tabs = this.n8nUp && this.lines.length
      ? `<div class="idlg-tabs" role="tablist" aria-label="${esc(PICK_COPY.pickTab)}">${(['pick', 'upload'] as const).map((t) =>
        `<button type="button" role="tab" id="idlg-tab-${t}" aria-controls="idlg-panel-${t}" aria-selected="${this.tab === t}" tabindex="${this.tab === t ? 0 : -1}" class="btn idlg-tab" data-i-tab="${t}" data-focus-key="tab-${t}"${this.sending ? ' disabled' : ''}>${esc(t === 'pick' ? PICK_COPY.pickTab : PICK_COPY.uploadTab)}</button>`).join('')}</div>`
      : '';
    const uploadPanel = `<div class="idlg-pick"${tabs ? ' role="tabpanel" id="idlg-panel-upload" aria-labelledby="idlg-tab-upload"' : ''}>
        <button type="button" class="btn btnq" data-i-pick data-focus-key="pick"${this.sending ? ' disabled' : ''}>${iconSvg('upload', 18, 1.5)}${esc(INPUTS_COPY.uploadFiles)}</button>
        <p class="odlg-hint">${esc(v.mix)}</p>
      </div>`;
    const panel = tabs && this.tab === 'pick' ? this.pickPanel() : uploadPanel;
    const filesBlock = list ? `${tabs && this.tab === 'pick' ? `<p class="idlg-or">${esc(INPUTS_COPY.uploaded)}</p>` : ''}<ul class="idlg-files">${list}</ul>` : '';
    this.el.innerHTML = `<form class="odlg-in" novalidate>
      <div class="odlg-head"><div><h2 id="idlg-h">${esc(v.title)}</h2><p class="odlg-sub">${esc(v.sub)}</p></div>
        <button type="button" class="odlg-x" data-i-close data-focus-key="close" aria-label="${esc(INPUTS_COPY.close)}">${iconSvg('close', 18, 1.6)}</button></div>
      ${tabs}
      ${panel}
      <input type="file" multiple accept=".json,.csv,.txt" data-i-file hidden>
      ${filesBlock}
      <label class="odlg-agree"><input type="checkbox" data-i-agree data-focus-key="agree"${this.agreed ? ' checked' : ''}${this.sending ? ' disabled' : ''}>
        <span>${esc(v.consent)} <a href="/dpa" class="lnk" target="_blank" rel="noopener">${esc(INPUTS_COPY.dataTerms)}</a></span></label>
      <p class="odlg-status${this.statusErr ? ' err' : ''}" role="status" aria-live="polite" data-i-status>${esc(this.status)}</p>
      <div class="odlg-foot"><span class="odlg-inv mono" data-i-ready>${esc(v.ready)}</span>
        <div class="acts"><button type="button" class="btn ghost" data-i-close data-focus-key="cancel"${this.sending ? ' disabled' : ''}>${esc(INPUTS_COPY.cancel)}</button>
        <button type="submit" class="btn bp" data-i-send data-focus-key="send"${canSend ? '' : ' disabled'}>${esc(v.send)}</button></div></div>
    </form>`;
    const want = key ?? had;
    const again = want ? this.el.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(want)}"]:not([disabled])`) : null;
    (again ?? this.el.querySelector<HTMLElement>('[data-i-tab][aria-selected="true"]:not([disabled]), [data-i-pick]:not([disabled])') ?? this.el.querySelector<HTMLElement>('[data-i-close]'))?.focus();
  }
}

/**
 * Opens the inputs dialog for `order`. When it closes, `onClosed` places focus (else focus returns to `opener`). `n8n`: the
 * n8n feature is on (the dialog then offers "Pick from n8n" for lines synced from n8n while the connection is up).
 */
export function openInputsDialog(order: OrderDetail, opener: HTMLElement | null = null, onClosed: (() => void) | null = null, o: { n8n?: boolean } = {}): void {
  if (document.querySelector('dialog.idlg')) return;
  new InputsDialog(order, opener, onClosed, o.n8n === true);
}
