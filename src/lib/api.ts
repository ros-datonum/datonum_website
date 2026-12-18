// Browser client for the API's /api/auth routes. Same origin: the API serves /api on datonum.com.
import { safeReturnPath } from './authView';
import type { BuyerKind, InvoiceItem, OrderDetail, QuoteItem, ServerQuote } from './orderView';
import type { N8nState } from './n8nView';

export type SessionUser = { id: string; email: string; name: string | null; company: string | null };

export type ApiErrorCode = 'bad_email' | 'too_many' | 'mail_failed' | 'wrong_code' | 'expired' | 'signed_out' | 'too_many_workflows' | 'too_large' | 'not_found' | 'bad_request' | 'email_in_use' | 'same_email' | 'not_linked' | 'company_required' | 'name_required' | 'bad_country' | 'bad_vat_id' | 'billing_required' | 'not_orderable' | 'terms_required' | 'bad_currency' | 'currency_mismatch' | 'not_payable' | 'already_paid' | 'busy' | 'session_mismatch' | 'stripe_unavailable' | 'unavailable' | 'bad_file' | 'confirm_required' | 'not_accepting_inputs' | 'not_accepting_proof' | 'not_needed' | 'too_many_files' | 'not_delivered' | 'claim_open' | 'not_eligible' | 'inputs_received' | 'not_cancellable' | 'active_order' | 'claim_window_open' | 'quote_accepted' | 'quote_expired' | 'bad_n8n_url' | 'n8n_key' | 'n8n_unreachable' | 'not_connected' | 'not_n8n' | 'not_on_order' | 'vies_unavailable' | 'withdrawal_consent_required' | 'not_withdrawable' | 'terms_changed' | 'country_not_served' | 'network' | 'server_error';

/** A failed API call. `network` covers an unreachable API (offline, or the static nginx-only preview that has no /api). */
export class ApiError extends Error {
  constructor(
    readonly code: ApiErrorCode,
    readonly status: number,
    readonly retryAfter?: number,
    /** The n8n guard's reason with `bad_n8n_url` and `n8n_unreachable` (src/lib/n8nView.ts words it). */
    readonly reason?: string,
  ) {
    super(code);
    this.name = 'ApiError';
  }
}

export async function call<T>(path: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
  let res: Response;
  try {
    res = await fetch(path, { credentials: 'same-origin', ...init });
  } catch {
    throw new ApiError('network', 0);
  }
  const type = res.headers.get('content-type') ?? '';
  if (res.status === 204) return { status: 204, body: undefined as T };
  if (!type.includes('application/json')) throw new ApiError('network', res.status);
  return { status: res.status, body: (await res.json().catch(() => ({}))) as T };
}

export function post<T>(path: string, data?: unknown) {
  return call<T>(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(data ?? {}),
  });
}

const KNOWN: ApiErrorCode[] = ['bad_email', 'too_many', 'mail_failed', 'wrong_code', 'expired', 'signed_out', 'too_many_workflows', 'too_large', 'not_found', 'bad_request', 'email_in_use', 'same_email', 'not_linked', 'company_required', 'name_required', 'bad_country', 'bad_vat_id', 'billing_required', 'not_orderable', 'terms_required', 'bad_currency', 'currency_mismatch', 'not_payable', 'already_paid', 'busy', 'session_mismatch', 'stripe_unavailable', 'unavailable', 'bad_file', 'confirm_required', 'not_accepting_inputs', 'not_accepting_proof', 'not_needed', 'too_many_files', 'not_delivered', 'claim_open', 'not_eligible', 'inputs_received', 'not_cancellable', 'active_order', 'claim_window_open', 'quote_accepted', 'quote_expired', 'bad_n8n_url', 'n8n_key', 'n8n_unreachable', 'not_connected', 'not_n8n', 'not_on_order', 'vies_unavailable', 'withdrawal_consent_required', 'not_withdrawable', 'terms_changed', 'country_not_served'];

