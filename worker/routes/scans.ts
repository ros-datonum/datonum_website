import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { fail } from '../lib/http';
import { randomId } from '../lib/ids';

// Numbers only: the four figures of one scan result. No session, no IP, no file or node names.
export const scans = new Hono<AppEnv>();

const KEYS = ['workflows', 'hotspots', 'sizes', 'aiNodes'];
const SIZES = /^(S|M|L|custom|none)(,(S|M|L|custom|none)){0,99}$/;
const count = (v: unknown, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max;

scans.post('/anonymous', async (c) => {
  const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!b || typeof b !== 'object' || Array.isArray(b)) return fail(c, 400, 'bad_request');
  const keys = Object.keys(b);
  if (keys.length !== KEYS.length || !KEYS.every((k) => keys.includes(k))) return fail(c, 400, 'bad_request');
  if (!count(b.workflows, 1000) || !count(b.hotspots, 100_000) || !count(b.aiNodes, 100_000)) return fail(c, 400, 'bad_request');
  if (typeof b.sizes !== 'string' || !SIZES.test(b.sizes)) return fail(c, 400, 'bad_request');
  await c.env.DB.prepare('insert into anon_scans (id, at, workflows, hotspots, sizes, ai_nodes) values (?, ?, ?, ?, ?, ?)')
    .bind(randomId(), Date.now(), b.workflows, b.hotspots, b.sizes, b.aiNodes)
    .run();
  return c.body(null, 204);
});
