// Holded, the invoice of record (plan 3, Task 7; R3). API v2 (`/api/v2/...`, Bearer key): v1 is deprecated. Every call goes
// through env.OUTBOUND.fetch (P43); the test-only HOLDED_API_URL (TEST_HOOKS=1 only) moves the base, path prefix included.
//
// Step 0 (PF3), from Holded's API reference (December 2026): documents can carry free text (`description`, `notes`,
// `custom_fields`, `tags`) but have no reference field that a list call can filter on. `GET /api/v2/invoices` filters by
// contact, status, dates and approval only; the legacy v1 list filters by timestamps, contact, paid and billed only. So the
// `holded-invoice` job (worker/lib/invoiceJob.ts) takes the marker path: `holded_invoice_started_at` before the create
// call, and an admin escalation (never a blind re-create) when a run finds the marker without an invoice id.
//
// Amounts: Holded takes and returns decimals in the document's currency; the order keeps minor units. Every amount here
// is converted at the edge (`decimal`, `minorOf`). Tax per line (P7): each line carries its tax key and Holded computes the
// line's tax itself; the job checks the draft's total against the order's before approving it (approving assigns the legal
// number), and stops for a person on a mismatch (Task 8 carry-over).
// Payment state is read from `payments_pending`: an absent or malformed field is a HoldedError, never "paid" (fail closed).
// Errors: HoldedError with the HTTP status (0 for a network failure or timeout) and the operation; nothing else is logged,
// never a body (Holded's messages can quote what we sent).
import type { Env } from '../env';
import { HttpError } from './http';
import type { BillingSnapshot, Order, OrderLine } from './orders';
import { stripeLineName } from './stripe';
import type { TaxTreatment } from './tax';
import { madridDate } from './workdays';
import { buyerName } from '../../src/lib/orderView';

/** Per request. A job run has room for many (JOB_TIMEOUT_MS is 120 s). */
export const HOLDED_TIMEOUT_MS = 10_000;

/**
 * Holded tax keys per treatment. Spanish IVA 21% is `s_iva_21`. The 0% treatments send no key: the printed note (body)
 * states the legal ground. Launch check (docs/launch.md, Task 16): list the account's keys with
 * `GET /api/v2/taxes/keys-by-country?country=ES` and confirm with the gestor whether reverse-charge and not-subject sales
 * should carry a dedicated 0% key for the VAT returns (models 303/349).
 */
export const TAX_KEYS: Record<TaxTreatment['kind'], string[]> = {
  'spanish-vat': ['s_iva_21'],
  'reverse-charge': [],
  'not-subject': [],
};

/** A Holded call failed: `status` is the HTTP status (0: network, timeout), `op` names the call. No message from Holded. */
export class HoldedError extends Error {
  override name = 'HoldedError';
  constructor(
    readonly status: number,
    readonly op: string,
  ) {
    super(`holded ${op} failed (${status})`);
  }
}

/**
 * creditNote posted the document (Holded has it, with this id) but approving it or reading its number failed. The caller saves
 * `docId` before it lets the error through, so the retry continues from the id and never posts a second one. (Invoices are
 * created as drafts and approved by the job in a separate step, so they never need it.)
 */
export class InvoiceCreatedError extends Error {
  override name = 'InvoiceCreatedError';
  constructor(
    readonly docId: string,
    override readonly cause: unknown,
  ) {
    super('invoice created, finishing failed');
  }
}

/** 690 cents → "6.90"; 69000 → "690.00" (no float arithmetic). Non-negative integers only. */
export function decimal(minor: number): string {
  if (!Number.isInteger(minor) || minor < 0) throw new RangeError('minor units must be a non-negative integer');
  return `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, '0')}`;
}

/** Holded's decimal (number or string) → minor units. */
export const minorOf = (v: unknown): number => Math.round(Number(v ?? 0) * 100);

/** Epoch ms → the Madrid calendar date, YYYY-MM-DD (the invoice and payment date). */
export const madridDay = madridDate;

/** A Holded decimal that must be there: a finite number, or a numeric string → minor units; anything else → null. */
const strictMinor = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.round(n * 100) : null;
};

/**
 * A credit-note draft whose total in Holded is not the total of the lines sent (net + per-line tax, `creditTotalMinor`). It
 * was NOT approved (approving assigns the legal number): the caller saves `docId`, so a re-run never posts a second one, and
 * stops for a person (refund-attention, reason `credit-total`). The same check as the invoice job's draft total.
 */
export class CreditNoteTotalError extends Error {
  override name = 'CreditNoteTotalError';
  constructor(
    readonly docId: string,
    readonly expectedMinor: number,
    readonly holdedMinor: number,
  ) {
    super('credit note draft total differs');
  }
}