export function fail(status: number, body: { error?: string; retryAfter?: number; reason?: string }): never {
  const code = KNOWN.find((k) => k === body.error) ?? 'server_error';
  throw new ApiError(code, status, typeof body.retryAfter === 'number' ? body.retryAfter : undefined, typeof body.reason === 'string' ? body.reason : undefined);
}

/** Asks for a sign-in code by email. Resolves with the seconds to wait before another request. */
export async function requestCode(email: string): Promise<{ resendAfter: number }> {
  const { status, body } = await post<{ resendAfter?: number; error?: string; retryAfter?: number }>('/api/auth/code', { email, purpose: 'sign-in' });
  if (status === 202) return { resendAfter: body.resendAfter ?? 30 };
  return fail(status, body);
}

/** `marketing`: the "tips and offers" box was ticked; the API records it only if this creates the account. */
export async function verifyCode(email: string, code: string, marketing = false): Promise<{ user: SessionUser; created: boolean }> {
  const { status, body } = await post<{ user?: SessionUser; created?: boolean; error?: string }>('/api/auth/verify', { email, code, ...(marketing ? { marketing: true } : {}) });
  if (status === 200 && body.user) return { user: body.user, created: !!body.created };
  return fail(status, body);
}

/** The signed-in user and whether their address is an admin address, or null when signed out. Throws ApiError('network') when the API cannot be reached. */
export async function session(): Promise<{ user: SessionUser; isAdmin: boolean } | null> {
  const { status, body } = await call<{ user?: SessionUser; isAdmin?: boolean; error?: string }>('/api/auth/me', { headers: { accept: 'application/json' } });
  if (status === 200 && body.user) return { user: body.user, isAdmin: body.isAdmin === true };
  if (status === 401) return null;
  return fail(status, body);
}

/** The signed-in user, or null when signed out. Throws ApiError('network') when the API cannot be reached. */
export async function me(): Promise<SessionUser | null> {
  return (await session())?.user ?? null;
}

export async function signOut(): Promise<void> {
  await post('/api/auth/sign-out');
}

/** Where a signed-out visitor goes to sign in, coming back to `path` (path plus query) afterwards. */
export function signInUrl(path: string): string {
  return `/sign-in?return=${encodeURIComponent(safeReturnPath(path))}`;
}

/**
 * Client guard for portal pages. Resolves with the signed-in user; for a signed-out visitor it sends the
 * browser to /sign-in?return=<this page> and never resolves. An unreachable API counts as signed out.
 */
export async function requireSession(): Promise<SessionUser> {
  const user = await me().catch(() => null);
  if (user) return user;
  location.replace(signInUrl(location.pathname + location.search));
  return new Promise<never>(() => {});
}

/**
 * Client guard for /admin pages: like requireSession, and it also resolves with `isAdmin`. A signed-out visitor goes to
 * /sign-in?return=<this page>; a signed-in account that is not an admin gets `isAdmin: false` (the page then shows "Page not found").
 */
export async function requireAdminSession(): Promise<{ user: SessionUser; isAdmin: boolean }> {
  const s = await session().catch(() => null);
  if (s) return s;
  location.replace(signInUrl(location.pathname + location.search));
  return new Promise<never>(() => {});
}

/** One row of the portal's Workflows page (GET /api/workflows). `price` is by currency; null when the size has no fixed price. */
export type WorkflowRow = {
  id: string; name: string; fileName: string; source: string; nodes: number; aiNodes: number; size: string | null; hotspots: number;
  price: Record<'USD' | 'EUR' | 'GBP', number | null>; scannedAt: number; duplicateOf: string | null;
  /** Synced from n8n and changed there after its scan (Task 15). */
  n8nChanged?: boolean;
  /** Synced from n8n: when the last sync read it. */
  syncedAt?: number | null;
};

