// The inputs dialog (board Portal-Dialogs #1): "Upload inputs" on the Orders page. The visitor picks files (.json, .csv, .txt);
// each one is read here to show its item count and a warning when it looks like it holds email addresses or phone numbers
// (a hint, never a block). "Send N inputs" stays disabled until the consent box is ticked. Sending posts one file per request
// (POST /api/orders/:id/inputs, which needs the same box) and then POST /api/orders/:id/inputs/done with the ids sent. Fewer
// than 10 items is allowed, with the hint "10–20 needed". The page updates from the order's `files` stream event.
// "Pick from n8n" comes with the n8n connection (Task 15). Pure copy and checks: src/lib/orderView.ts. Every name goes through esc().
import { ApiError, inputsDone, uploadOrderFile } from '../lib/api';
import { iconSvg } from '../lib/icons';
import {
  INPUTS_COPY, INPUT_EXTS, MAX_UPLOAD_BYTES, UPLOAD_COPY, countItems, fileExt, inputsDialogView, personalDataHints, personalDataWarning, uploadErrorText,
  type InputExt, type OrderDetail,
} from '../lib/orderView';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

type Picked = { key: number; file: File; name: string; items: number; warning: string | null; error: string | null };

/** What the dialog shows for one picked file: its item count and warning, or why it can't be sent. */
export async function readPicked(file: File, key: number): Promise<Picked> {
  const base = { key, file, name: file.name, items: 0, warning: null, error: null };
  const ext = fileExt(file.name);
  if (!ext || !(INPUT_EXTS as readonly string[]).includes(ext)) return { ...base, error: UPLOAD_COPY.inputType };
  if (file.size > MAX_UPLOAD_BYTES) return { ...base, error: UPLOAD_COPY.tooLarge };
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

  constructor(
    private readonly order: OrderDetail,
    private readonly opener: HTMLElement | null,
    private readonly onClosed: (() => void) | null = null,
  ) {
    this.el = document.createElement('dialog');
    this.el.className = 'odlg idlg';
    this.el.setAttribute('aria-labelledby', 'idlg-h');
    this.el.addEventListener('click', (e) => this.onClick(e));
    this.el.addEventListener('change', (e) => this.onChange(e));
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
  }

  private ready(): Picked[] {
    return this.files.filter((f) => !f.error);
  }

  private onClick(e: Event): void {
    const t = (e.target as HTMLElement).closest<HTMLElement>('[data-i-close],[data-i-pick],[data-i-remove]');
    if (!t || this.sending) return;
    if (t.hasAttribute('data-i-pick')) return this.el.querySelector<HTMLInputElement>('[data-i-file]')!.click();
    if (t.hasAttribute('data-i-remove')) {
      const key = Number(t.getAttribute('data-i-remove'));
      this.files = this.files.filter((f) => f.key !== key);
      this.render('pick');
      return;
    }
    this.el.close();
  }

  private onChange(e: Event): void {
    const t = e.target as HTMLInputElement;
    if (t.hasAttribute('data-i-agree')) {
      this.agreed = t.checked;
      return this.render('agree');
    }
    if (t.hasAttribute('data-i-file')) {
      const picked = [...(t.files ?? [])];
      t.value = '';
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
    if (!this.agreed || !todo.length || this.sending) return;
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
        failed = uploadErrorText(code);
        if (code === 'too_large' || code === 'bad_file') f.error = failed;
        break;
      }
    }
    // The funnel event for what did arrive, even when a later file failed.
    if (sent.length) await inputsDone(this.order.id, sent).catch(() => undefined);
    this.sending = false;
    if (this.closed) return;
    if (!failed) return this.el.close();
    this.status = failed;
    this.statusErr = true;
    this.render();
  }

  /** Draws the dialog; focus goes back to the control `key` names (or the one that had it). */
  private render(key?: string): void {
    const had = (this.el.querySelector<HTMLElement>(':focus') ?? null)?.getAttribute('data-focus-key') ?? null;
    const v = inputsDialogView(this.order, this.ready());
    const canSend = this.agreed && this.ready().length > 0 && !this.sending;
    const list = this.files.map((f) => `<li class="idlg-file" data-testid="input-file">
        <span class="idlg-ico">${iconSvg('file', 18, 1.5)}</span>
        <span class="idlg-main"><span class="mono idlg-name">${esc(f.name)}</span>
          ${f.error ? `<span class="idlg-err" role="alert">${esc(f.error)}</span>` : `<span class="idlg-meta">${f.items} ${f.items === 1 ? 'item' : 'items'}</span>`}
          ${f.warning ? `<span class="idlg-warn" data-testid="input-warning">${iconSvg('alert', 15, 1.6)}${esc(f.warning)}</span>` : ''}</span>
        <button type="button" class="linkbtn" data-i-remove="${f.key}" data-focus-key="remove-${f.key}"${this.sending ? ' disabled' : ''}>${esc(INPUTS_COPY.remove)}<span class="sr"> ${esc(f.name)}</span></button>
      </li>`).join('');
    this.el.innerHTML = `<form class="odlg-in" novalidate>
      <div class="odlg-head"><div><h2 id="idlg-h">${esc(v.title)}</h2><p class="odlg-sub">${esc(v.sub)}</p></div>
        <button type="button" class="odlg-x" data-i-close data-focus-key="close" aria-label="${esc(INPUTS_COPY.close)}">${iconSvg('close', 18, 1.6)}</button></div>
      <div class="idlg-pick">
        <button type="button" class="btn btnq" data-i-pick data-focus-key="pick"${this.sending ? ' disabled' : ''}>${iconSvg('upload', 18, 1.5)}${esc(INPUTS_COPY.uploadFiles)}</button>
        <input type="file" multiple accept=".json,.csv,.txt" data-i-file hidden>
        <p class="odlg-hint">${esc(v.mix)}</p>
      </div>
      ${list ? `<ul class="idlg-files">${list}</ul>` : ''}
      <label class="odlg-agree"><input type="checkbox" data-i-agree data-focus-key="agree"${this.agreed ? ' checked' : ''}${this.sending ? ' disabled' : ''}>
        <span>${esc(v.consent)} <a href="/dpa" class="lnk" target="_blank" rel="noopener">${esc(INPUTS_COPY.dataTerms)}</a></span></label>
      <p class="odlg-status${this.statusErr ? ' err' : ''}" role="status" aria-live="polite" data-i-status>${esc(this.status)}</p>
      <div class="odlg-foot"><span class="odlg-inv mono" data-i-ready>${esc(v.ready)}</span>
        <div class="acts"><button type="button" class="btn ghost" data-i-close data-focus-key="cancel"${this.sending ? ' disabled' : ''}>${esc(INPUTS_COPY.cancel)}</button>
        <button type="submit" class="btn bp" data-i-send data-focus-key="send"${canSend ? '' : ' disabled'}>${esc(v.send)}</button></div></div>
    </form>`;
    const want = key ?? had;
    const again = want ? this.el.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(want)}"]:not([disabled])`) : null;
    (again ?? this.el.querySelector<HTMLElement>('[data-i-pick]:not([disabled])') ?? this.el.querySelector<HTMLElement>('[data-i-close]'))?.focus();
  }
}

/** Opens the inputs dialog for `order`. When it closes, `onClosed` places focus (else focus returns to `opener`). */
export function openInputsDialog(order: OrderDetail, opener: HTMLElement | null = null, onClosed: (() => void) | null = null): void {
  if (document.querySelector('dialog.idlg')) return;
  new InputsDialog(order, opener, onClosed);
}
