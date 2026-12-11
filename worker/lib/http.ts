import type { Context, ErrorHandler, MiddlewareHandler } from 'hono';

export function json(c: Context, body: unknown, status = 200): Response {
  return c.json(body as never, status as never);
}

export function fail(c: Context, status: number, code: string, message?: string): Response {
  return c.json((message ? { error: code, message } : { error: code }) as never, status as never);
}

/** Rejects state-changing requests whose Origin header differs from the request's own origin (works on any host: the public one behind nginx, localhost in e2e). */
export function sameOrigin(): MiddlewareHandler {
  return async (c, next) => {
    if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(c.req.method)) {
      const origin = c.req.header('origin');
      const expected = new URL(c.req.url).origin;
      if (origin !== expected) return fail(c, 403, 'forbidden_origin');
    }
    await next();
  };
}

/** app.onError handler: JSON 500 with no stack or details. */
export const jsonError: ErrorHandler = (err, c) => {
  console.error('unhandled error', err instanceof Error ? err.message : 'unknown');
  return fail(c, 500, 'server_error');
};