export async function listWorkflows(): Promise<WorkflowRow[]> {
  const { status, body } = await call<WorkflowRow[] | { error?: string }>('/api/workflows', { headers: { accept: 'application/json' } });
  if (status === 200 && Array.isArray(body)) return body;
  return fail(status, (Array.isArray(body) ? {} : body) as { error?: string });
}

/** GET /api/workflows/:id: the row, the sanitized workflow, the stored scan and the saved dollar inputs. */
export type WorkflowDetail = WorkflowRow & {
  runsPerMonth: number | null; agentModel: string | null; workflow: unknown; result: unknown;
  /** Runs per month read from n8n executions (Task 15) and when; the client's own runsPerMonth wins over it. */
  n8nRunsPerMonth?: number | null; n8nRunsAt?: number | null;
};

export async function getWorkflow(id: string): Promise<WorkflowDetail> {
  const { status, body } = await call<WorkflowDetail & { error?: string }>(`/api/workflows/${encodeURIComponent(id)}`, { headers: { accept: 'application/json' } });
  if (status === 200 && body.id) return body;
  return fail(status, body);
}

/** Saves the dollar inputs of one workflow. `null` clears a value; a field left out is not changed. */
export async function saveEstimateInputs(id: string, inputs: { runsPerMonth?: number | null; agentModel: string | null }): Promise<{ runsPerMonth: number | null; agentModel: string | null }> {
  const { status, body } = await call<{ runsPerMonth?: number | null; agentModel?: string | null; error?: string }>(`/api/workflows/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(inputs),
  });
  if (status === 200) return { runsPerMonth: body.runsPerMonth ?? null, agentModel: body.agentModel ?? null };
  return fail(status, body);
}

export async function deleteWorkflow(id: string): Promise<void> {
  const { status, body } = await call<{ error?: string }>(`/api/workflows/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (status !== 204) fail(status, body);
}

export async function rescanWorkflow(id: string): Promise<WorkflowRow> {
  const { status, body } = await post<WorkflowRow & { error?: string }>(`/api/workflows/${encodeURIComponent(id)}/rescan`);
  if (status === 200) return body;
  return fail(status, body);
}

export type SavedWorkflow = { id: string; key: string; name: string; fileName: string; hotspots: number; size: string | null };

/** The API takes at most 50 workflows and 8 MB per request (worker/routes/workflows.ts); stay under both. */
const CHUNK_ITEMS = 50;
const CHUNK_BYTES = 6 * 1024 * 1024;

/** Splits `items` into runs of at most 50 items and about 6 MB serialized. One item over the byte limit goes alone. */
function chunked<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  let run: T[] = [];
  let bytes = 0;
  for (const it of items) {
    const size = JSON.stringify(it).length;
    if (run.length && (run.length >= CHUNK_ITEMS || bytes + size > CHUNK_BYTES)) {
      out.push(run);
      run = [];
      bytes = 0;
    }
    run.push(it);
    bytes += size;
  }
  if (run.length) out.push(run);
  return out;
}

/**
 * Saves the scanned workflows (sanitized in the browser, sanitized and scanned again by the API) to the signed-in account,
 * in requests of at most 50 workflows and about 6 MB, one after the other. Stops at the first failure and throws its code; rows
 * saved before it stay saved, and a retry replaces them in place. `origin` says who is saving: only the scan block's saves
 * send the report email (Ruling AI), and then one email per request.
 */
export async function saveWorkflows(
  items: { fileName: string; workflow: unknown; facts?: unknown }[],
  currency: 'USD' | 'EUR' | 'GBP',
  origin: 'scan' | 'portal',
): Promise<{ saved: SavedWorkflow[]; replaced: string[] }> {
  const saved: SavedWorkflow[] = [];
  const replaced: string[] = [];
  for (const part of chunked(items)) {
    const { status, body } = await post<{ saved?: SavedWorkflow[]; replaced?: string[]; error?: string }>('/api/workflows', { items: part, source: 'upload', currency, origin });
    if (status !== 200 || !body.saved) return fail(status, body);
    saved.push(...body.saved);
    replaced.push(...(body.replaced ?? []));
  }
  return { saved, replaced };
}

