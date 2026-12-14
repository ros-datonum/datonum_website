// "New quote" on the back office's Orders page (plan 4, Task 8): a custom quote for an email (POST /api/admin/quotes). The
// account is made if needed and the client gets email 9 with the quote; it shows on their Orders page. Fields as the route
// takes them: email, title, workflows, AI nodes, amount (entered in major units, sent in minor), currency (the currencies the
// site's prices offer, SITE_SETTINGS), working days to deliver (1–90) and valid until (a Madrid date, today or later). The
// server checks everything again; its error shows in the dialog. Every value goes through esc().
import { AdminApiError, adminPost } from '../lib/adminApi';
import { adminErrorText, parseMajor, parseWhole, madridIsoDay, quoteValidDefault } from '../lib/adminView';
import { iconSvg } from '../lib/icons';
import { availableCurrencies } from '../lib/quoteView';
import { SITE_SETTINGS } from '../config/siteSettings';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

type Values = { email: string; title: string; workflows: string; aiNodes: string; amount: string; currency: string; deliveryDays: string; validUntil: string };
const FIELDS: { key: keyof Values; label: string; type: string; mode?: string }[] = [
  { key: 'email', label: 'Client email', type: 'email' },
  { key: 'title', label: 'Title', type: 'text' },
  { key: 'workflows', label: 'Workflows', type: 'text', mode: 'numeric' },
  { key: 'aiNodes', label: 'AI nodes', type: 'text', mode: 'numeric' },
  { key: 'amount', label: 'Amount, ex. VAT', type: 'text', mode: 'decimal' },
  { key: 'deliveryDays', label: 'Working days to deliver', type: 'text', mode: 'numeric' },
  { key: 'validUntil', label: 'Valid until', type: 'date' },
];

class AdminQuoteDialog {
  private readonly el: HTMLDialogElement;
  private sending = false;
  private status = '';
  private invalid = new Set<keyof Values>();
  private readonly currencies = availableCurrencies(SITE_SETTINGS.prices);
  private v: Values;

  constructor(private readonly onClosed: (sentTo: string | null) => void, email = '') {
    this.v = { email, title: '', workflows: '', aiNodes: '', amount: '', currency: this.currencies[0] ?? 'USD', deliveryDays: '', validUntil: quoteValidDefault(Date.now()) };
    this.el = document.createElement('dialog');
    this.el.className = 'odlg aqd';
    this.el.setAttribute('aria-labelledby', 'aqd-h');
    let sent: string | null = null;
    this.el.addEventListener('click', (e) => {
      if (!this.sending && (e.target as HTMLElement).closest('[data-q-close]')) this.el.close();
    });
    this.el.addEventListener('input', (e) => {
      const t = e.target as HTMLInputElement;
      const k = t.getAttribute('data-q') as keyof Values | null;
      if (k) this.v[k] = t.value;
    });
    this.el.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.send().then((ok) => {
        if (ok) {
          sent = this.v.email.trim();
          this.el.close();
        }
      });
    });
    this.el.addEventListener('cancel', (e) => {
      if (this.sending) e.preventDefault();
    });
    this.el.addEventListener('close', () => {
      this.el.remove();
      this.onClosed(sent);
    });
    document.body.append(this.el);
    this.render();
    this.el.showModal();
    this.el.querySelector<HTMLElement>(this.v.email ? '[data-q="title"]' : '[data-q="email"]')?.focus();
  }

  private async send(): Promise<boolean> {
    if (this.sending) return false;
    const v = this.v;
    const body = {
      email: v.email.trim(), title: v.title.trim(), workflows: parseWhole(v.workflows, 1, 2_147_483_647), aiNodes: parseWhole(v.aiNodes, 1, 2_147_483_647),
      amountMinor: parseMajor(v.amount), currency: v.currency, deliveryDays: parseWhole(v.deliveryDays, 1, 90), validUntil: v.validUntil,
    };
    this.invalid = new Set<keyof Values>();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)) this.invalid.add('email');
    if (!body.title || body.title.length > 120) this.invalid.add('title');
    if (body.workflows === null) this.invalid.add('workflows');
    if (body.aiNodes === null) this.invalid.add('aiNodes');
    if (!body.amountMinor) this.invalid.add('amount');
    if (body.deliveryDays === null) this.invalid.add('deliveryDays');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(body.validUntil) || body.validUntil < madridIsoDay(Date.now())) this.invalid.add('validUntil');
    if (this.invalid.size) {
      this.status = 'Check the marked fields.';
      this.render();
      this.el.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
      return false;
    }
    this.sending = true;
    this.status = 'Sending the quote…';
    this.render('submit');
    try {
      await adminPost('/quotes', body);
      this.sending = false;
      return true;
    } catch (err) {
      this.sending = false;
      this.status = adminErrorText(err instanceof AdminApiError ? err.adminCode : 'server_error');
      this.render('submit');
      return false;
    }
  }

  private render(key?: string): void {
    const had = (this.el.querySelector<HTMLElement>(':focus') ?? null)?.getAttribute('data-focus-key') ?? null;
    const off = this.sending ? ' disabled' : '';
    const field = (f: (typeof FIELDS)[number]) => `<label class="aqd-f${f.key === 'title' || f.key === 'email' ? ' wide' : ''}"><span>${esc(f.label)}</span>
      <input class="inp${f.mode ? ' mono' : ''}" type="${f.type}" data-q="${f.key}" data-focus-key="${f.key}"${f.mode ? ` inputmode="${f.mode}"` : ''}${f.key === 'title' ? ' maxlength="120"' : ''}
        value="${esc(this.v[f.key])}" aria-invalid="${this.invalid.has(f.key)}"${off}></label>`;
    const fields = FIELDS.map((f) => (f.key === 'amount'
      ? `${field(f)}<label class="aqd-f"><span>Currency</span><select class="inp" data-q="currency" data-focus-key="currency"${off}>${this.currencies.map((c) => `<option${c === this.v.currency ? ' selected' : ''}>${c}</option>`).join('')}</select></label>`
      : field(f))).join('');
    this.el.innerHTML = `<form class="odlg-in" novalidate>
      <div class="odlg-head"><div><h2 id="aqd-h">New quote</h2><p class="odlg-sub">A custom quote for one client. They get it by email and on their Orders page.</p></div>
        <button type="button" class="odlg-x" data-q-close data-focus-key="close" aria-label="Close"${off}>${iconSvg('close', 18, 1.6)}</button></div>
      <div class="aqd-grid">${fields}</div>
      <p class="odlg-status${this.status && !this.sending ? ' err' : ''}" role="status" aria-live="polite">${esc(this.status)}</p>
      <div class="odlg-foot end"><div class="acts"><button type="button" class="btn ghost" data-q-close data-focus-key="cancel"${off}>Cancel</button>
        <button type="submit" class="btn bp" data-focus-key="submit"${off}>Send quote</button></div></div>
    </form>`;
    const want = key ?? had;
    const again = want ? this.el.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(want)}"]:not([disabled])`) : null;
    if (again) again.focus();
    else if (this.sending) {
      this.el.tabIndex = -1;
      this.el.focus();
    }
  }
}

/** Opens the "New quote" dialog; `onClosed` gets the email the quote went to, or null when it was closed without sending. `email` prefills the client (the client page). */
export function openAdminQuoteDialog(onClosed: (sentTo: string | null) => void, email = ''): void {
  if (document.querySelector('dialog.aqd')) return;
  new AdminQuoteDialog(onClosed, email);
}