export type DocType = 'invoice' | 'creditnote';
const PATH: Record<DocType, string> = { invoice: 'invoices', creditnote: 'credit-notes' };

/**
 * What the job needs to know about an invoice in Holded. `paid`: a draft is never paid; an approved document is paid when
 * Holded says `completed` or nothing is pending.
 */
export type HoldedInvoice = { docId: string; number: string | null; draft: boolean; totalMinor: number; paid: boolean };

export interface Holded {
  /** Creates the Holded contact for the billing snapshot, or updates `existingId` (a previous order's) with it. */
  upsertContact(snapshot: BillingSnapshot, existingId?: string | null): Promise<string>;
  /**
   * Posts the invoice for a paid order as a DRAFT (no number yet) to the contact on `order.holdedContactId`, in the
   * HOLDED_SERIES_ID series: one line per order line, named and described as on Stripe (R2), at its frozen amount, with the
   * treatment's tax key (P7) and the treatment's note printed on the invoice. The job checks the draft's total before
   * finishInvoice approves it. Holded has no reference field that can be searched (Step 0): the order number goes into the
   * invoice's description for a person to find.
   */
  createInvoice(order: Order, lines: OrderLine[], snapshot: BillingSnapshot, tax: TaxTreatment): Promise<{ docId: string }>;
  /** Approves the invoice if it is still a draft and returns its number (assigned by the series). */
  finishInvoice(docId: string): Promise<{ docId: string; number: string }>;
  /** The invoice's state. An approved invoice without a readable `payments_pending` (and not `completed`): HoldedError. */
  getInvoice(docId: string): Promise<HoldedInvoice>;
  /** Records a payment of `amountMinor` (in `currency`) on `at` into HOLDED_TREASURY_ID. */
  markPaid(docId: string, amountMinor: number, at: number, currency: Order['currency']): Promise<void>;
  /** The document's PDF (P31). Fetched on demand, never stored (R16). */
  pdf(docType: DocType, docId: string): Promise<Uint8Array>;
  /**
   * A credit note for a refund of `amountMinor` (VAT included) of the order, approved (Task 11). Holded API v2 (checked
   * December 2026): `POST /api/v2/credit-notes` has no field that links the credit note to the invoice it corrects, so the
   * invoice number goes into `description` and `notes`. Numbering: HOLDED_CREDIT_SERIES_ID as `number_line_id` when it is
   * set, else Holded's default credit-note series (QA34). The lines come from creditLines (QA35): taxed lines carry the
   * treatment's tax key and Holded computes their tax per line; an untaxed line (the 0.01 rounding) carries none. Posting
   * succeeded but approving or reading the number failed: InvoiceCreatedError with the id, so the caller finishes that one
   * (finishCreditNote). Before approving, the draft's total is read and compared with creditTotalMinor of the lines; a
   * mismatch is CreditNoteTotalError (with the id) and the draft stays unapproved.
   */
  creditNote(order: Order, refund: { at: number; lines: CreditLine[] }): Promise<{ docId: string; number: string }>;
  /**
   * Approves the credit note if it is still a draft and returns its number. A draft whose total is not `expectedMinor` is
   * not approved: CreditNoteTotalError.
   */
  finishCreditNote(docId: string, expectedMinor: number): Promise<{ docId: string; number: string }>;
}

/** One credit-note line: its name and description, its net in minor units, and whether the treatment's tax applies to it. */
export type CreditLine = { name: string; description?: string | null; netMinor: number; taxed: boolean };

/** What Holded adds to a taxed line of `netMinor` at `ratePct`: the tax rounded per line, as on the invoice (P7). */
export const lineTax = (netMinor: number, ratePct: number): number => Math.round((netMinor * ratePct) / 100);

/**
 * What a credit note of `lines` totals once Holded adds the tax: each line's net plus, on a taxed line, its tax at the order's
 * rate rounded per line (P7). The order's rate is 0 for the 0% treatments, which send no tax key.
 */
export const creditTotalMinor = (order: Pick<Order, 'taxRatePct'>, lines: readonly CreditLine[]): number =>
  lines.reduce((sum, l) => sum + l.netMinor + (l.taxed ? lineTax(l.netMinor, order.taxRatePct) : 0), 0);

/**
 * The lines of a credit note that refunds `amountMinor` (VAT included) as one free-form amount (QA35): the largest net whose
 * total (net + its tax) is not above the refund, then, when that total is one unit short (at 21% some totals have no net:
 * 10,000 falls between 9,999 and 10,001), a 0.01 "Rounding" line without tax, so the credit note's total is the refund.
 * The walk starts one above floor(amount × 100 / (100 + rate)): a tax that rounds down lets that net reach the amount exactly
 * (12,200 at 21%: 10,083 + 2,117), and no larger net can, since net + its tax ≥ net × (1 + rate/100) − 0.5.
 */
