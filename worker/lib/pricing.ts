// The server quote (plan 3, Task 5). Every order amount comes from here, in the order's currency and in minor units; the
// browser never sends a price. POST /api/orders/quote shows it, POST /api/orders freezes it on the order.
//
// Per line: list price (the live settings' `prices`, plan 4) → tax per line (P7). The payback guarantee is
// offered when the monthly model spend reaches the size's threshold (the settings' `guarantee.minSpend`, the same number in the
// order's currency, QA1); the spend is the largest of
//   'estimate' — the dollar view's estimate from the runs and model the client entered (workflows.runs_per_month),
//   'n8n'      — the same estimate with the runs read from n8n executions (workflows.n8n_runs_per_month, Task 15),
//   'stated'   — the monthly spend the client states in the order dialog (proof uploaded later, Task 8).
// The order currency is the billing row's (QA19). A size without a minimum spend is never offered (L by default). Settings are
// read once per request (currentSettings); an order freezes the amounts, so a later Save never moves it (Review Focus 1). A
// workflow keeps the size stored at its last scan (design: stored sizes do not move with the limits), so orderableRows reads it. VIES is never called here: a stored vies_valid null counts as not valid (P43); order creation asks
// VIES once and refuses the order while it does not answer (QA44, worker/lib/orders.ts).
import type { Db, Env } from '../env';
import { currencyFor, type Currency } from '../../src/lib/currency';
import { MAX_STATED_SPEND, type BuyerKind, type ServerQuote, type ServerQuoteLine, type SpendBasis } from '../../src/lib/orderView';
import { availableCurrencies, guaranteeCovered, guaranteeMinSpend, toMinor } from '../../src/lib/quoteView';
import type { Settings } from '../../src/lib/settings';
import { currentSettings } from './settings';
import type { N8nWorkflow, ScanResult } from '../../src/lib/scanner/scan';
import { estimatedMonthlySpend } from '../../src/lib/spend';
import { HttpError } from './http';
import { isBlockedCountry } from '../../src/lib/countries';
import { taxForLines, taxTreatment } from './tax';

export type { ServerQuote, ServerQuoteLine };

/** A refused quote or order request: 400 (bad input, not orderable), 404 (not the caller's workflow), 409 (no billing). */
export class QuoteError extends HttpError {
  override name = 'QuoteError';
}

export type QuoteInput = { workflowIds: string[]; currency: Currency; statedMonthlySpend?: number };

/** Most workflows in one order (the same cap as one upload). */
export const MAX_ORDER_WORKFLOWS = 50;
/** Largest stated monthly spend accepted, in major units (the dialog's field uses the same cap). */
export { MAX_STATED_SPEND };

/**
 * Reads `{ workflowIds, currency, statedMonthlySpend? }` from a request body. Any other field (a price, an amount, a
 * guarantee) is ignored. `prices`: the live settings' (a currency not set for every size is refused). Throws QuoteError 400
 * `bad_currency` or `bad_request`.
 */
export function parseQuoteInput(body: unknown, prices: Settings['prices']): QuoteInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new QuoteError(400, 'bad_request');
  const b = body as Record<string, unknown>;
  if (typeof b.currency !== 'string' || !(availableCurrencies(prices) as string[]).includes(b.currency)) throw new QuoteError(400, 'bad_currency');
  const ids = b.workflowIds;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_ORDER_WORKFLOWS) throw new QuoteError(400, 'bad_request');
  if (!ids.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 64)) throw new QuoteError(400, 'bad_request');
  if (new Set(ids).size !== ids.length) throw new QuoteError(400, 'bad_request');
  const input: QuoteInput = { workflowIds: ids as string[], currency: b.currency as Currency };
  const s = b.statedMonthlySpend;
  if (s !== undefined && s !== null) {
    if (typeof s !== 'number' || !Number.isFinite(s) || s < 0 || s > MAX_STATED_SPEND) throw new QuoteError(400, 'bad_request');
    input.statedMonthlySpend = s;
  }
  return input;
}

