import type { Context, ErrorHandler, MiddlewareHandler } from 'hono';

export function json(c: Context, body: unknown, status = 200): Response {
  return c.json(body as never, status as never);
}

export function fail(c: Context, status: number, code: string, message?: string): Response {
  return c.json((message ? { error: code, message } : { error: code }) as never, status as never);
}

/**
 * Rejects state-changing requests whose Origin header differs from the request's own origin (works on any host: the public
 * one behind nginx, localhost in e2e). `exempt` lists exact paths that skip this check only (the Stripe webhook, which
 * Stripe's servers call without an Origin and which authenticates by its signature); everything else about them is unchanged.
 */
export function sameOrigin(o: { exempt?: readonly string[] } = {}): MiddlewareHandler {
  const exempt = new Set(o.exempt ?? []);
  return async (c, next) => {
    if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(c.req.method) && !exempt.has(c.req.path)) {
      const origin = c.req.header('origin');
      const expected = new URL(c.req.url).origin;
      if (origin !== expected) return fail(c, 403, 'forbidden_origin');
    }
    await next();
  };
}

/** An error that answers with its own status and code (QuoteError, TransitionError) when it reaches app.onError. */
export class HttpError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 410 | 413 | 502 | 503,
    readonly code: string,
  ) {
    super(code);
    this.name = 'HttpError';
  }
}

/** app.onError handler: an HttpError answers its status and code; anything else is a JSON 500 with no stack or details. */
export const jsonError: ErrorHandler = (err, c) => {
  if (err instanceof HttpError) return fail(c, err.status, err.code);
  console.error('unhandled error', err instanceof Error ? err.message : 'unknown');
  return fail(c, 500, 'server_error');
};
