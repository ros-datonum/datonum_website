// <profile-view>: the portal's Profile page (board Portal, "Profile"). Loads GET /api/me and GET /api/me/sessions, edits details and
// the two email switches (PATCH /api/me), runs the email change (code to the new address), lists sign-in methods and devices,
// signs out everywhere and deletes the account after a confirmation dialog. Copy and pure helpers: src/lib/profileView.ts.
import {
  ApiError, deleteAccount, disconnectProvider, getProfile, listSessions, requestEmailChange, saveProfile, signOutEverywhere, verifyEmailChange,
  type Profile, type SessionRow,
} from '../lib/api';
import { clearCode, codeValue, wireCodeInput } from '../lib/codeInput';
import { iconSvg } from '../lib/icons';
import { expectSignOut } from '../lib/live';
import { COPY, PROVIDERS, codeSent, deleteText, dialogText, emailChangeError, linkError, providerLine, sessionLine, type EmailChangeError } from '../lib/profileView';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

type Change = { step: 'closed' } | { step: 'email' | 'sending' | 'code' | 'verifying'; email: string; error: string | null };

class ProfileView extends HTMLElement {
  private profile: Profile | null = null;
  private sessions: SessionRow[] | null = null;
  private loaded: 'loading' | 'ready' | 'error' = 'loading';
  private change: Change = { step: 'closed' };
  private dialog: HTMLDialogElement | null = null;
  private busy = new Set<string>();
  /** Set once the API said a claim window is open and the warning shows: the next "Delete account" confirms it (R17). */
  private forfeitClaim = false;

  private $<T extends HTMLElement>(sel: string): T | null {
    return this.querySelector<T>(sel);
  }
  private get host(): HTMLElement {
    return this.$('[data-prof]')!;
  }

  connectedCallback(): void {
    this.addEventListener('click', (e) => this.onClick(e));
    this.addEventListener('change', (e) => this.onChange(e));
    this.addEventListener('input', () => this.syncDirty());
    this.addEventListener('submit', (e) => this.onSubmit(e));
    this.addEventListener('keydown', (e) => {
      const t = e.target as HTMLElement;
      if (e.key === 'Escape' && this.change.step !== 'closed' && !this.dialog?.open) this.closeChange();
      else if (e.key === 'Enter' && t.id === 'new-email') {
        e.preventDefault();
        void this.sendCode();
      } else if (e.key === 'Enter' && t.matches('[data-digit]')) {
        e.preventDefault();
        void this.confirmCode();
      }
    });
    void this.load();
    const err = linkError(new URLSearchParams(location.search).get('error'));
    if (err) {
      this.status(err, true);
      history.replaceState(null, '', location.pathname);
    }
  }

  private async load(): Promise<void> {
    try {
      this.profile = await getProfile();
      this.loaded = 'ready';
    } catch (err) {
      if (err instanceof ApiError && err.code === 'signed_out') return; // the portal shell sends the visitor to /sign-in
      this.loaded = 'error';
    }
    this.sessions = await listSessions().catch(() => null);
    this.draw();
  }

  private status(text: string, error = false): void {
    const el = this.$('[data-status]');
    if (!el) return;
    el.hidden = !text;
    el.classList.toggle('err', error);
    el.textContent = text;
  }

