// <custom-request>: the custom-size request form (board Custom-Request).
// Files picked or dropped here are scanned in the browser with the same scanner as the homepage;
// only leadSummary() (counts, sizes, rule ids) is sent with the fields, never files, names or prompts.
import { parseWorkflowFiles, MAX_FILE_BYTES, type ParsedFile } from '../lib/scanner/parse';
import { leadSummary } from '../lib/scanner/summary';
import { me, sendEvent } from '../lib/api';
import { submitCustomRequest } from '../lib/hubspot';
import { iconSvg } from '../lib/icons';
import { applyCollected, collect, fileLine, type Entry, type FileStatus } from '../lib/scanView';

const NAME_MISSING = 'Enter your name.';
const EMAIL_INVALID = 'Enter your work email, for example you@company.com.';
const SEND_FAILED = 'We couldn’t send that. Check the details and try again.';
const looksLikeEmail = (e: string) => /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(e);

class CustomRequest extends HTMLElement {
  private seen = new Set<string>();
  private entries: Entry[] = [];
  private statuses: FileStatus[] = [];
  private sending = false;
  /** The file scan in progress (scans run one after another); submit waits for it. */
  private scanning: Promise<void> = Promise.resolve();
  private form!: HTMLFormElement;
  private input!: HTMLInputElement;

  connectedCallback(): void {
    this.form = this.querySelector('form')!;
    this.input = this.querySelector<HTMLInputElement>('input[type=file]')!;
    const zone = this.querySelector<HTMLElement>('[data-drop]')!;
    const pick = this.querySelector<HTMLButtonElement>('[data-pick]')!;

    pick.addEventListener('click', () => this.input.click());
    zone.addEventListener('click', (e) => {
      if (e.target === zone || (e.target as HTMLElement).closest('[data-drop-text]')) this.input.click();
    });
    this.input.addEventListener('change', () => {
      const files = [...(this.input.files ?? [])];
      this.input.value = '';
      void this.scanFiles(files);
    });
    zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.dataset.over = ''; });
    zone.addEventListener('dragleave', () => delete zone.dataset.over);
    zone.addEventListener('drop', (e) => {
      e.preventDefault();
      delete zone.dataset.over;
      void this.scanFiles([...(e.dataTransfer?.files ?? [])]);
    });
    this.form.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.submit();
    });
  }

  private el<T extends HTMLElement>(sel: string): T {
    return this.querySelector<T>(sel)!;
  }
  private value(name: string): string {
    return (this.form.elements.namedItem(name) as HTMLInputElement | HTMLTextAreaElement).value.trim();
  }

  private scanFiles(files: File[]): Promise<void> {
    if (!files.length) return this.scanning;
    this.scanning = this.scanning.then(() => this.scan(files)).catch(() => {});
    return this.scanning;
  }

  private async scan(files: File[]): Promise<void> {
    const list = this.el('[data-files]');
    list.setAttribute('aria-busy', 'true');
    let statuses: FileStatus[];
    try {
      const parsed: ParsedFile[] = [];
      for (const f of files) {
        const text = f.size > MAX_FILE_BYTES ? '' : await f.text().catch(() => '');
        parsed.push(parseWorkflowFiles([{ name: f.name, text, bytes: f.size }])[0]);
      }
      const out = collect(parsed, this.seen, this.entries, { keepRaw: false });
      // An edited re-export (same n8n id) replaces the earlier workflow: its earlier file line goes
      // when the new batch lists that file again or no workflow of it is left.
      const oldFiles = new Set(out.replaced.map((r) => this.entries[r.index].file));
      this.entries = applyCollected(this.entries, out);
      statuses = out.files;
      this.statuses = this.statuses.filter((s) => s.error || s.duplicate || !oldFiles.has(s.name) ||
        (!statuses.some((n) => n.name === s.name) && this.entries.some((e) => e.file === s.name)));
    } catch {
      statuses = files.map((f) => ({ name: f.name, error: 'not-workflow' as const, workflows: 0, hotspots: 0, size: null, kind: null }));
    }
    this.statuses.push(...statuses);
    this.renderFiles();
    list.removeAttribute('aria-busy');
  }

  private renderFiles(): void {
    const list = this.el<HTMLUListElement>('[data-files]');
    list.replaceChildren();
    list.hidden = this.statuses.length === 0;
    for (const s of this.statuses) {
      const li = document.createElement('li');
      li.setAttribute('data-testid', 'custom-file');
      if (s.error) li.className = 'bad';
      const name = document.createElement('span');
      name.className = 'mono fname';
      name.textContent = s.name;
      const note = document.createElement('span');
      note.className = 'fnote';
      if (s.error || s.duplicate) note.textContent = fileLine(s);
      else {
        const ai = this.entries.filter((e) => e.file === s.name).reduce((n, e) => n + e.result.sizePoints, 0);
        note.textContent = `${ai} AI ${ai === 1 ? 'node' : 'nodes'}`;
      }
      li.insertAdjacentHTML('afterbegin', iconSvg('file', 18));
      li.append(name, note);
      list.append(li);
    }
  }

  private fieldError(id: string, msg: string | null): void {
    const input = this.el<HTMLInputElement>(`#${id}`);
    const err = this.el<HTMLElement>(`#${id}-err`);
    err.hidden = msg === null;
    err.textContent = msg ?? '';
    if (msg === null) input.removeAttribute('aria-invalid');
    else input.setAttribute('aria-invalid', 'true');
  }

  private async submit(): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    const btn = this.el<HTMLButtonElement>('[data-send]');
    btn.disabled = true;
    try {
      // A file still being read is part of the request: wait for its summary.
      await this.scanning;
      await this.send();
    } finally {
      this.sending = false;
      btn.disabled = false;
    }
  }

  private async send(): Promise<void> {
    const name = this.value('name');
    const email = this.value('email');
    this.fieldError('cr-name', name ? null : NAME_MISSING);
    this.fieldError('cr-email', looksLikeEmail(email) ? null : EMAIL_INVALID);
    const bad = !name ? 'cr-name' : !looksLikeEmail(email) ? 'cr-email' : null;
    const sendErr = this.el<HTMLElement>('[data-send-err]');
    sendErr.hidden = true;
    if (bad) {
      this.el<HTMLInputElement>(`#${bad}`).focus();
      return;
    }
    const result = await submitCustomRequest(
      {
        name, email,
        company: this.value('company'),
        workflows: this.value('workflows'),
        largestAiNodes: this.value('largest'),
        message: this.value('message'),
      },
      this.entries.length ? leadSummary(this.entries) : null,
    );
    if (result === 'ok') {
      // R20: the funnel event only for a signed-in visitor; an anonymous request is counted in HubSpot. Best effort, nobody waits.
      void me().then((user) => (user ? sendEvent('custom_quote_requested') : undefined)).catch(() => undefined);
      this.form.hidden = true;
      const ok = this.el<HTMLElement>('[data-ok]');
      ok.hidden = false;
      ok.focus();
    } else {
      sendErr.textContent = SEND_FAILED;
      sendErr.hidden = false;
    }
  }
}

if (!customElements.get('custom-request')) customElements.define('custom-request', CustomRequest);
