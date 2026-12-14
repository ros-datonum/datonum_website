// <admin-settings>: the back office Settings page (board Backoffice, "settings", without the Volume discount block). Prices by size
// (an empty EUR or GBP price for any size = that currency not offered at all), size limits, delivery days, the guarantee, input limits and the lead email (sender, subject,
// text with a preview of example values). Above the form: the live version and who saved it, and the site update that Save starts
// (with "Try again" when GitHub refused). The form is checked with the API's own rules (checkForm) before a Save and the server's
// field errors are shown under the fields. Loads on the shell's first live signal; an `admin` `settings` event (another tab's
// save, or the site update's outcome) reads it again, and replaces the form only when it has no unsaved edits, else offers
// "Reload". Nothing runs on a timer. View logic: src/lib/adminSettingsView.ts.
import { AdminApiError, getAdminSettings, retrySiteUpdate, saveAdminSettings, type AdminSettingsAnswer } from '../lib/adminApi';
import {
  checkForm, deployView, fieldsOfSlot, formDirty, formFromSettings, previewEmail, slotOf, TERMS_NOTICE, VARIABLE_HELP, versionLine, type DeployInfo,
  type SettingsForm,
} from '../lib/adminSettingsView';
import { adminErrorText } from '../lib/adminView';
import { onLive } from '../lib/live';
import { SIZES, termsChanged, type SettingsInput } from '../lib/settings';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const slotMsg = (slot: string) => `<p class="ast-msg" data-msg="${slot}" id="ast-msg-${slot}" hidden></p>`;
/** A whole-number box; `describedBy`: the id of a hint that explains it. */
const numBox = (key: string, label: string, placeholder = '', describedBy = '') =>
  `<input class="inp mono" inputmode="numeric" autocomplete="off" data-key="${key}" aria-label="${esc(label)}"${placeholder ? ` placeholder="${esc(placeholder)}"` : ''}${describedBy ? ` aria-describedby="${describedBy}" data-hint="${describedBy}"` : ''}>`;
/** A box with its small caption and the place for its error. */
const cell = (key: string, caption: string, label: string, placeholder = '', describedBy = '') =>
  `<div class="ast-f"><span class="ast-lab" aria-hidden="true">${caption}</span>${numBox(key, label, placeholder, describedBy)}${slotMsg(slotOf(key))}</div>`;
/** A box's description: its error message (when shown) and its standing hint (`data-hint`), if it has one. */
function describe(el: HTMLElement, errorId: string | null): void {
  const ids = [errorId, el.dataset.hint].filter(Boolean).join(' ');
  if (ids) el.setAttribute('aria-describedby', ids);
  else el.removeAttribute('aria-describedby');
}
/** Under the EUR and GBP prices: an empty price for one size withdraws that currency for every size (Minor 9). */
const CURRENCY_HINT = 'Leave empty to stop offering this currency. An empty price for any size turns the currency off everywhere.';
const section = (title: string, hint: string, body: string) =>
  `<section class="ast-sec"><div class="ast-sechead"><h2>${title}</h2>${hint ? `<p>${hint}</p>` : ''}</div><div class="ast-body">${body}</div></section>`;