/** The billing row as the quote and the order snapshot need it. */
export type BillingRow = {
  /** The order currency (QA19): the billing row's currency, set from the country. */
  currency: Currency;
  /** Plan 3b: a business (company name, optional VAT number) or a private person (full name, no VAT fields). */
  kind: BuyerKind; companyName: string | null; fullName: string | null;
  vatId: string | null; viesValid: boolean | null; viesCheckedAt: number | null; viesRequestId: string | null; billingEmail: string; country: string;
  addressLine1: string | null; addressLine2: string | null; city: string | null; postcode: string | null; region: string | null;
};
const BILLING_COLUMNS =
  'kind, company_name as "companyName", full_name as "fullName", vat_id as "vatId", vies_valid as "viesValid", vies_checked_at as "viesCheckedAt", ' +
  'vies_request_id as "viesRequestId", billing_email as "billingEmail", ' +
  'country, address_line1 as "addressLine1", address_line2 as "addressLine2", city, postcode, region, currency';

export async function loadBilling(db: Db, userId: string): Promise<BillingRow | null> {
  const row = await db.prepare(`select ${BILLING_COLUMNS} from billing where user_id = ?`).bind(userId).first<Omit<BillingRow, 'currency'> & { currency: Currency | null }>();
  if (!row) return null;
  const country = row.country.trim();
  return { ...row, country, currency: row.currency ?? currencyFor(country) };
}

/**
 * QA19: an order is priced, charged and invoiced in one currency, the billing row's. A request in another currency (a page
 * loaded before the billing details changed) is 400 `currency_mismatch`, so no mixed order can be created.
 */
export function checkCurrency(input: QuoteInput, billing: BillingRow): void {
  if (input.currency !== billing.currency) throw new QuoteError(400, 'currency_mismatch');
}

type WorkflowRow = {
  id: string; name: string; fileName: string | null; size: string | null; hotspots: number | null; resultJson: string | null; r2Key: string | null;
  runs: number | null; agentModel: string | null; n8nRuns: number | null;
};

/** One of the caller's workflows that can be ordered at a fixed price (S, M or L with at least one hotspot). */
export type OrderableRow = WorkflowRow & { size: 'S' | 'M' | 'L' };

/**
 * The caller's workflows for `ids`, in order. Any id that is not the caller's (another account's, or gone) is 404 for the
 * whole request; a custom-size, no-AI or hotspot-free workflow is 400 `not_orderable`.
 */
export async function orderableRows(env: Env, userId: string, ids: string[]): Promise<OrderableRow[]> {
  const marks = ids.map(() => '?').join(', ');
  const { results } = await env.DB.prepare(
    `select id, name, file_name as "fileName", size, hotspots, result_json as "resultJson", r2_key as "r2Key", runs_per_month as "runs",
       agent_model as "agentModel", n8n_runs_per_month as "n8nRuns" from workflows where user_id = ? and id in (${marks})`,
  ).bind(userId, ...ids).all<WorkflowRow>();
  const byId = new Map(results.map((r) => [r.id, r]));
  const rows = ids.map((id) => byId.get(id));
  if (rows.some((r) => !r)) throw new QuoteError(404, 'not_found');
  for (const r of rows as WorkflowRow[]) {
    if ((r.size !== 'S' && r.size !== 'M' && r.size !== 'L') || (r.hotspots ?? 0) < 1) throw new QuoteError(400, 'not_orderable');
  }
  return rows as OrderableRow[];
}

/**
 * The quote for `input` with the given billing row (order creation passes the row it froze in the snapshot, the rows it
 * has already checked and the settings it read), at the live settings' prices and guarantee thresholds.
 */
