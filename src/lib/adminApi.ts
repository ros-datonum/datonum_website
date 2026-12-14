// Browser helpers for /api/admin/*: same origin, JSON, errors as AdminApiError (an ApiError that also keeps the server's own code,
// e.g. `missing_deliverables`, which the client-side ApiErrorCode list does not know). The server answers 404 to anyone who is
// not an admin, so a page only calls these after the shell has learned `isAdmin` from /api/auth/me.
import { ApiError, call, fail, post } from './api';
import type { DeployInfo } from './adminSettingsView';
import type { Settings, SettingsInput } from './settings';
import type { AdminClientDetail, AdminClientRow, AdminCounts, AdminOrderDetail, AdminOrderRow, AdminOrderTab, AdminScanRow } from './adminView';

const JSON_HEADERS = { accept: 'application/json' };

type Failure = { error?: string; retryAfter?: number; reason?: string; refundId?: string; lastSentAt?: number; fields?: Record<string, string> };

/** A failed admin call: `adminCode` is the server's error code as sent ('network' when the API was not reached). */
export class AdminApiError extends ApiError {
  constructor(readonly adminCode: string, base: ApiError, readonly refundId?: string, readonly lastSentAt?: number, readonly fields?: Record<string, string>) {
    super(base.code, base.status, base.retryAfter, base.reason);
    this.name = 'AdminApiError';
  }
}

function adminFail(status: number, body: Failure): never {
  try {
    fail(status, body);
  } catch (err) {
    throw new AdminApiError(typeof body.error === 'string' ? body.error : 'server_error', err as ApiError, typeof body.refundId === 'string' ? body.refundId : undefined, typeof body.lastSentAt === 'number' ? body.lastSentAt : undefined, body.fields && typeof body.fields === 'object' ? body.fields : undefined);
  }
}

async function send<T>(path: string, init: RequestInit): Promise<T> {
  let r: { status: number; body: T & Failure };
  try {
    r = await call<T & Failure>(`/api/admin${path}`, init);
  } catch (err) {
    if (err instanceof ApiError) throw new AdminApiError(err.code, err);
    throw err;
  }
  if (r.status >= 200 && r.status < 300) return r.body;
  return adminFail(r.status, r.body);
}

/** GET /api/admin/<path> (path starts with `/`): the parsed body, or an AdminApiError. */
export const adminGet = <T>(path: string): Promise<T> => send<T>(path, { headers: JSON_HEADERS });

/** POST /api/admin/<path> with a JSON body. */
export async function adminPost<T>(path: string, data?: unknown): Promise<T> {
  let r: { status: number; body: T & Failure };
  try {
    r = await post<T & Failure>(`/api/admin${path}`, data);
  } catch (err) {
    if (err instanceof ApiError) throw new AdminApiError(err.code, err);
    throw err;
  }
  if (r.status >= 200 && r.status < 300) return r.body;
  return adminFail(r.status, r.body);
}

const withBody = (method: string, data: unknown): RequestInit => ({ method, headers: { 'content-type': 'application/json', ...JSON_HEADERS }, body: JSON.stringify(data) });

/** PUT /api/admin/<path> with a JSON body. */
export const adminPut = <T>(path: string, data: unknown): Promise<T> => send<T>(path, withBody('PUT', data));

/** PATCH /api/admin/<path> with a JSON body. */
export const adminPatch = <T>(path: string, data: unknown): Promise<T> => send<T>(path, withBody('PATCH', data));

/** POST /api/admin/<path> as multipart form data (an upload). */
export const adminUpload = <T>(path: string, form: FormData): Promise<T> => send<T>(path, { method: 'POST', headers: JSON_HEADERS, body: form });

export const getCounts = (): Promise<AdminCounts> => adminGet<AdminCounts>('/counts');

const enc = encodeURIComponent;

