import { Hono } from 'hono';
import type { Env } from '../env';
import { clientHints } from '../platform/request';

// The visitor's country; the pricing island maps it to a currency (src/lib/currency.ts). nginx answers /api/geo itself
// in production; this route serves the same answer from CF-IPCountry when the request reaches the API.
export const geo = new Hono<{ Bindings: Env }>();

geo.get('/', (c) => c.json({ country: clientHints(c.req.raw).country ?? 'XX' }));