/**
 * Class-A facts of an anonymous scan result (numbers and enums, no text), at most 50 per request. Each item is checked with
 * `classAFactsSchema` first (the same check the API runs), so one bad item cannot make the API reject the whole request.
 * Best effort: a failure is ignored.
 */
export async function sendAnonymousScan(facts: readonly unknown[]): Promise<void> {
  try {
    const { classAFactsSchema } = await import('./scanner/features'); // a lazy chunk: the scan page has it already
    const valid = facts.filter((f) => classAFactsSchema.safeParse(f).success);
    for (let i = 0; i < valid.length; i += 50) await post('/api/scans/anonymous', { facts: valid.slice(i, i + 50) });
  } catch {
    /* nobody waits for it */
  }
}

/** Funnel events only the page can see. Best effort: a failure is ignored. */
export async function sendEvent(kind: 'report_opened' | 'dollars_used' | 'order_dialog_opened' | 'custom_quote_requested', workflowId?: string): Promise<void> {
  try {
    await post('/api/events', workflowId === undefined ? { kind } : { kind, workflowId });
  } catch {
    /* nobody waits for it */
  }
}

/** GET /api/me: the profile page's data. */
export type Profile = {
  id: string; email: string; name: string | null; company: string | null;
  productUpdates: boolean; measurementEmails: boolean; identities: { provider: string; email: string | null }[];
  /** "Email activity" (batch 4, item 5): Brevo may link opens and clicks of our emails to this person. Off by default. */
  emailActivity: boolean;
};

export async function getProfile(): Promise<Profile> {
  const { status, body } = await call<Profile & { error?: string }>('/api/me', { headers: { accept: 'application/json' } });
  if (status === 200 && body.id) return body;
  return fail(status, body);
}

export async function saveProfile(patch: Partial<Pick<Profile, 'name' | 'company' | 'productUpdates' | 'measurementEmails' | 'emailActivity'>>): Promise<Profile> {
  const { status, body } = await call<Profile & { error?: string }>('/api/me', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  });
  if (status === 200 && body.id) return body;
  return fail(status, body);
}

/** Sends a code to the new address. Resolves with the seconds to wait before another request. */
export async function requestEmailChange(newEmail: string): Promise<{ resendAfter: number }> {
  const { status, body } = await post<{ resendAfter?: number; error?: string; retryAfter?: number }>('/api/me/email', { newEmail });
  if (status === 202) return { resendAfter: body.resendAfter ?? 30 };
  return fail(status, body);
}

export async function verifyEmailChange(newEmail: string, code: string): Promise<string> {
  const { status, body } = await post<{ email?: string; error?: string }>('/api/me/email/verify', { newEmail, code });
  if (status === 200 && body.email) return body.email;
  return fail(status, body);
}

export type SessionRow = { id: string; device: string | null; place: string | null; lastSeen: number; current: boolean };

export async function listSessions(): Promise<SessionRow[]> {
  const { status, body } = await call<SessionRow[] | { error?: string }>('/api/me/sessions', { headers: { accept: 'application/json' } });
  if (status === 200 && Array.isArray(body)) return body;
  return fail(status, (Array.isArray(body) ? {} : body) as { error?: string });
}

/** Ends every session, this one included. */
export async function signOutEverywhere(): Promise<void> {
  const { status, body } = await call<{ error?: string }>('/api/me/sessions', { method: 'DELETE' });
  if (status !== 204) fail(status, body);
}

export async function disconnectProvider(provider: 'google' | 'microsoft'): Promise<void> {
  const { status, body } = await call<{ error?: string }>(`/api/me/identities/${provider}`, { method: 'DELETE' });
  if (status !== 204) fail(status, body);
}

/**
 * Deletes the account. 409 `active_order` while an order is in progress; 409 `claim_window_open` while a done order can still
 * claim the payback guarantee, unless `forfeitClaim` confirms that deleting ends that right (R17).
 */
