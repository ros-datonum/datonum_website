import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, saveWorkflows } from '../../src/lib/api';

const item = (i: number, pad = 0) => ({ fileName: `w${i}.json`, workflow: { nodes: [], pad: 'x'.repeat(pad) } });
const MB = 1024 * 1024;

type Sent = { items: { fileName: string }[]; source: string; currency: string; origin: string };

/** A fetch that records each request body and answers like the Worker would. */
function stubFetch(fail?: { at: number; status: number; error: string }) {
  const calls: Sent[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as Sent;
      calls.push(body);
      if (fail && calls.length === fail.at) {
        return new Response(JSON.stringify({ error: fail.error }), { status: fail.status, headers: { 'content-type': 'application/json' } });
      }
      const saved = body.items.map((it) => ({ id: it.fileName, key: it.fileName, name: it.fileName, fileName: it.fileName, hotspots: 1, size: 'S' }));
      return new Response(JSON.stringify({ saved, replaced: [`r${calls.length}`] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }),
  );
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe('saveWorkflows chunks the request', () => {
  it('sends at most 50 items per request and merges the answers in order', async () => {
    const calls = stubFetch();
    const items = Array.from({ length: 120 }, (_, i) => item(i));
    const out = await saveWorkflows(items, 'USD', 'scan');
    expect(calls.map((c) => c.items.length)).toEqual([50, 50, 20]);
    expect(out.saved).toHaveLength(120);
    expect(out.saved[0]!.fileName).toBe('w0.json');
    expect(out.saved[119]!.fileName).toBe('w119.json');
    expect(out.replaced).toEqual(['r1', 'r2', 'r3']);
  });

  it('keeps each request under about 6 MB', async () => {
    const calls = stubFetch();
    const items = Array.from({ length: 5 }, (_, i) => item(i, Math.round(2.5 * MB)));
    await saveWorkflows(items, 'USD', 'scan');
    expect(calls.map((c) => c.items.length)).toEqual([2, 2, 1]);
    for (const c of calls) expect(JSON.stringify(c).length).toBeLessThan(6 * MB);
  });

  it('sends one item alone when it is bigger than the limit', async () => {
    const calls = stubFetch();
    await saveWorkflows([item(0), item(1, 7 * MB), item(2)], 'USD', 'portal');
    expect(calls.map((c) => c.items.length)).toEqual([1, 1, 1]);
  });

  it('sends one request for a small scan and carries source, currency and origin on every request', async () => {
    const calls = stubFetch();
    await saveWorkflows([item(0), item(1)], 'EUR', 'scan');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ source: 'upload', currency: 'EUR', origin: 'scan' });
    const many = stubFetch();
    await saveWorkflows(Array.from({ length: 60 }, (_, i) => item(i)), 'GBP', 'portal');
    expect(many.every((c) => c.origin === 'portal' && c.currency === 'GBP')).toBe(true);
  });

  it('stops at the first failing request and throws its code', async () => {
    const calls = stubFetch({ at: 2, status: 409, error: 'too_many_workflows' });
    const err = await saveWorkflows(Array.from({ length: 120 }, (_, i) => item(i)), 'USD', 'scan').catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('too_many_workflows');
    expect(calls).toHaveLength(2);
  });

  it('knows too_large (413)', async () => {
    stubFetch({ at: 1, status: 413, error: 'too_large' });
    const err = await saveWorkflows([item(0)], 'USD', 'scan').catch((e) => e);
    expect(err.code).toBe('too_large');
  });
});
