// <invoice-list>: the invoices table on Invoices and billing (board Portal: Invoice, Date, Order, Amount, Status, PDF). Loads
// GET /api/invoices once on the portal shell's first live signal, again after a reconnect and when an order's `invoice` event
// says a new invoice exists; never on a timer. With no invoice yet the page keeps its empty card ("No invoices yet"). Each row
// has the id `invoice-{orderId}`, the target of the payment banner's "See the invoice". The PDF comes from Holded on demand
// (GET /api/invoices/:orderId/pdf); when Holded is down that link answers 503 and the row says so.
import { ApiError, listInvoices } from '../lib/api';
import { iconSvg } from '../lib/icons';
import { onLive } from '../lib/live';
import { invoiceRows, type InvoiceItem } from '../lib/orderView';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const PDF_FAILED = 'We couldn’t load the invoice. Try again in a minute.';

class InvoiceList extends HTMLElement {
  private items: InvoiceItem[] = [];
  private loading: Promise<void> | null = null;
  private again = false;
  private failed: string | null = null;
  private scrolled = false;

  connectedCallback(): void {
    this.addEventListener('click', (e) => void this.onClick(e));
    onLive((sig) => {
      if (sig.type === 'reconnect' || (sig.type === 'order' && sig.change === 'invoice')) void this.load();
    });
  }

  private load(): Promise<void> {
    if (this.loading) {
      this.again = true;
      return this.loading;
    }
    this.loading = listInvoices()
      .then((items) => {
        this.items = items;
        this.draw();
      })
      .catch((err) => {
        if (!(err instanceof ApiError && err.code === 'signed_out')) console.error('invoices not loaded');
      })
      .finally(() => {
        this.loading = null;
        if (this.again) {
          this.again = false;
          void this.load();
        }
      });
    return this.loading;
  }

  /** The PDF link: fetched here so a Holded outage shows a message instead of a JSON page. */
  private async onClick(e: Event): Promise<void> {
    const a = (e.target as HTMLElement).closest<HTMLAnchorElement>('a[data-pdf]');
    if (!a) return;
    e.preventDefault();
    const row = a.getAttribute('data-pdf')!;
    this.failed = null;
    this.draw();
    let res: Response;
    try {
      res = await fetch(a.href, { credentials: 'same-origin' });
    } catch {
      res = new Response(null, { status: 503 });
    }
    if (!res.ok) {
      this.failed = row;
      return this.draw();
    }
    const url = URL.createObjectURL(await res.blob());
    const link = document.createElement('a');
    link.href = url;
    link.download = a.getAttribute('download') || 'invoice.pdf';
    document.body.append(link);
    link.click();
    link.remove();
    // Revoked once the browser has started the download, not before it (QA30); fetches nothing.
    setTimeout(() => URL.revokeObjectURL(url), 60_000); // timer-ok: one shot, frees the downloaded PDF's object URL, no request
  }

  private draw(): void {
    // A redraw keeps focus on the same control (QA30): every focusable one has a stable key.
    const active = document.activeElement instanceof HTMLElement && this.contains(document.activeElement) ? document.activeElement : null;
    const focusKey = active?.getAttribute('data-focus-key') ?? null;
    const empty = document.querySelector<HTMLElement>('[data-invoices-empty]');
    if (empty) empty.hidden = this.items.length > 0;
    this.hidden = this.items.length === 0;
    if (!this.items.length) return void (this.innerHTML = '');
    const rows = invoiceRows(this.items).map((r) => `<tr id="${esc(r.anchor)}" data-testid="invoice-row">
        <td class="td mono">${esc(r.number)}</td><td class="td">${esc(r.date)}</td><td class="td">${esc(r.order)}</td>
        <td class="td mono num">${esc(r.amount)}</td><td class="td"><span class="inv-st inv-st-${r.tone}"><span class="inv-dot" aria-hidden="true"></span>${esc(r.status)}</span></td>
        <td class="td num"><a class="lnk inv-pdf" href="${esc(r.pdf)}" data-pdf="${esc(r.anchor)}" data-focus-key="pdf-${esc(r.anchor)}" download="invoice-${esc(r.number)}.pdf">${iconSvg('download', 16, 1.5)}${esc(r.pdfLabel)}<span class="sr"> ${esc(r.number)}</span></a>
          ${this.failed === r.anchor ? `<p class="inv-err" role="alert">${esc(PDF_FAILED)}</p>` : ''}</td></tr>`).join('');
    this.innerHTML = `<div class="card inv"><table class="inv-t"><thead><tr><th class="th">Invoice</th><th class="th">Date</th><th class="th">Order</th>
      <th class="th num">Amount</th><th class="th">Status</th><th class="th"><span class="sr">PDF</span></th></tr></thead><tbody>${rows}</tbody></table></div>`;
    if (active) {
      const again = focusKey ? this.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(focusKey)}"]`) : null;
      if (again) again.focus();
      else {
        this.tabIndex = -1;
        this.focus();
      }
    }
    if (!this.scrolled && location.hash.startsWith('#invoice-')) {
      this.scrolled = true;
      document.getElementById(location.hash.slice(1))?.scrollIntoView();
    }
  }
}

customElements.define('invoice-list', InvoiceList);