export function amountCreditLines(name: string, amountMinor: number, ratePct: number): CreditLine[] {
  let net = Math.floor((amountMinor * 100) / (100 + ratePct)) + 1;
  while (net > 0 && net + lineTax(net, ratePct) > amountMinor) net--;
  const rest = amountMinor - net - lineTax(net, ratePct);
  return [{ name, netMinor: net, taxed: true }, ...(rest > 0 ? [{ name: 'Rounding', netMinor: rest, taxed: false }] : [])];
}

/** The Holded client for this env; 503 `unavailable` while HOLDED_API_KEY, HOLDED_SERIES_ID or HOLDED_TREASURY_ID is unset. */
export function holdedFor(
  env: Pick<Env, 'HOLDED_API_KEY' | 'HOLDED_SERIES_ID' | 'HOLDED_TREASURY_ID' | 'OUTBOUND'> & Partial<Pick<Env, 'HOLDED_CREDIT_SERIES_ID'>>,
): Holded {
  if (!env.HOLDED_API_KEY || !env.HOLDED_SERIES_ID || !env.HOLDED_TREASURY_ID) throw new HttpError(503, 'unavailable');
  const base = `${env.OUTBOUND.holded.replace(/\/+$/, '')}/api/v2`;

  async function send(op: string, method: string, path: string, body?: object): Promise<Response> {
    let res: Response;
    try {
      res = await env.OUTBOUND.fetch(`${base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${env.HOLDED_API_KEY}`,
          accept: op.endsWith('-pdf') ? 'application/pdf, application/json' : 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(HOLDED_TIMEOUT_MS),
      });
    } catch {
      throw new HoldedError(0, op);
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new HoldedError(res.status, op);
    }
    return res;
  }
  const call = async <T>(op: string, method: string, path: string, body?: object): Promise<T> => {
    const res = await send(op, method, path, body);
    const text = await res.text();
    try {
      return (text ? JSON.parse(text) : {}) as T;
    } catch {
      // `approve` answers plain text ("Invoice approved").
      return {} as T;
    }
  };

  // A private person (plan 3b) is a person contact named by full name, with no tax code or VAT number; a business is a company
  // with its VAT number as the code (and as the VAT number on a reverse-charge invoice).
  const contactBody = (s: BillingSnapshot) => {
    const person = s.kind === 'private';
    return {
      name: buyerName(s),
      code: person ? null : s.vatId,
      vat_number: !person && s.tax.kind === 'reverse-charge' ? s.vatId : null,
      email: s.billingEmail,
      type: 'client',
      is_person: person,
      bill_address: {
        address: [s.addressLine1, s.addressLine2].filter(Boolean).join(', '),
        city: s.city ?? '',
        postal_code: s.postcode ?? '',
        province: s.region ?? '',
        country_code: s.country,
      },
    };
  };

  /** A document as Holded shows it; `pendingMinor` is null when Holded did not give a readable `payments_pending`. */
  const readDoc = async (type: DocType, docId: string) => {
    const op = `${type}-get`;
    const d = await call<{ id?: string; document_number?: string | null; draft?: boolean | null; total?: unknown; payments_pending?: unknown; status?: string }>(
      op, 'GET', `/${PATH[type]}/${encodeURIComponent(docId)}`);
    const totalMinor = strictMinor(d.total);
    if (totalMinor === null) throw new HoldedError(200, `${op}-total`);
    return { docId, number: d.document_number || null, draft: d.draft === true, totalMinor, completed: d.status === 'completed', pendingMinor: strictMinor(d.payments_pending) };
  };

  /** The invoice's state. Fail closed: an approved invoice whose pending amount Holded does not give is an error, not "paid". */
  const invoiceState = async (docId: string): Promise<HoldedInvoice> => {
    const d = await readDoc('invoice', docId);
    let paid = false;
    if (!d.draft) {
      if (d.completed) paid = true;
      else if (d.pendingMinor === null) throw new HoldedError(200, 'invoice-get-payments');
      else paid = d.totalMinor > 0 && d.pendingMinor <= 0;
    }
    return { docId, number: d.number, draft: d.draft, totalMinor: d.totalMinor, paid };
  };

  /** Approves the draft (unless approved already) and returns its number; with `expectedMinor`, only a draft of that total. */
  const finish = async (type: DocType, docId: string, expectedMinor?: number): Promise<{ docId: string; number: string }> => {
    let doc = await readDoc(type, docId);
    if (doc.draft) {
      if (expectedMinor !== undefined && Math.abs(doc.totalMinor) !== expectedMinor) throw new CreditNoteTotalError(docId, expectedMinor, Math.abs(doc.totalMinor));
      await call(`${type}-approve`, 'POST', `/${PATH[type]}/${encodeURIComponent(docId)}/approve`);
      doc = await readDoc(type, docId);
    }
    if (!doc.number) throw new HoldedError(200, `${type}-number`);
    return { docId, number: doc.number };
  };

  const createDoc = async (type: DocType, body: object, expectedMinor: number): Promise<{ docId: string; number: string }> => {
    const made = await call<{ id?: string }>(`${type}-create`, 'POST', `/${PATH[type]}`, body);
    if (!made.id) throw new HoldedError(201, `${type}-create`);
    try {
      return await finish(type, made.id, expectedMinor);
    } catch (err) {
      // The total check carries the id itself; anything else after the post: the id, so the retry finishes that one.
      if (err instanceof CreditNoteTotalError) throw err;
      throw new InvoiceCreatedError(made.id, err);
    }
  };

  return {
    async upsertContact(snapshot, existingId) {
      if (existingId) {
        try {
          await call('contact-update', 'PUT', `/contacts/${encodeURIComponent(existingId)}`, contactBody(snapshot));
          return existingId;
        } catch (err) {
          // Removed in Holded since: make a new one. Any other failure is a failure.
          if (!(err instanceof HoldedError && err.status === 404)) throw err;
        }
      }
      const made = await call<{ id?: string }>('contact-create', 'POST', '/contacts', contactBody(snapshot));
      if (!made.id) throw new HoldedError(201, 'contact-create');
      return made.id;
    },

    async createInvoice(order, lines, snapshot, tax) {
      if (!order.holdedContactId) throw new Error('order has no Holded contact');
      const at = order.paidAt ?? Date.now();
      const made = await call<{ id?: string }>('invoice-create', 'POST', '/invoices', {
        contact_id: order.holdedContactId,
        contact_name: buyerName(snapshot),
        number_line_id: env.HOLDED_SERIES_ID,
        date: madridDay(at),
        currency: order.currency,
        language: 'en',
        // Reference for a person searching Holded (no API filter exists for it).
        description: `Order #${order.number}`,
        // The treatment's legal note, printed on the invoice; Spanish IVA needs none.
        body: tax.note,
        items: lines.map((l) => ({
          name: stripeLineName(l),
          description: null,
          units: 1,
          price: decimal(l.amountMinor),
          taxes: TAX_KEYS[tax.kind],
        })),
      });
      if (!made.id) throw new HoldedError(201, 'invoice-create');
      return { docId: made.id };
    },

    finishInvoice: (docId) => finish('invoice', docId),

    getInvoice: invoiceState,

    async markPaid(docId, amountMinor, at, currency) {
      await call('invoice-pay', 'POST', `/invoices/${encodeURIComponent(docId)}/payments`, {
        amount: decimal(amountMinor),
        currency,
        treasury_id: env.HOLDED_TREASURY_ID,
        date: madridDay(at),
        description: 'Stripe',
      });
    },

    async pdf(docType, docId) {
      const res = await send(`${docType}-pdf`, 'GET', `/${PATH[docType]}/${encodeURIComponent(docId)}/pdf`);
      const type = res.headers.get('content-type') ?? '';
      // The reference documents a binary PDF; its own example shows a JSON string (base64). Accept both.
      if (type.includes('json')) {
        const j = (await res.json()) as unknown;
        const b64 = typeof j === 'string' ? j : (j as { data?: unknown })?.data;
        if (typeof b64 !== 'string') throw new HoldedError(200, `${docType}-pdf`);
        return new Uint8Array(Buffer.from(b64, 'base64'));
      }
      return new Uint8Array(await res.arrayBuffer());
    },

    creditNote(order, refund) {
      if (!order.holdedContactId) throw new Error('order has no Holded contact');
      const tax = order.billingSnapshot.tax;
      const series = env.HOLDED_CREDIT_SERIES_ID?.trim();
      return createDoc('creditnote', {
        contact_id: order.holdedContactId,
        // The invoice's contact, named as on the invoice (the company, or a private person's full name).
        contact_name: buyerName(order.billingSnapshot),
        ...(series ? { number_line_id: series } : {}),
        date: madridDay(refund.at),
        currency: order.currency,
        language: 'en',
        description: `Refund, order #${order.number}${order.holdedInvoiceNumber ? `, invoice ${order.holdedInvoiceNumber}` : ''}`,
        // The invoice this corrects (no API field links them, see the interface).
        notes: order.holdedInvoiceNumber ? `Corrects invoice ${order.holdedInvoiceNumber}.` : null,
        body: tax.note,
        items: refund.lines.map((l) => ({ name: l.name, description: l.description ?? null, units: 1, price: decimal(l.netMinor), taxes: l.taxed ? TAX_KEYS[tax.kind] : [] })),
      }, creditTotalMinor(order, refund.lines));
    },

    finishCreditNote: (docId, expectedMinor) => finish('creditnote', docId, expectedMinor),
  };
}
