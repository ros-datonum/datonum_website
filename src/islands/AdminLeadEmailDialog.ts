// "Email" on a lead (plan 4, Task 12; board Backoffice, Scans): a dialog with the prefilled draft (the settings template filled from
// the account's own workflow). To is read only; Subject and Text are editable; a note says the unsubscribe link is added at the end.
// Send goes straight to the Mailer; the answer is shown here. A 409 `sent_recently` asks "You emailed them on <date>. Send again?"
// and sends again with `confirmRepeat`. Opens on ADMIN_EMAIL_EVENT (fired by the Scans rows; the client page reuses it, Task 13).
// Every value goes through esc(). Focus: Subject on open, kept across redraws, restored to the opener on close.
import { AdminApiError, getLeadEmailDraft, sendLeadEmail } from '../lib/adminApi';
import { iconSvg } from '../lib/icons';
import { adminDay, adminErrorText, ADMIN_EMAIL_EVENT } from '../lib/adminView';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const MISSING: Record<string, string> = {
  savingPerMonth: 'no saving estimate for this workflow',
  size: 'no fixed-price size for this workflow',
  price: 'no price (no fixed-price size)',
  hotspots: 'no hotspots found',
  workflow: 'no saved workflow',
};
/** "Left out: no saving estimate for this workflow, no price. Sentences that use them were removed." */
const missingText = (names: string[]): string => `Left out: ${names.map((n) => MISSING[n] ?? n).join('; ')}. The sentences that use them were removed.`;

type Phase = 'loading' | 'draft' | 'confirm' | 'sent' | 'error';

class AdminLeadEmailDialog {
  private readonly el = document.createElement('dialog');
  private phase: Phase = 'loading';
  private subject = '';
  private text = '';
  private to: string;
  private lastSentAt: number | null = null;
  private missing: string[] = [];
  private sending = false;
  private status = '';
  private sent = false;

  constructor(private readonly userId: string, email: string, private readonly opener: HTMLElement | null, private readonly onSent: () => void) {
    this.to = email;
    this.el.className = 'odlg ard ald';
    this.el.setAttribute('aria-labelledby', 'ald-h');
    this.el.addEventListener('click', (e) => {
      const t = e.target as HTMLElement;
      if (t.closest('[data-l-close]') && !this.sending) this.el.close();
      if (t.closest('[data-l-back]') && !this.sending) {
        this.phase = 'draft';
        this.status = '';
        this.render('send');
      }
      if (t.closest('[data-l-again]')) void this.send(true);
    });
    this.el.addEventListener('input', (e) => {
      const t = e.target as HTMLInputElement | HTMLTextAreaElement;
      if (t.hasAttribute('data-l-subject')) this.subject = t.value;
      if (t.hasAttribute('data-l-text')) this.text = t.value;
    });
    this.el.addEventListener('submit', (e) => {
      e.preventDefault();
      if (this.phase === 'draft') void this.send(false);
    });
    this.el.addEventListener('cancel', (e) => {
      if (this.sending) e.preventDefault();
    });
    this.el.addEventListener('close', () => {
      this.el.remove();
      if (this.sent) this.onSent();
      this.opener?.isConnected ? this.opener.focus() : undefined;
    });
    document.body.append(this.el);
    this.render();
    this.el.showModal();
    void this.load();
  }

  private async load(): Promise<void> {
    try {
      const d = await getLeadEmailDraft(this.userId);
      this.to = d.to;
      this.subject = d.subject;
      this.text = d.text;
      this.lastSentAt = d.lastSentAt;
      this.missing = d.missing;
      this.phase = 'draft';
      this.render('subject');
    } catch (err) {
      this.phase = 'error';
      this.status = adminErrorText(err instanceof AdminApiError ? err.adminCode : 'server_error');
      this.render('close');
    }
  }