export async function deleteAccount(o: { forfeitClaim?: boolean } = {}): Promise<void> {
  const init: RequestInit = o.forfeitClaim
    ? { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ forfeitClaim: true }) }
    : { method: 'DELETE' };
  const { status, body } = await call<{ error?: string }>('/api/me', init);
  if (status !== 204) fail(status, body);
}

/**
 * GET and PUT /api/billing: the account's billing details and the tax treatment they give (worker/lib/tax.ts). A business has a
 * company name (and maybe a VAT number); a private person (plan 3b) has a full name and no company or VAT fields.
 */
export type Billing = {
  kind: BuyerKind; companyName: string | null; fullName: string | null;
  vatId: string | null; viesValid: boolean | null; viesCheckedAt: number | null; viesRequestId: string | null; billingEmail: string; country: string;
  addressLine1: string | null; addressLine2: string | null; city: string | null; postcode: string | null; region: string | null;
  currency: 'USD' | 'EUR' | 'GBP' | null; updatedAt: number | null;
  tax: { kind: 'not-subject' | 'reverse-charge' | 'spanish-vat'; ratePct: 0 | 21; note: string | null };
};
/** PUT /api/billing's body. `kind` defaults to 'business' (company name required); 'private' needs `fullName`, and the API
 * drops any company name or VAT number sent with it. */
export type BillingInput = {
  kind?: BuyerKind; companyName?: string; fullName?: string; vatId?: string; billingEmail: string; country: string; addressLine1: string; addressLine2?: string; city: string; postcode: string; region?: string;
};

/** The saved details, or null before the first save. Every saved row has a billing email (a private one has no company name). */
export async function getBilling(): Promise<Billing | null> {
  const { status, body } = await call<(Billing & { error?: string }) | null>('/api/billing', { headers: { accept: 'application/json' } });
  if (status === 200) return body && body.billingEmail ? body : null;
  return fail(status, body ?? {});
}