function formHtml(): string {
  const prices = SIZES.map((z) => `<div class="ast-row"><span class="ast-z">${z}</span><div class="ast-cells">
    ${cell(`prices.${z}.USD`, 'USD', `${z} price in USD`)}
    ${cell(`prices.${z}.EUR`, 'EUR', `${z} price in EUR`, 'Not offered', 'ast-currency-hint')}
    ${cell(`prices.${z}.GBP`, 'GBP', `${z} price in GBP`, 'Not offered', 'ast-currency-hint')}</div></div>`).join('')
    + `<p class="ast-meta" id="ast-currency-hint" data-testid="currency-hint">${esc(CURRENCY_HINT)}</p>`;
  const limits = `<div class="ast-row"><span class="ast-z" aria-hidden="true">AI nodes</span><div class="ast-f ast-f-wide"><div class="ast-cells">
    ${SIZES.map((z) => `<div class="ast-f"><span class="ast-lab" aria-hidden="true">${z} up to</span>${numBox(`sizeLimits.${z}`, `${z}: most AI nodes`)}</div>`).join('')}</div>
    ${slotMsg('sizeLimits')}<p class="ast-meta" data-ranges></p></div></div>
    <div class="ast-row"><span class="ast-z" aria-hidden="true">Workflows</span>${cell('sizeLimits.workflows', 'Most per order', 'Most workflows per order before a custom quote')}</div>`;
  const delivery = SIZES.map((z) => `<div class="ast-row"><span class="ast-z">${z}</span><div class="ast-f ast-f-wide"><div class="ast-range">
    ${numBox(`delivery.${z}.min`, `${z} delivery: fewest working days`)}<span class="ast-sep">to</span>${numBox(`delivery.${z}.max`, `${z} delivery: most working days`)}<span class="ast-unit">working days</span></div>
    ${slotMsg(`delivery.${z}`)}</div></div>`).join('');
  const spend = SIZES.map((z) => cell(`guarantee.minSpend.${z}`, z, `${z}: minimum monthly model spend in US dollars`, 'No guarantee')).join('');
  const guarantee = `<div class="ast-row"><span class="ast-z" aria-hidden="true">Days</span><div class="ast-f ast-f-wide"><div class="ast-range">${numBox('guarantee.days', 'Guarantee days to pay back the price')}<span class="ast-unit">days to pay back the price</span></div>${slotMsg('guarantee.days')}</div></div>
    <div class="ast-row"><span class="ast-z" aria-hidden="true">Minimum spend</span><div class="ast-f ast-f-wide"><div class="ast-cells">${spend}</div>
    <p class="ast-meta">US$ minimum monthly model spend. The same amount counts in EUR or GBP. Empty means no guarantee on that size.</p></div></div>`;
  const inputs = `<div class="ast-row"><span class="ast-z" aria-hidden="true">Past inputs</span><div class="ast-cells">
    ${cell('inputs.min', 'Fewest', 'Fewest past inputs per workflow')}${cell('inputs.max', 'Most', 'Most past inputs per workflow')}</div></div>
    <div class="ast-row"><span class="ast-z" aria-hidden="true">Upload</span>${cell('inputs.maxFileMb', 'MB per file', 'Most MB per uploaded file, 1 to 8')}</div>`;
  const text = (key: string, label: string, type = 'text', max = 150) =>
    `<label class="ast-field"><span>${label}</span><input class="inp" type="${type}" autocomplete="off" maxlength="${max}" data-key="${key}">${slotMsg(key)}</label>`;
  const emails = `<div class="ast-two">${text('marketing.senderName', 'Sender name', 'text', 60)}${text('marketing.senderEmail', 'Sender email', 'text', 120)}</div>
    ${text('marketing.subject', 'Lead email subject', 'text', 150)}
    <label class="ast-field"><span>Lead email text</span><textarea class="inp" rows="12" maxlength="5000" data-key="marketing.text"></textarea>${slotMsg('marketing.text')}</label>
    <div class="ast-vars"><p class="ast-label">Variables</p><ul>${VARIABLE_HELP.map((v) => `<li><code class="mono">{${v.name}}</code> ${esc(v.help)}</li>`).join('')}</ul>
      <p class="ast-meta">A sentence whose value is missing for a client is left out of that client's email.</p></div>
    <div class="ast-prev" data-testid="lead-preview"><p class="ast-label">Preview <span class="ast-eg">Example</span></p>
      <p class="ast-meta" data-eg-vars></p><p class="ast-prev-subj" data-prev-subject></p><div class="ast-prev-text" data-prev-text></div></div>`;
  return `<form class="ast-form" novalidate>
    <div class="card ast-card">${section('Prices by size', 'One-time, ex. VAT, whole amounts. EUR and GBP are set by hand, not converted.', prices)}
      ${section('Size limits', 'The most AI nodes a size covers. Above L, the site offers a custom quote.', limits)}
      ${section('Delivery', 'Working days from when the inputs arrive. Shown as one number when both are the same.', delivery)}</div>
    <div class="card ast-card">${section('Guarantee', 'Shown on the site, in the order dialog and in the Terms.', guarantee)}
      ${section('Input limits', 'Past inputs a client sends per workflow, and the size of each uploaded file.', inputs)}
      ${section('Emails', 'Only the lead email and its sender are editable.', emails)}</div>
    <p class="ast-terms" role="status" data-terms hidden></p>
    <div class="ast-acts"><button type="button" class="btn btnq" data-discard data-focus-key="discard">Discard</button>
      <button type="submit" class="btn bp" data-save data-focus-key="save">Save settings</button></div>
    <p class="ast-result" role="status" data-result></p></form>`;
}