  private async send(confirmRepeat: boolean): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    this.status = 'Sending…';
    this.render('send');
    try {
      await sendLeadEmail(this.userId, { subject: this.subject, text: this.text, ...(confirmRepeat ? { confirmRepeat: true as const } : {}) });
      this.sending = false;
      this.sent = true;
      this.phase = 'sent';
      this.status = '';
      this.render('close');
    } catch (err) {
      this.sending = false;
      const code = err instanceof AdminApiError ? err.adminCode : 'server_error';
      if (code === 'sent_recently') {
        if (err instanceof AdminApiError && err.lastSentAt !== undefined) this.lastSentAt = err.lastSentAt;
        this.phase = 'confirm';
        this.status = '';
        return this.render('again');
      }
      this.status = adminErrorText(code);
      this.render('send');
    }
  }

  private render(want?: string): void {
    const had = (this.el.querySelector<HTMLElement>(':focus') ?? null)?.getAttribute('data-focus-key') ?? null;
    const off = this.sending ? ' disabled' : '';
    const head = `<div class="odlg-head"><div><h2 id="ald-h">Email ${esc(this.to)}</h2></div>
      <button type="button" class="odlg-x" data-l-close data-focus-key="close" aria-label="Close"${off}>${iconSvg('close', 18, 1.6)}</button></div>`;
    const status = `<p class="odlg-status${this.status && !this.sending ? ' err' : ''}" role="status" aria-live="polite" data-testid="lead-status">${esc(this.status)}</p>`;
    let body: string;
    if (this.phase === 'loading') body = '<p class="odlg-wait" role="status">Loading the draft.</p>';
    else if (this.phase === 'error') {
      body = `${status}<div class="odlg-foot end"><div class="acts"><button type="button" class="btn ghost" data-l-close data-focus-key="close2">Close</button></div></div>`;
    } else if (this.phase === 'sent') {
      body = `<p class="odlg-msg" role="status" data-testid="lead-sent">Sent to ${esc(this.to)}.</p>
        <div class="odlg-foot end"><div class="acts"><button type="button" class="btn bp" data-l-close data-focus-key="close2">Close</button></div></div>`;
    } else if (this.phase === 'confirm') {
      const when = this.lastSentAt !== null ? `You emailed them on ${adminDay(this.lastSentAt)}.` : 'You emailed them in the last 24 hours.';
      body = `<p class="odlg-msg" role="alert" data-testid="lead-confirm">${esc(when)} Send again?</p>${status}
        <div class="odlg-foot end"><div class="acts"><button type="button" class="btn ghost" data-l-back data-focus-key="back"${off}>Back</button>
        <button type="button" class="btn bp" data-l-again data-focus-key="again"${off}>Send again</button></div></div>`;
    } else {
      body = `<label class="ard-note"><span>To</span><input class="inp" type="text" value="${esc(this.to)}" readonly data-focus-key="to"></label>
        <label class="ard-note"><span>Subject</span><input class="inp" type="text" data-l-subject data-focus-key="subject" maxlength="150" value="${esc(this.subject)}"${off}></label>
        <label class="ard-note"><span>Text</span><textarea class="inp ald-text" data-l-text data-focus-key="text" maxlength="5000"${off}>${esc(this.text)}</textarea></label>
        ${this.missing.length ? `<p class="odlg-hint" data-testid="lead-missing">${esc(missingText(this.missing))}</p>` : ''}
        <p class="odlg-hint">An unsubscribe link is added at the end.</p>${status}
        <div class="odlg-foot end"><div class="acts"><button type="button" class="btn ghost" data-l-close data-focus-key="cancel"${off}>Cancel</button>
        <button type="submit" class="btn bp" data-focus-key="send"${off}>Send</button></div></div>`;
    }
    this.el.innerHTML = `<form class="odlg-in" novalidate>${head}${body}</form>`;
    const key = want ?? had;
    const again = key ? this.el.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]:not([disabled])`) : null;
    if (again) again.focus();
    else {
      this.el.tabIndex = -1;
      this.el.focus();
    }
  }
}

/** Opens the dialog for `userId`; `onSent` runs after it closes when an email went out. */
export function openAdminLeadEmailDialog(userId: string, email: string, opener: HTMLElement | null, onSent: () => void = () => undefined): void {
  if (document.querySelector('dialog.ald')) return;
  new AdminLeadEmailDialog(userId, email, opener, onSent);
}

/** Listens for the Scans rows' "Email" button (ADMIN_EMAIL_EVENT); the page's own list reloads from the `admin` stream event. */
export function listenForLeadEmail(): void {
  window.addEventListener(ADMIN_EMAIL_EVENT, (e) => {
    const d = (e as CustomEvent<{ userId: string; email: string }>).detail;
    openAdminLeadEmailDialog(d.userId, d.email, document.activeElement instanceof HTMLElement ? document.activeElement : null);
  });
}
