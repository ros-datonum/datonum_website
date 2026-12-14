// Browser helpers for /api/admin/*: same origin, JSON, errors as ApiError (src/lib/api.ts). The server answers 404 to anyone who is
// not an admin, so a page only calls these after the shell has learned `isAdmin` from /api/auth/me.
import { ApiError, call, fail, post } from './api';
import type { AdminCounts } from './adminView';

const JSON_HEADERS = { accept: 'application/json' };

type Failure = { error?: string; retryAfter?: number; reason?: string };

/** GET /api/admin/<path> (path starts with `/`): the parsed body, or an ApiError. */
export async function adminGet<T>(path: string): Promise<T> {
  const { status, body } = await call<T & Failure>(`/api/admin${path}`, { headers: JSON_HEADERS });
  if (status === 200) return body;
  return fail(status, body);
}

/** POST /api/admin/<path> with a JSON body. */
export async function adminPost<T>(path: string, data?: unknown): Promise<T> {
  const { status, body } = await post<T & Failure>(`/api/admin${path}`, data);
  if (status >= 200 && status < 300) return body;
  return fail(status, body);
}

/** PUT /api/admin/<path> with a JSON body. */
export async function adminPut<T>(path: string, data: unknown): Promise<T> {
  const { status, body } = await call<T & Failure>(`/api/admin${path}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...JSON_HEADERS },
    body: JSON.stringify(data),
  });
  if (status >= 200 && status < 300) return body;
  return fail(status, body);
}

export const getCounts = (): Promise<AdminCounts> => adminGet<AdminCounts>('/counts');

export { ApiError };
