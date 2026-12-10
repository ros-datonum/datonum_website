import type { Context, MiddlewareHandler } from 'hono';

export function json(c: Context, body: unknown, status = 200): Response {
  return c.json(body as never, status as never);
}

export function fail(c: Context, status: number, code: string, message?: string): Response {
  return c.json((message ? { error: code, message } : { error: code }) as never, status as never);
}

/** Rejects state-changing requests whose Origin header is not the site's own origin. */
export function sameOrigin(): MiddlewareHandler<{ Bindings: { SITE_URL: string } }> {
  return async (c, next) => {
    if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(c.req.method)) {
      const origin = c.req.header('origin');
      const expected = new URL(c.env.SITE_URL).origin;
      if (origin !== expected) return fail(c, 403, 'forbidden_origin');
    }
    await next();
  };
}