export async function saveBilling(input: BillingInput): Promise<Billing> {
  const { status, body } = await call<Billing & { error?: string }>('/api/billing', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (status === 200 && body.billingEmail) return body;
  return fail(status, body);
}

/** POST /api/orders/quote: the server's prices for these workflows (src/lib/orderView.ts ServerQuote). Sends no price. */
export async function quoteOrder(input: { workflowIds: string[]; currency: 'USD' | 'EUR' | 'GBP'; statedMonthlySpend?: number }): Promise<ServerQuote> {
  const { status, body } = await post<ServerQuote & { error?: string }>('/api/orders/quote', input);
  if (status === 200 && Array.isArray(body.lines)) return body;
  return fail(status, body);
}

/**
 * POST /api/orders: freezes the server's quote as an order awaiting payment. `withdrawalConsent` (plan 3b): the
 * WITHDRAWAL_CONSENT version a private person agreed to; the API refuses a private order without it (400
 * `withdrawal_consent_required`) and ignores it for a business. `termsVersion` (plan 4, F-r2): SITE_SETTINGS.termsVersion, the
 * Terms the page showed; 409 `terms_changed` when the live Terms are another version (no order is made).
 */
export async function createOrder(input: { workflowIds: string[]; currency: 'USD' | 'EUR' | 'GBP'; statedMonthlySpend?: number; withdrawalConsent?: string; marketingOptOut?: true; termsVersion: number }): Promise<{ orderId: string }> {
  const { status, body } = await post<{ orderId?: string; error?: string }>('/api/orders', { ...input, acceptTerms: true });
  if (status === 201 && body.orderId) return { orderId: body.orderId };
  return fail(status, body);
}

/**
 * POST /api/marketing/unsubscribe from the /unsubscribe page: `u` and `t` from the link. Resolves when the address is
 * unsubscribed (also when it already was); ApiError `not_found` for a bad link, `too_many` when rate-limited.
 */
export async function unsubscribe(u: string, t: string): Promise<void> {
  const { status, body } = await post<{ ok?: boolean; error?: string; retryAfter?: number }>('/api/marketing/unsubscribe', { u, t });
  if (status === 200 && body.ok) return;
  return fail(status, body);
}

/**
 * POST /api/marketing/email-activity from the /email-activity page: `u` and `t` from the footer link. Resolves when Email
 * activity is off (also when it already was); ApiError `not_found` for a bad link, `too_many` when rate-limited.
 */
export async function stopEmailActivity(u: string, t: string): Promise<void> {
  const { status, body } = await post<{ ok?: boolean; error?: string; retryAfter?: number }>('/api/marketing/email-activity', { u, t });
  if (status === 200 && body.ok) return;
  return fail(status, body);
}

/** GET /api/orders/:id: the owner's view of one order. */
export async function getOrder(id: string): Promise<OrderDetail> {
  const { status, body } = await call<OrderDetail & { error?: string }>(`/api/orders/${encodeURIComponent(id)}`, { headers: { accept: 'application/json' } });
  if (status === 200 && body.id) return body;
  return fail(status, body);
}

/** POST /api/orders/:id/checkout: a Stripe Checkout page for the order (any earlier open one is expired). */
export async function startCheckout(id: string): Promise<{ url: string }> {
  const { status, body } = await post<{ url?: string; error?: string }>(`/api/orders/${encodeURIComponent(id)}/checkout`);
  if (status === 200 && body.url) return { url: body.url };
  return fail(status, body);
}

/** POST /api/orders/:id/live: "It's live". The order's `status` event then updates the page; 409 `not_delivered` when it already went live. */
export async function markLive(id: string): Promise<void> {
  const { status, body } = await post<{ status?: string; error?: string }>(`/api/orders/${encodeURIComponent(id)}/live`);
  if (status === 200 && body.status === 'measuring') return;
  return fail(status, body);
}

/**
 * POST /api/orders/:id/confirm-payment: the server asks Stripe about this session (one call per return from Stripe). A paid
 * order cancelled or refunded since answers `cancelled` / `refunded`: the banner's `order_cancelled` / `order_refunded`.
 */
export async function confirmPayment(id: string, sessionId: string): Promise<'paid' | 'pending' | 'not_paid' | 'order_cancelled' | 'order_refunded'> {
  const { status, body } = await post<{ status?: 'paid' | 'pending' | 'not_paid' | 'cancelled' | 'refunded'; error?: string; retryAfter?: number }>(
    `/api/orders/${encodeURIComponent(id)}/confirm-payment`, { sessionId });
  if (status === 200 && body.status) return body.status === 'cancelled' ? 'order_cancelled' : body.status === 'refunded' ? 'order_refunded' : body.status;
  return fail(status, body);
}

/** POST /api/orders/:id/cancel: cancels a paid order before its inputs and refunds it (409 `inputs_received` once they arrived). */
export async function cancelOrder(id: string): Promise<void> {
  const { status, body } = await post<{ status?: string; error?: string }>(`/api/orders/${encodeURIComponent(id)}/cancel`);
  if (status === 200 && body.status === 'cancelled') return;
  return fail(status, body);
}

/**
 * POST /api/orders/:id/withdraw (plan 3b, Task 6): a private person withdraws from the order (no body). 409 `not_withdrawable`
 * once the last day has passed, the work was delivered, or the order is no longer open.
 */
export async function withdrawOrder(id: string): Promise<void> {
  const { status, body } = await post<{ status?: string; error?: string }>(`/api/orders/${encodeURIComponent(id)}/withdraw`);
  if (status === 200 && body.status === 'cancelled') return;
  return fail(status, body);
}

/** POST /api/orders/:id/claim: asks for the payback guarantee refund (409 `not_eligible` or `claim_open`). */
export async function fileClaim(id: string, message: string): Promise<void> {
  const { status, body } = await post<{ claimId?: string; error?: string }>(`/api/orders/${encodeURIComponent(id)}/claim`, message.trim() ? { message } : {});
  if (status === 200 && body.claimId) return;
  return fail(status, body);
}

/**
 * GET /api/orders: every order of the account with its details, newest first, its open custom quotes (the Orders page, Tasks 8
 * and 13) and `buyer`, the billing row’s kind now (null without billing details; plan 3b), and `email`, the account’s (Task 6).
 */
export async function listOrders(): Promise<{ orders: OrderDetail[]; quotes: QuoteItem[]; buyer: BuyerKind | null; email: string | null }> {
  const { status, body } = await call<{ orders?: OrderDetail[]; quotes?: QuoteItem[]; buyer?: BuyerKind | null; email?: string; error?: string }>('/api/orders', { headers: { accept: 'application/json' } });
  if (status === 200 && Array.isArray(body.orders)) {
    return {
      orders: body.orders, quotes: Array.isArray(body.quotes) ? body.quotes : [], buyer: body.buyer === 'business' || body.buyer === 'private' ? body.buyer : null,
      email: typeof body.email === 'string' && body.email ? body.email : null,
    };
  }
  return fail(status, body);
}

/**
 * POST /api/quotes/:id/accept: the order for a custom quote, priced by the server at the quote. The caller then starts checkout.
 * `acceptTerms`: the client ticked the terms box (the API refuses the accept without it); `withdrawalConsent`: the
 * WITHDRAWAL_CONSENT version a private person agreed to (plan 3b); `termsVersion`: SITE_SETTINGS.termsVersion (plan 4, F-r2; 409
 * `terms_changed` when the live Terms are another version).
 */
export async function acceptQuote(id: string, opts: { acceptTerms: true; withdrawalConsent?: string; marketingOptOut?: true; termsVersion: number }): Promise<{ orderId: string }> {
  const { status, body } = await post<{ orderId?: string; error?: string }>(`/api/quotes/${encodeURIComponent(id)}/accept`, opts);
  if (status === 201 && body.orderId) return { orderId: body.orderId };
  if (status === 410) throw new ApiError('quote_expired', 410);
  return fail(status, body);
}

/**
 * Uploads one file to an order: past inputs (POST /api/orders/:id/inputs, with the consent box) or the provider invoice for
 * the payback guarantee (POST /api/orders/:id/spend-proof). One file per request (the API refuses more).
 */
export async function uploadOrderFile(orderId: string, kind: 'inputs' | 'spend-proof', file: File): Promise<{ id: string; name: string; items?: number }> {
  const form = new FormData();
  form.append('file', file, file.name);
  if (kind === 'inputs') form.append('confirmNoPersonalData', 'true');
  const { status, body } = await call<{ file?: { id: string; name: string; items?: number }; error?: string; retryAfter?: number }>(
    `/api/orders/${encodeURIComponent(orderId)}/${kind}`, { method: 'POST', body: form });
  if (status === 200 && body.file) return body.file;
  return fail(status, body);
}

/** POST /api/orders/:id/inputs/done: the files just sent (records `inputs_sent`). */
export async function inputsDone(orderId: string, fileIds: string[]): Promise<{ files: number; items: number }> {
  const { status, body } = await post<{ files?: number; items?: number; error?: string }>(`/api/orders/${encodeURIComponent(orderId)}/inputs/done`, { fileIds });
  if (status === 200 && typeof body.files === 'number') return { files: body.files, items: body.items ?? 0 };
  return fail(status, body);
}

/** GET /api/invoices: the account's issued invoices (Invoices and billing). */
export async function listInvoices(): Promise<InvoiceItem[]> {
  const { status, body } = await call<{ invoices?: InvoiceItem[]; error?: string }>('/api/invoices', { headers: { accept: 'application/json' } });
  if (status === 200 && Array.isArray(body.invoices)) return body.invoices;
  return fail(status, body);
}

/* ---------- the n8n connection (Task 15): the API key goes in once and never comes back ---------- */

/** GET /api/n8n: the connection and the last sync's result. */
export async function getN8n(): Promise<N8nState> {
  const { status, body } = await call<N8nState & { error?: string }>('/api/n8n', { headers: { accept: 'application/json' } });
  if (status === 200 && typeof body.connected === 'boolean') return body;
  return fail(status, body);
}

/** PUT /api/n8n: tests the key, stores it sealed and starts the first sync. */
export async function connectN8n(url: string, apiKey: string): Promise<{ syncId: string; url: string }> {
  const { status, body } = await call<{ syncId?: string; url?: string; error?: string; reason?: string; retryAfter?: number }>('/api/n8n', {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url, apiKey }),
  });
  if (status === 200 && body.syncId) return { syncId: body.syncId, url: body.url ?? url };
  return fail(status, body);
}