  /** Redraws and keeps keyboard focus on the same control (data-focus-key), else on the page region. */
  private draw(focus?: string | false): void {
    const host = this.host;
    const key = focus === false ? null : focus ?? host.querySelector<HTMLElement>(':focus')?.getAttribute('data-focus-key') ?? null;
    host.innerHTML = this.html();
    this.wireCode();
    this.syncDirty();
    if (!key) return;
    const again = host.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]`);
    (again ?? host).focus();
  }

  /* ---------- rendering ---------- */

  private html(): string {
    if (this.loaded === 'loading') return '<p class="loading">Loading your profile.</p>';
    if (this.loaded === 'error' || !this.profile) {
      return `<p class="note err" role="alert">${esc(COPY.loadFailed)} <button type="button" class="linkbtn" data-retry data-focus-key="retry">${COPY.tryAgain}</button></p>`;
    }
    const p = this.profile;
    return `<div class="grid">
      ${this.detailsCard(p)}
      ${this.emailsCard(p)}
      ${this.methodsCard(p)}
      ${this.sessionsCard()}
    </div>
    <section class="danger-zone" aria-labelledby="del-h">
      <div><h2 id="del-h">${COPY.delete}</h2><p>${esc(deleteText())}</p></div>
      <button type="button" class="btn danger sm" data-delete data-focus-key="delete">${COPY.delete}</button>
    </section>`;
  }

  private detailsCard(p: Profile): string {
    return `<form class="card pad" data-details novalidate aria-labelledby="det-h">
      <div class="card-head"><h2 id="det-h">${COPY.details}</h2>
        <div class="acts"><button type="button" class="btn ghost sm" data-discard disabled>${COPY.discard}</button><button type="submit" class="btn bp sm" data-save disabled>${COPY.save}</button></div></div>
      <div class="two">
        <label class="field">${COPY.name}<input class="inp" name="name" data-focus-key="name" autocomplete="name" maxlength="200" value="${esc(p.name ?? '')}" data-orig="${esc(p.name ?? '')}"></label>
        <label class="field">${COPY.company}<input class="inp" name="company" autocomplete="organization" maxlength="200" value="${esc(p.company ?? '')}" data-orig="${esc(p.company ?? '')}"></label>
      </div>
      ${this.emailField(p)}
    </form>`;
  }

  private emailField(p: Profile): string {
    const c = this.change;
    if (c.step === 'closed') {
      return `<div class="field"><label for="cur-email">${COPY.email}</label>
        <div class="row"><input class="inp" id="cur-email" type="email" value="${esc(p.email)}" readonly aria-describedby="email-note"><button type="button" class="btn btnq" data-change data-focus-key="change">${COPY.change}</button></div></div>
        <p class="hint" id="email-note">${COPY.changeNote}</p>`;
    }
    const err = c.error ? `<p class="err" role="alert">${esc(c.error)}</p>` : '';
    if (c.step === 'email' || c.step === 'sending') {
      return `<div class="change" role="group" aria-label="Change email">
        <div class="field"><label for="new-email">${COPY.newEmail}</label>
          <input class="inp" id="new-email" name="newEmail" type="email" autocomplete="email" value="${esc(c.email)}"${c.error ? ' aria-invalid="true"' : ''} data-focus-key="new-email"></div>
        ${err}
        <div class="acts"><button type="button" class="btn ghost sm" data-cancel-change>${COPY.cancel}</button>
          <button type="button" class="btn bp sm" data-send-code${c.step === 'sending' ? ' disabled' : ''}>${COPY.sendCode}</button></div>
        <p class="hint">${COPY.changeNote}</p></div>`;
    }
    const digits = [1, 2, 3, 4, 5, 6]
      .map((n) => `<input class="inp mono dig" type="text" inputmode="numeric" pattern="[0-9]*" autocomplete="${n === 1 ? 'one-time-code' : 'off'}" aria-label="Digit ${n}" data-digit${c.error ? ' aria-invalid="true"' : ''}>`)
      .join('');
    return `<div class="change" role="group" aria-label="Change email">
      <p class="hint lead" id="code-sent">${esc(codeSent(c.email))}</p>
      <div class="digits" role="group" aria-label="${COPY.codeLabel}" aria-describedby="code-sent" data-digits>${digits}</div>
      ${err}
      <div class="acts"><button type="button" class="btn ghost sm" data-back-change>${COPY.otherEmail}</button>
        <button type="button" class="btn bp sm" data-confirm-code${c.step === 'verifying' ? ' disabled' : ''}>${COPY.confirmEmail}</button></div></div>`;
  }

  private emailsCard(p: Profile): string {
    const row = (title: string, text: string, key: string, on: boolean, locked: boolean) =>
      `<label class="tog"><input type="checkbox" ${locked ? 'disabled ' : `data-pref="${key}" data-focus-key="pref-${key}" `}${on ? 'checked' : ''}><span><b>${title}</b><small>${text}</small></span></label>`;
    return `<section class="card pad flush" aria-labelledby="em-h"><h2 id="em-h">${COPY.emails}</h2>
      ${row(COPY.order.title, COPY.order.text, 'order', true, true)}
      ${row(COPY.measurement.title, COPY.measurement.text, 'measurementEmails', p.measurementEmails, false)}
      ${row(COPY.product.title, COPY.product.text, 'productUpdates', p.productUpdates, false)}
      ${row(COPY.activity.title, COPY.activity.text, 'emailActivity', p.emailActivity === true, false)}
    </section>`;
  }

  private methodsCard(p: Profile): string {
    const rows = PROVIDERS.map((pr) => {
      const id = p.identities.find((i) => i.provider === pr.id);
      const action = id
        ? `<button type="button" class="btn btnq sm" data-disconnect="${pr.id}" data-focus-key="disc-${pr.id}"${this.busy.has(pr.id) ? ' disabled' : ''} aria-label="${COPY.disconnect} ${pr.name}">${COPY.disconnect}</button>`
        : `<a class="btn btnq sm" href="/api/auth/${pr.id}/start?link=1&amp;return=${encodeURIComponent('/account/profile')}" aria-label="${COPY.connect} ${pr.name}">${COPY.connect}</a>`;
      return `<li class="line"><span class="ico"><img src="/auth/${pr.id}.svg" alt="" width="20" height="20"></span>
        <span class="who"><b>${pr.name}</b><small>${esc(providerLine(id))}</small></span><span class="end">${action}</span></li>`;
    }).join('');
    return `<section class="card pad" aria-labelledby="me-h"><div><h2 id="me-h">${COPY.methods}</h2><p class="sub">${COPY.methodsSub}</p></div><ul class="lines">${rows}</ul></section>`;
  }

  private sessionsCard(): string {
    const list = this.sessions;
    const rows = list
      ? list.map((s) => `<li class="line"><span class="ico">${iconSvg('monitor', 20, 1.5)}</span>
          <span class="who"><b>${esc(s.device ?? COPY.unknownDevice)}</b><small>${esc(sessionLine(s))}</small></span></li>`).join('')
      : `<li class="line"><span class="who"><small>${COPY.sessionsFailed}</small></span></li>`;
    return `<section class="card pad" aria-labelledby="ses-h"><div><h2 id="ses-h">${COPY.signedIn}</h2><p class="sub">${COPY.signedInSub}</p></div>
      <ul class="lines">${rows}</ul>
      <div class="foot"><button type="button" class="btn btnq sm" data-signout-all data-focus-key="signout-all"${this.busy.has('signout') ? ' disabled' : ''}>${iconSvg('signOut', 18, 1.5)}${COPY.signOutAll}</button></div></section>`;
  }

  /* ---------- details form ---------- */

  private syncDirty(): void {
    const form = this.$<HTMLFormElement>('[data-details]');
    if (!form) return;
    const dirty = [...form.querySelectorAll<HTMLInputElement>('input[data-orig]')].some((i) => i.value.trim() !== i.dataset.orig);
    const save = form.querySelector<HTMLButtonElement>('[data-save]');
    const discard = form.querySelector<HTMLButtonElement>('[data-discard]');
    if (save) save.disabled = !dirty || this.busy.has('details');
    if (discard) discard.disabled = !dirty;
  }

  private async saveDetails(): Promise<void> {
    const form = this.$<HTMLFormElement>('[data-details]');
    if (!form || this.busy.has('details')) return;
    const val = (n: string) => (form.elements.namedItem(n) as HTMLInputElement).value;
    this.busy.add('details');
    this.syncDirty();
    try {
      this.profile = await saveProfile({ name: val('name'), company: val('company') });
      this.status(COPY.saved);
      this.renderChip();
    } catch {
      this.status(COPY.saveFailed, true);
    } finally {
      this.busy.delete('details');
    }
    this.draw('name');
  }

  private renderChip(): void {
    const p = this.profile;
    if (!p) return;
    const label = p.name?.trim() || p.email;
    const set = (sel: string, t: string) => {
      const el = document.querySelector(sel);
      if (el) el.textContent = t;
    };
    set('[data-avatar]', (label[0] ?? '?').toUpperCase());
    set('[data-who]', p.email);
    set('[data-company]', p.company ?? '');
  }

  /* ---------- email change ---------- */

  private wireCode(): void {
    const digits = [...this.querySelectorAll<HTMLInputElement>('[data-digit]')];
    if (digits.length !== 6) return;
    wireCodeInput(digits, { onEdit: () => this.dropCodeError(), onComplete: () => void this.confirmCode() });
    if (this.change.step === 'code' && !this.change.error) digits[0]!.focus();
  }

  private dropCodeError(): void {
    const c = this.change;
    if (c.step === 'code' && c.error) {
      this.change = { ...c, error: null };
      this.$('.change .err')?.remove();
      for (const d of this.querySelectorAll('[data-digit]')) d.removeAttribute('aria-invalid');
    }
  }

  private closeChange(): void {
    this.change = { step: 'closed' };
    this.draw('change');
  }

  private failKind(err: unknown): EmailChangeError {
    if (!(err instanceof ApiError)) return 'other';
    const k = err.code;
    return k === 'bad_email' || k === 'same_email' || k === 'email_in_use' || k === 'too_many' || k === 'mail_failed' || k === 'wrong_code' || k === 'expired' || k === 'network' ? k : 'other';
  }

  private async sendCode(): Promise<void> {
    const input = this.$<HTMLInputElement>('#new-email');
    const email = (input?.value ?? '').trim();
    if (this.change.step === 'sending') return;
    this.change = { step: 'sending', email, error: null };
    this.draw('new-email');
    try {
      await requestEmailChange(email);
      this.change = { step: 'code', email, error: null };
      this.draw(false); // wireCode puts focus on the first digit
    } catch (err) {
      this.change = { step: 'email', email, error: emailChangeError(this.failKind(err), err instanceof ApiError ? err.retryAfter : undefined) };
      this.draw('new-email');
    }
  }

  private async confirmCode(): Promise<void> {
    const c = this.change;
    if (c.step !== 'code') return;
    const digits = [...this.querySelectorAll<HTMLInputElement>('[data-digit]')];
    const code = codeValue(digits);
    if (code.length !== 6) {
      digits[code.length]?.focus();
      return;
    }
    this.change = { step: 'verifying', email: c.email, error: null };
    this.$<HTMLButtonElement>('[data-confirm-code]')!.disabled = true;
    try {
      const email = await verifyEmailChange(c.email, code);
      if (this.profile) this.profile = { ...this.profile, email };
      this.change = { step: 'closed' };
      this.renderChip();
      this.draw('change');
      this.status(`Email changed to ${email}.`);
    } catch (err) {
      const kind = this.failKind(err);
      this.change = { step: 'code', email: c.email, error: emailChangeError(kind) };
      this.draw();
      if (kind === 'wrong_code' || kind === 'expired') clearCode([...this.querySelectorAll<HTMLInputElement>('[data-digit]')], true);
    }
  }

  /* ---------- events ---------- */

  private onSubmit(e: Event): void {
    const form = e.target as HTMLElement;
    if (!form.matches('[data-details]')) return;
    e.preventDefault();
    void this.saveDetails();
  }

  private onChange(e: Event): void {
    const t = e.target as HTMLInputElement;
    if (!t.dataset.pref || !this.profile) return;
    const key = t.dataset.pref as 'measurementEmails' | 'productUpdates' | 'emailActivity';
    const before = this.profile[key];
    this.profile = { ...this.profile, [key]: t.checked };
    saveProfile({ [key]: t.checked })
      .then((p) => {
        this.profile = p;
        this.status(COPY.saved);
      })
      .catch(() => {
        if (this.profile) this.profile = { ...this.profile, [key]: before };
        t.checked = before;
        this.status(COPY.saveFailed, true);
      });
  }

  private onClick(e: Event): void {
    const t = (e.target as HTMLElement).closest<HTMLElement>('[data-retry],[data-discard],[data-change],[data-cancel-change],[data-send-code],[data-back-change],[data-confirm-code],[data-disconnect],[data-signout-all],[data-delete]');
    if (!t) return;
    if (t.hasAttribute('data-retry')) {
      this.loaded = 'loading';
      this.draw();
      void this.load();
    } else if (t.hasAttribute('data-discard')) {
      for (const i of this.querySelectorAll<HTMLInputElement>('[data-details] input[data-orig]')) i.value = i.dataset.orig ?? '';
      this.syncDirty();
    } else if (t.hasAttribute('data-change')) {
      this.change = { step: 'email', email: '', error: null };
      this.draw('new-email');
    } else if (t.hasAttribute('data-cancel-change')) this.closeChange();
    else if (t.hasAttribute('data-send-code')) void this.sendCode();
    else if (t.hasAttribute('data-back-change')) {
      this.change = { step: 'email', email: this.change.step === 'closed' ? '' : this.change.email, error: null };
      this.draw('new-email');
    } else if (t.hasAttribute('data-confirm-code')) void this.confirmCode();
    else if (t.dataset.disconnect) void this.disconnect(t.dataset.disconnect as 'google' | 'microsoft');
    else if (t.hasAttribute('data-signout-all')) void this.signOutAll();
    else if (t.hasAttribute('data-delete')) this.openDialog();
  }

  private async disconnect(provider: 'google' | 'microsoft'): Promise<void> {
    if (this.busy.has(provider)) return;
    this.busy.add(provider);
    this.draw();
    try {
      await disconnectProvider(provider);
      if (this.profile) this.profile = { ...this.profile, identities: this.profile.identities.filter((i) => i.provider !== provider) };
      this.status(`${PROVIDERS.find((p) => p.id === provider)!.name} disconnected.`);
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'not_linked' || err.code === 'not_found')) {
        // Already disconnected elsewhere: refresh from the server, no error.
        this.profile = await getProfile().catch(() => this.profile);
      } else this.status(COPY.disconnectFailed, true);
        } finally {
      this.busy.delete(provider);
    }
    this.draw();
    this.host.focus();
  }

  private async signOutAll(): Promise<void> {
    if (this.busy.has('signout')) return;
    this.busy.add('signout');
    this.draw();
    // The stream's signed_out must not send this page to /sign-in: it goes home itself.
    const failed = expectSignOut();
    try {
      await signOutEverywhere();
      location.assign('/');
    } catch {
      failed();
      this.busy.delete('signout');
      this.status(COPY.signOutFailed, true);
      this.draw('signout-all');
    }
  }

  /* ---------- delete account ---------- */

  private openDialog(): void {
    if (!this.dialog) {
      const d = document.createElement('dialog');
      d.className = 'dlg';
      d.setAttribute('aria-labelledby', 'dlg-h');
      d.setAttribute('aria-describedby', 'dlg-t');
      d.innerHTML = `<form method="dialog" class="dlg-box">
        <h2 id="dlg-h">${COPY.dialogTitle}</h2>
        <p id="dlg-t">${esc(dialogText())}</p>
        <p class="err" role="alert" data-dlg-warn hidden>${esc(COPY.deleteClaimWarning)}</p>
        <p class="err" role="alert" data-dlg-err hidden></p>
        <div class="acts"><button type="submit" value="cancel" class="btn btnq" autofocus data-dlg-cancel>${COPY.cancel}</button>
          <button type="button" class="btn danger" data-dlg-confirm>${COPY.delete}</button></div></form>`;
      d.querySelector('[data-dlg-confirm]')!.addEventListener('click', () => void this.confirmDelete());
      this.append(d);
      this.dialog = d;
    }
    this.dialog.querySelector<HTMLElement>('[data-dlg-err]')!.hidden = true;
    this.dialog.querySelector<HTMLElement>('[data-dlg-warn]')!.hidden = true;
    this.forfeitClaim = false;
    this.dialog.showModal();
  }

  private async confirmDelete(): Promise<void> {
    const d = this.dialog!;
    const btn = d.querySelector<HTMLButtonElement>('[data-dlg-confirm]')!;
    btn.disabled = true;
    const failed = expectSignOut();
    const err = d.querySelector<HTMLElement>('[data-dlg-err]')!;
    err.hidden = true;
    try {
      await deleteAccount({ forfeitClaim: this.forfeitClaim });
      location.assign('/');
    } catch (e) {
      failed();
      btn.disabled = false;
      const code = e instanceof ApiError ? e.code : null;
      if (code === 'claim_window_open') {
        // The warning stays up; deleting now means giving up the claim, so the next click confirms that.
        this.forfeitClaim = true;
        d.querySelector<HTMLElement>('[data-dlg-warn]')!.hidden = false;
        // Focus goes to the safe choice, so a second Enter never confirms by accident (QA38); the warning is announced.
        d.querySelector<HTMLElement>('[data-dlg-cancel]')!.focus();
        return;
      }
      err.textContent = code === 'active_order' ? COPY.deleteActiveOrder : COPY.deleteFailed;
      err.hidden = false;
    }
  }
}

if (!customElements.get('profile-view')) customElements.define('profile-view', ProfileView);