/** One page of a tab; `before` is the previous page's `next`; `id` reads that one order's row in the tab (empty when it is not in it); `q` searches. */
export function listAdminOrders(tab: AdminOrderTab, o: { before?: string | null; id?: string; q?: string } = {}): Promise<{ orders: AdminOrderRow[]; next: string | null }> {
  const q = new URLSearchParams({ tab });
  if (o.q) q.set('q', o.q);
  if (o.before) q.set('before', o.before);
  if (o.id) q.set('id', o.id);
  return adminGet(`/orders?${q}`);
}

export const getAdminOrder = (id: string): Promise<AdminOrderDetail> => adminGet(`/orders/${enc(id)}`);

/** The admin download link of the saved workflow export behind an order line. */
export const adminExportHref = (orderId: string, workflowId: string): string => `/api/admin/orders/${enc(orderId)}/workflows/${enc(workflowId)}`;

/** The admin download link of an order's file. */
export const adminFileHref = (orderId: string, fileId: string): string => `/api/admin/orders/${enc(orderId)}/files/${enc(fileId)}`;

/** One page of the scans and leads list; `before` is the previous page's `next`. */
export function listAdminScans(before?: string | null): Promise<{ rows: AdminScanRow[]; next: string | null }> {
  return adminGet(`/scans${before ? `?before=${enc(before)}` : ''}`);
}

/** One page of the clients list: `filter` 'clients' (a paid order) or 'all'; `q` searches email, company and billing name. */
export function listAdminClients(o: { filter: 'clients' | 'all'; q?: string; before?: string | null }): Promise<{ rows: AdminClientRow[]; next: string | null }> {
  const q = new URLSearchParams({ filter: o.filter });
  if (o.q) q.set('q', o.q);
  if (o.before) q.set('before', o.before);
  return adminGet(`/clients?${q}`);
}
export const getAdminClient = (id: string): Promise<AdminClientDetail> => adminGet(`/clients/${enc(id)}`);
export const saveClientNote = (id: string, note: string): Promise<{ note: string }> => adminPatch(`/clients/${enc(id)}`, { note });
/** Records an unsubscribe the person sent by email. */
export const recordOptOut = (id: string): Promise<{ changed: boolean }> => adminPost(`/clients/${enc(id)}/opt-out`);
/** The admin download links of an invoice (by order) and a credit note (by refund). */
export const adminInvoiceHref = (orderId: string): string => `/api/admin/invoices/${enc(orderId)}.pdf`;
export const adminCreditNoteHref = (refundId: string): string => `/api/admin/credit-notes/${enc(refundId)}.pdf`;

/** The lead email draft for an account (GET /api/admin/leads/:userId/email). */
export type LeadEmailDraft = { to: string; subject: string; text: string; lastSentAt: number | null; missing: string[] };
export const getLeadEmailDraft = (userId: string): Promise<LeadEmailDraft> => adminGet(`/leads/${enc(userId)}/email`);
/** Sends it. A 409 `sent_recently` (an AdminApiError with that `adminCode`) asks for the same call again with `confirmRepeat: true`. */
export const sendLeadEmail = (userId: string, body: { subject: string; text: string; confirmRepeat?: true }): Promise<{ ok: true }> =>
  adminPost(`/leads/${enc(userId)}/email`, body);

/** GET and PUT /api/admin/settings: the live settings, who saved them, and the site rebuild state of that version. */
export type AdminSettingsAnswer = { settings: Settings; savedBy: string | null; deploy: DeployInfo | null };
export const getAdminSettings = (): Promise<AdminSettingsAnswer> => adminGet('/settings');
/** Saves a new version. A 400 is an AdminApiError with `adminCode` 'invalid_settings' and `fields` (message per field key). */
/**
 * Save. `baseVersion` (T14): the version the form was loaded from; AdminApiError `settings_changed` (409) when another save landed
 * since, and nothing was saved.
 */
export const saveAdminSettings = (input: SettingsInput, baseVersion: number): Promise<AdminSettingsAnswer> => adminPut('/settings', { ...input, baseVersion });
/** "Try again": asks for the site rebuild of the latest saved version once more. */
export const retrySiteUpdate = (): Promise<{ deploy: DeployInfo }> => adminPost('/settings/deploy');

export { ApiError };