/** POST /api/n8n/sync: 202 with the queued sync (the one already waiting, if any). */
export async function syncN8n(): Promise<{ syncId: string }> {
  const { status, body } = await post<{ syncId?: string; error?: string; retryAfter?: number }>('/api/n8n/sync');
  if (status === 202 && body.syncId) return { syncId: body.syncId };
  return fail(status, body);
}

/** DELETE /api/n8n: `deleted` false while an order still uses the n8n data (the key goes when it ends). */
export async function disconnectN8n(): Promise<{ deleted: boolean }> {
  const { status, body } = await call<{ deleted?: boolean; error?: string }>('/api/n8n', { method: 'DELETE' });
  if (status === 200 && typeof body.deleted === 'boolean') return { deleted: body.deleted };
  return fail(status, body);
}

export type ExecutionItem = { id: string; startedAt: number | null };

/** GET /api/n8n/executions: the last 50 executions of one synced workflow (id and start time). */
export async function listExecutions(workflowId: string): Promise<ExecutionItem[]> {
  const { status, body } = await call<{ executions?: ExecutionItem[]; error?: string; reason?: string }>(
    `/api/n8n/executions?workflowId=${encodeURIComponent(workflowId)}`, { headers: { accept: 'application/json' } });
  if (status === 200 && Array.isArray(body.executions)) return body.executions;
  return fail(status, body);
}