class AdminSettings extends HTMLElement {
  private state: 'loading' | 'ready' | 'error' = 'loading';
  private built = false;
  private started = false;
  private seq = 0;
  private saving = false;
  private retrying = false;
  private stale = false;
  private version = 0;
  private savedAt: number | null = null;
  private savedBy: string | null = null;
  private deploy: DeployInfo | null = null;
  private retryNote = '';
  private base!: SettingsInput;
  private baseForm: SettingsForm = {};
  private form: SettingsForm = {};
  private top!: HTMLDivElement;
  private body!: HTMLDivElement;

  connectedCallback(): void {
    this.top = document.createElement('div');
    this.top.className = 'card ast-top';
    this.top.hidden = true;
    this.body = document.createElement('div');
    this.body.innerHTML = '<p class="ao-wait" role="status">Loading settings.</p>';
    this.replaceChildren(this.top, this.body);
    this.addEventListener('input', (e) => this.onInput(e));
    this.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.save();
    });
    this.addEventListener('click', (e) => this.onClick(e));
    onLive((sig) => {
      if (sig.type === 'reconnect') {
        this.started = true;
        void this.load(false);
      } else if (sig.type === 'admin') {
        if (!this.started) {
          this.started = true;
          void this.load(false);
        } else if (sig.change === 'settings') void this.load(false);
      }
    });
  }

  /** Reads the settings. `force` replaces the form even with unsaved edits (the "Reload" button). */
  private async load(force: boolean): Promise<void> {
    const mine = ++this.seq;
    let r: AdminSettingsAnswer;
    try {
      r = await getAdminSettings();
    } catch {
      if (mine !== this.seq || this.state === 'ready') return;
      this.state = 'error';
      this.body.innerHTML = '<p class="ao-wait" role="alert">Could not load the settings. <button type="button" class="linkbtn" data-retry-load>Try again</button></p>';
      return;
    }
    if (mine !== this.seq || this.saving) return;
    this.apply(r, force);
  }

  private apply(r: AdminSettingsAnswer, force: boolean): void {
    const ready = this.state === 'ready';
    if (ready && r.settings.version < this.version) return;
    const dirty = ready && formDirty(this.form, this.baseForm);
    const newVersion = !ready || r.settings.version !== this.version;
    if (ready && newVersion && dirty && !force) {
      this.stale = true;
      this.paintTop();
      return;
    }
    this.savedBy = r.savedBy;
    this.deploy = r.deploy;
    this.retryNote = '';
    if (newVersion || force) {
      this.version = r.settings.version;
      this.savedAt = r.settings.savedAt;
      this.base = r.settings;
      this.baseForm = formFromSettings(r.settings);
      this.form = { ...this.baseForm };
      this.stale = false;
      if (!this.built) {
        this.body.innerHTML = formHtml();
        this.built = true;
      }
      this.state = 'ready';
      this.setValues();
      this.paintErrors({});
      this.say('');
      this.paintDerived();
    }
    this.paintTop();
  }

  private setValues(): void {
    for (const el of this.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-key]')) el.value = this.form[el.dataset.key!] ?? '';
  }

  private onInput(e: Event): void {
    const el = e.target as HTMLInputElement | HTMLTextAreaElement;
    const key = el.dataset?.key;
    if (!key) return;
    this.form[key] = el.value;
    this.clearSlot(slotOf(key));
    this.say('');
    this.paintDerived();
  }

  private onClick(e: Event): void {
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-discard],[data-retry-load],[data-retry-site],[data-reload]');
    if (!el) return;
    if (el.hasAttribute('data-discard')) {
      this.form = { ...this.baseForm };
      this.setValues();
      this.paintErrors({});
      this.say('');
      this.paintDerived();
      // The form is clean now: a newer version another tab saved replaces it, as it does a clean form, and the notice goes.
      if (this.stale) void this.load(true);
    } else if (el.hasAttribute('data-retry-load')) void this.load(false);
    else if (el.hasAttribute('data-reload')) void this.load(true);
    else void this.retrySite();
  }

  private async save(): Promise<void> {
    if (this.saving || !formDirty(this.form, this.baseForm)) return;
    const c = checkForm(this.form);
    if (!c.ok) return this.showErrors(c.errors);
    this.saving = true;
    this.say('Saving…');
    this.paintDerived();
    try {
      const r = await saveAdminSettings(c.value, this.version);
      this.saving = false;
      this.apply(r, true);
      this.say(`Saved as version ${r.settings.version}.`);
    } catch (err) {
      this.saving = false;
      if (err instanceof AdminApiError && err.adminCode === 'invalid_settings' && err.fields) this.showErrors(err.fields);
      else if (err instanceof AdminApiError && err.adminCode === 'settings_changed') {
        // T14: another tab saved since this form was loaded and the server kept that save. The edits stay; the notice offers Reload.
        this.stale = true;
        this.say('');
        this.paintTop();
      } else this.say(adminErrorText(err instanceof AdminApiError ? err.adminCode : ''), true);
      this.paintDerived();
    }
  }

  private async retrySite(): Promise<void> {
    if (this.retrying) return;
    this.retrying = true;
    this.retryNote = '';
    this.paintTop();
    try {
      this.deploy = (await retrySiteUpdate()).deploy;
    } catch (err) {
      this.retryNote = `Could not ask for the site update: ${adminErrorText(err instanceof AdminApiError ? err.adminCode : '').replace(/\.$/, '')}.`;
    }
    this.retrying = false;
    this.paintTop();
    this.top.focus();
  }

  private say(text: string, isError = false): void {
    const el = this.querySelector<HTMLElement>('[data-result]');
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('err', isError);
  }

  private showErrors(errors: Record<string, string>): void {
    this.paintErrors(errors);
    this.say('Check the marked fields.', true);
    const first = this.querySelector<HTMLElement>('[aria-invalid="true"]');
    first?.focus();
  }

  private clearSlot(slot: string): void {
    const msg = this.querySelector<HTMLElement>(`[data-msg="${CSS.escape(slot)}"]`);
    if (!msg || msg.hidden) return;
    msg.hidden = true;
    msg.textContent = '';
    for (const k of fieldsOfSlot(this.form, slot)) {
      const el = this.querySelector<HTMLElement>(`[data-key="${CSS.escape(k)}"]`);
      el?.removeAttribute('aria-invalid');
      if (el) describe(el, null);
    }
  }

  /** Shows `errors` (message per slot) and clears every other message. */
  private paintErrors(errors: Record<string, string>): void {
    for (const msg of this.querySelectorAll<HTMLElement>('[data-msg]')) {
      const slot = msg.dataset.msg!;
      const text = errors[slot];
      msg.hidden = !text;
      msg.textContent = text ?? '';
      for (const k of fieldsOfSlot(this.form, slot)) {
        const el = this.querySelector<HTMLElement>(`[data-key="${CSS.escape(k)}"]`);
        if (!el) continue;
        if (text) {
          el.setAttribute('aria-invalid', 'true');
          describe(el, msg.id);
        } else {
          el.removeAttribute('aria-invalid');
          describe(el, null);
        }
      }
    }
  }

  /** What follows from the boxes' text: the buttons, the Terms notice, the size ranges and the email preview. */
  private paintDerived(): void {
    if (!this.built) return;
    const dirty = formDirty(this.form, this.baseForm);
    const save = this.querySelector<HTMLButtonElement>('[data-save]')!;
    save.setAttribute('aria-disabled', String(!dirty || this.saving));
    save.textContent = this.saving ? 'Saving…' : 'Save settings';
    this.querySelector<HTMLButtonElement>('[data-discard]')!.setAttribute('aria-disabled', String(!dirty || this.saving));
    const c = checkForm(this.form);
    const terms = this.querySelector<HTMLElement>('[data-terms]')!;
    const changes = c.ok && termsChanged(this.base, c.value);
    terms.hidden = !changes;
    terms.textContent = changes ? TERMS_NOTICE : '';
    const n = (k: string) => Number(this.form[k]?.replace(/[,\s]/g, ''));
    const [s, m, l] = [n('sizeLimits.S'), n('sizeLimits.M'), n('sizeLimits.L')];
    const ok = [s, m, l].every((x) => Number.isInteger(x) && x >= 1) && s < m && m < l;
    this.querySelector<HTMLElement>('[data-ranges]')!.textContent = ok ? `S covers 1–${s} AI nodes, M ${s + 1}–${m}, L ${m + 1}–${l}. Above ${l}: custom quote.` : '';
    const p = previewEmail(this.form);
    this.querySelector<HTMLElement>('[data-prev-subject]')!.textContent = p.subject;
    this.querySelector<HTMLElement>('[data-prev-text]')!.textContent = p.text;
    this.querySelector<HTMLElement>('[data-eg-vars]')!.textContent = 'Example values: first name Alex, workflow Support triage, 3 places, $420 a month, size M, and the M price above.';
  }

  /** The version line, the site update line and the "changed in another tab" notice. */
  private paintTop(): void {
    if (this.state !== 'ready') return;
    const d = deployView(this.deploy);
    let site: string;
    if (this.retrying) site = 'Starting the site update…';
    else if (d.kind === 'started') {
      const link = /^https:\/\/github\.com\//.test(d.runsUrl) ? ` · <a class="lnk" href="${esc(d.runsUrl)}" target="_blank" rel="noopener noreferrer">See the runs</a>` : '';
      site = `${esc(d.text)}${link}`;
    } else if (d.kind === 'error') site = `${esc(d.text)} <button type="button" class="linkbtn" data-retry-site data-focus-key="retry-site">Try again</button>`;
    else site = esc(d.text);
    this.top.hidden = false;
    this.top.tabIndex = -1;
    this.top.innerHTML = `<p class="ast-version" data-testid="settings-version">${esc(versionLine(this.version, this.savedAt, this.savedBy))}</p>
      <p class="ast-site${d.kind === 'error' && !this.retrying ? ' err' : ''}" role="status" data-testid="settings-site">${site}</p>
      ${this.retryNote ? `<p class="ast-site err" role="alert">${esc(this.retryNote)}</p>` : ''}
      ${this.stale ? '<p class="ast-site" role="status" data-testid="settings-stale">Settings changed in another tab. <button type="button" class="linkbtn" data-reload data-focus-key="reload">Reload</button></p>' : ''}`;
  }
}

if (!customElements.get('admin-settings')) customElements.define('admin-settings', AdminSettings);
