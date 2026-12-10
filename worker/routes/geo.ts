import { Hono } from 'hono';
import type { Env } from '../env';

// The visitor's country; the pricing island maps it to a currency (src/lib/currency.ts).
export const geo = new Hono<{ Bindings: Env }>();

geo.get('/', (c) => {
  const country = (c.req.raw as Request & { cf?: { country?: string } }).cf?.country ?? 'XX';
  return c.json({ country }, 200, { 'cache-control': 'no-store' });
});