export type N8nInputFile = { id: string; execution: string; name: string; items: number };

/** What the send would store for one picked execution (QA40): its size, items and the personal-data hints. */
export type N8nCheckItem = { id: string; size: number; items: number; hints: ('email' | 'phone')[]; tooLarge: boolean };

/** POST /api/orders/:id/inputs/from-n8n/check: reads the picked executions and stores nothing. */
export async function checkN8nInputs(orderId: string, executionIds: string[]): Promise<N8nCheckItem[]> {
  const { status, body } = await post<{ executions?: N8nCheckItem[]; error?: string; reason?: string; retryAfter?: number }>(
    `/api/orders/${encodeURIComponent(orderId)}/inputs/from-n8n/check`, { executionIds });
  if (status === 200 && Array.isArray(body.executions)) return body.executions;
  return fail(status, body);
}

/** POST /api/orders/:id/inputs/from-n8n: 10–20 executions as input files, after the consent box; `skipped`: already on the order. */
export async function sendN8nInputs(orderId: string, executionIds: string[]): Promise<{ files: N8nInputFile[]; items: number; skipped: string[] }> {
  const { status, body } = await post<{ files?: N8nInputFile[]; items?: number; skipped?: string[]; error?: string; reason?: string; retryAfter?: number }>(
    `/api/orders/${encodeURIComponent(orderId)}/inputs/from-n8n`, { executionIds, confirmNoPersonalData: true });
  if (status === 200 && Array.isArray(body.files)) return { files: body.files, items: body.items ?? 0, skipped: Array.isArray(body.skipped) ? body.skipped : [] };
  return fail(status, body);
}