export async function quoteWith(
  env: Env, userId: string, input: QuoteInput, billing: BillingRow, checked?: OrderableRow[], live?: Settings,
): Promise<ServerQuote> {
  checkCurrency(input, billing);
  const settings = live ?? (await currentSettings(env));
  // A Save between the request's parse and here may have dropped the currency for a size: refused, never priced at null.
  if (!(availableCurrencies(settings.prices) as string[]).includes(input.currency)) throw new QuoteError(400, 'bad_currency');
  const rows = checked ?? (await orderableRows(env, userId, input.workflowIds));

  const tax = taxTreatment({ kind: billing.kind, country: billing.country, vatId: billing.vatId, viesValid: billing.viesValid });
  const priced = await Promise.all(rows.map(async (r) => {
    const size = r.size;
    const unitMinor = toMinor(settings.prices[size][input.currency] as number);
    return { r, size, unitMinor, amountMinor: unitMinor, guarantee: await guaranteeFor(env, r, size, input, settings) };
  }));
  const { perLine, total: taxMinor } = taxForLines(priced.map((p) => p.amountMinor), tax.ratePct);
  const lines: ServerQuoteLine[] = priced.map((p, i) => ({
    workflowId: p.r.id, name: p.r.fileName || p.r.name, size: p.size, unitMinor: p.unitMinor, amountMinor: p.amountMinor,
    taxMinor: perLine[i]!, guarantee: p.guarantee,
  }));
  const subtotalMinor = lines.reduce((s, l) => s + l.unitMinor, 0);
  const netMinor = lines.reduce((s, l) => s + l.amountMinor, 0);
  return { lines, subtotalMinor, netMinor, tax, taxMinor, totalMinor: netMinor + taxMinor };
}

/** The guarantee of one line: the largest known spend and where it came from (estimate, then n8n, then stated on a tie). */
async function guaranteeFor(env: Env, r: WorkflowRow, size: 'S' | 'M' | 'L', input: QuoteInput, settings: Settings): Promise<ServerQuoteLine['guarantee']> {
  const min = guaranteeMinSpend(size, settings);
  const candidates: [SpendBasis, number | null][] = [];
  if (r.runs !== null || r.n8nRuns !== null) {
    const scan = await scanOf(env, r);
    if (scan) {
      candidates.push(['estimate', estimatedMonthlySpend(scan.wf, scan.result, r.runs, r.agentModel)]);
      candidates.push(['n8n', estimatedMonthlySpend(scan.wf, scan.result, r.n8nRuns, r.agentModel)]);
    }
  }
  candidates.push(['stated', input.statedMonthlySpend ?? null]);
  let best: [SpendBasis, number] | null = null;
  for (const [basis, v] of candidates) if (v !== null && (best === null || v > best[1])) best = [basis, v];
  return {
    minMinor: min === null ? null : toMinor(min),
    offered: best !== null && guaranteeCovered(size, best[1], settings),
    basis: best ? best[0] : null,
    monthlyMinor: best ? toMinor(best[1]) : null,
  };
}

/** The stored sanitized workflow and scan of a row; null when either is missing or unreadable (no estimate then). */
async function scanOf(env: Env, r: WorkflowRow): Promise<{ wf: N8nWorkflow; result: ScanResult } | null> {
  if (!r.r2Key || !r.resultJson) return null;
  try {
    const obj = await env.FILES.get(r.r2Key);
    if (!obj) return null;
    return { wf: await obj.json<N8nWorkflow>(), result: JSON.parse(r.resultJson) as ScanResult };
  } catch {
    return null;
  }
}

/**
 * A billing country we do not sell to (BLOCKED_COUNTRIES): QuoteError 400 `country_not_served`. Every order path (the quote,
 * createOrder, a quote's acceptance) calls it right after loading the billing row, before VIES, pricing or Stripe.
 */
export function refuseBlockedCountry(billing: Pick<BillingRow, 'country'>): void {
  if (isBlockedCountry(billing.country)) throw new QuoteError(400, 'country_not_served');
}

/**
 * POST /api/orders/quote: the quote for the caller's own workflows. Throws QuoteError (404, 400 incl. `currency_mismatch` and
 * `country_not_served`, 409 `billing_required`).
 */
export async function serverQuote(env: Env, userId: string, input: QuoteInput): Promise<ServerQuote> {
  const billing = await loadBilling(env.DB, userId);
  if (!billing) throw new QuoteError(409, 'billing_required');
  refuseBlockedCountry(billing);
  return quoteWith(env, userId, input, billing);
}
