// Plan 3, Task 8: order uploads and downloads (worker/routes/files.ts), the orders list with details, the invoices list and
// PDF (worker/routes/orders.ts). Uploads are one file per multipart request, 8 MiB at most, counted as the bytes stream in
// (never from Content-Length alone); keys are built from ids only; deliverables stay hidden until delivery (P24).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { call as raw, env } from './env';
import { call, ORIGIN } from './helpers';
import { account, count, holded, orderRow, paidOrder, putSettings, resetSettings, useFakes, withOrder, type Body } from './orderSetup';
import { openBus, subscribe, type LiveEvent } from '../../worker/lib/bus';
import { reserveKeySlot } from '../../worker/lib/codes';
import { attachment } from '../../worker/routes/files';
import { markPaid } from '../../worker/lib/orders';
import { runHoldedInvoice } from '../../worker/lib/invoiceJob';
import { addWorkdays, madridDate } from '../../worker/lib/workdays';
import { DEFAULT_SETTINGS } from '../../src/lib/settings';
import { maxUploadBytes } from '../../src/lib/orderView';

const MAX_UPLOAD_BYTES = maxUploadBytes(DEFAULT_SETTINGS);

const HOUR = 3_600_000;
const enc = new TextEncoder();

beforeEach(() => {
  useFakes();
  openBus();
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await resetSettings();
});

type Part = { name: string; filename?: string; type?: string; data: string | Uint8Array };
/** A multipart/form-data body built by hand, so a test can send odd shapes (two files, no Content-Length). */
function multipart(parts: Part[]): { body: Uint8Array<ArrayBuffer>; type: string } {
  const boundary = `----t8${Math.random().toString(36).slice(2)}`;
  const chunks: Uint8Array[] = [];
  for (const p of parts) {
    const head = `--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"${p.filename !== undefined ? `; filename="${p.filename}"` : ''}\r\n${p.filename !== undefined ? `Content-Type: ${p.type ?? 'application/octet-stream'}\r\n` : ''}\r\n`;
    chunks.push(enc.encode(head), typeof p.data === 'string' ? enc.encode(p.data) : p.data, enc.encode('\r\n'));
  }
  chunks.push(enc.encode(`--${boundary}--\r\n`));
  const size = chunks.reduce((a, c) => a + c.byteLength, 0);
  const body = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) (body.set(c, at), (at += c.byteLength));
  return { body, type: `multipart/form-data; boundary=${boundary}` };
}

const CONFIRM: Part = { name: 'confirmNoPersonalData', data: 'true' };
const jsonFile = (items: number, filename = 'inputs.json'): Part => ({
  name: 'file', filename, type: 'application/json', data: JSON.stringify(Array.from({ length: items }, (_, i) => ({ message: `hello ${i}` }))),
});

/** POSTs a multipart body; `stream` sends it in chunks with no Content-Length. */
function post(path: string, cookie: string | undefined, parts: Part[], o: { stream?: boolean; onPull?: (n: number) => void } = {}) {
  const { body, type } = multipart(parts);
  const headers: Record<string, string> = { Origin: ORIGIN, 'content-type': type };
  if (cookie) headers.cookie = cookie;
  if (!o.stream) return raw(path, { method: 'POST', headers, body });
  let at = 0;
  const step = 256 * 1024;
  const stream = new ReadableStream<Uint8Array>({
    pull(ctl) {
      if (at >= body.byteLength) return ctl.close();
      const next = body.subarray(at, at + step);
      at += next.byteLength;
      o.onPull?.(at);
      ctl.enqueue(next);
    },
  });
  return raw(path, { method: 'POST', headers, body: stream, duplex: 'half' } as RequestInit);
}
const inputs = (cookie: string | undefined, orderId: string, parts: Part[] = [jsonFile(12), CONFIRM], o?: Parameters<typeof post>[3]) =>
  post(`/api/orders/${orderId}/inputs`, cookie, parts, o);
const proof = (cookie: string | undefined, orderId: string, part: Part) => post(`/api/orders/${orderId}/spend-proof`, cookie, [part]);

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const PDF = enc.encode('%PDF-1.4\n% provider invoice\n%%EOF\n');

/** A paid order (data_requested) through markPaid, as the webhook does. */
async function requested(country = 'US', n = 1, fixture?: string) {
  const o = await paidOrder(country, n, fixture ? { fixture } : {});
  expect(await markPaid(env, { orderId: o.orderId, sessionId: o.sid, paymentIntent: 'pi_1', via: 'webhook' })).toBe('paid');
  return o;
}
/** Marks every line of the order as carrying the payback guarantee (as a quote with a stated spend would freeze it). */
const guaranteed = (orderId: string) => env.DB.prepare('update order_lines set guarantee_offered = true where order_id = ?').bind(orderId).run();
const setStatus = (orderId: string, status: string, extra = '') => env.DB.prepare(`update orders set status = ?${extra} where id = ?`).bind(status, orderId).run();
const files = (orderId: string) => env.DB.prepare('select * from order_files where order_id = ? order by created_at, id').bind(orderId).all<Body>().then((r) => r.results);
const detail = async (cookie: string, orderId: string) => (await call('GET', `/api/orders/${orderId}`, undefined, cookie)).json() as Promise<Body>;

async function listen(userId: string, fn: () => Promise<void>) {
  const own: LiveEvent[] = [];
  const admin: LiveEvent[] = [];
  const offA = subscribe({ userId, sessionHash: 's', isAdmin: false }, (e) => own.push(e));
  const offB = subscribe({ userId: 'admin', sessionHash: 'a', isAdmin: true }, (e) => admin.push(e));
  try {
    await fn();
  } finally {
    offA();
    offB();
  }
  return { own, admin };
}

describe('POST /api/orders/:id/inputs', () => {
  it('stores one file under the order, counts its items, answers { file: { id, name, items } }', async () => {
    const o = await requested();
    const res = await inputs(o.cookie, o.orderId);
    expect(res.status).toBe(200);
    const b = (await res.json()) as Body;
    expect(b).toEqual({ file: { id: expect.stringMatching(/^[a-z2-7]{26}$/), name: 'inputs.json', items: 12 } });
    const [row] = await files(o.orderId);
    expect(row).toMatchObject({ id: b.file.id, kind: 'input', name: 'inputs.json', items: 12, file_key: `u/${o.userId}/orders/${o.orderId}/inputs/${b.file.id}.json` });
    const stored = await env.FILES.get(row!.file_key);
    expect(JSON.parse(await stored!.text())).toHaveLength(12);
    expect(Number(row!.size)).toBe(stored!.size);
  });

  it('csv counts the rows after the header, txt the non-empty lines', async () => {
    const o = await requested();
    const csv = await inputs(o.cookie, o.orderId, [{ name: 'file', filename: 'runs.csv', type: 'text/csv', data: 'message,from\nhi,a\nhello,b\n\nhey,c\n' }, CONFIRM]);
    expect(((await csv.json()) as Body).file.items).toBe(3);
    const txt = await inputs(o.cookie, o.orderId, [{ name: 'file', filename: 'runs.TXT', type: 'text/plain', data: 'one\n\ntwo\nthree' }, CONFIRM]);
    expect(((await txt.json()) as Body).file).toMatchObject({ items: 3, name: 'runs.TXT' });
    expect((await files(o.orderId)).map((f) => f.file_key.split('.').pop())).toEqual(['csv', 'txt']);
  });

  it("another user's order → 404, signed out → 401, and nothing is stored", async () => {
    const o = await requested();
    const other = await account();
    expect((await inputs(other.cookie, o.orderId)).status).toBe(404);
    expect((await inputs(undefined, o.orderId)).status).toBe(401);
    expect((await inputs(o.cookie, 'nope')).status).toBe(404);
    expect(await files(o.orderId)).toHaveLength(0);
  });

  it('an upload to a delivered, cancelled, refunded or unpaid order → 409 not_accepting_inputs (P14/P25); in_progress is fine', async () => {
    const o = await requested();
    for (const s of ['delivered', 'cancelled', 'refunded', 'pending_payment', 'paid', 'done']) {
      await setStatus(o.orderId, s);
      const res = await inputs(o.cookie, o.orderId);
      expect(res.status, s).toBe(409);
      expect(await res.json()).toEqual({ error: 'not_accepting_inputs' });
    }
    expect(await files(o.orderId)).toHaveLength(0);
    expect((await env.FILES.list({ prefix: `u/${o.userId}/` })).objects.filter((f) => f.key.includes('/orders/'))).toHaveLength(0);
    await setStatus(o.orderId, 'in_progress');
    expect((await inputs(o.cookie, o.orderId)).status).toBe(200);
  });

  it('a file of 8 MiB + 1 byte → 413 JSON; exactly 8 MiB is accepted', async () => {
    const o = await requested();
    const big = await inputs(o.cookie, o.orderId, [{ name: 'file', filename: 'big.txt', data: 'a'.repeat(MAX_UPLOAD_BYTES + 1) }, CONFIRM]);
    expect(big.status).toBe(413);
    expect(big.headers.get('content-type')).toMatch(/application\/json/);
    expect(await big.json()).toEqual({ error: 'too_large' });
    const max = await inputs(o.cookie, o.orderId, [{ name: 'file', filename: 'max.txt', data: 'a'.repeat(MAX_UPLOAD_BYTES) }, CONFIRM]);
    expect(max.status).toBe(200);
    expect((await files(o.orderId)).map((f) => Number(f.size))).toEqual([MAX_UPLOAD_BYTES]);
  });

  it('the cap is maxFileMb from the settings (plan 4): above 2 MB → 413 once the setting is 2; 2 MB exactly is accepted', async () => {
    const o = await requested();
    await putSettings((s) => (s.inputs.maxFileMb = 2));
    const mb2 = 2 * 1024 * 1024;
    const big = await inputs(o.cookie, o.orderId, [{ name: 'file', filename: 'big.txt', data: 'a'.repeat(mb2 + 1) }, CONFIRM]);
    expect(big.status).toBe(413);
    expect(await big.json()).toEqual({ error: 'too_large' });
    expect((await inputs(o.cookie, o.orderId, [{ name: 'file', filename: 'max.txt', data: 'a'.repeat(mb2) }, CONFIRM])).status).toBe(200);
    // The spend proof is a client upload too.
    await guaranteed(o.orderId);
    expect((await proof(o.cookie, o.orderId, { name: 'file', filename: 'p.pdf', type: 'application/pdf', data: new Uint8Array([...PDF, ...new Uint8Array(mb2)]) })).status).toBe(413);
  });

  it('with delivery.S {min:7,max:7} the due date of a new S order is 7 working days after its first inputs (plan 4)', async () => {
    await putSettings((s) => (s.delivery.S = { min: 7, max: 7 }));
    const o = await requested('US', 1, 'demo-3-before');
    expect((await env.DB.prepare('select size from order_lines where order_id = ?').bind(o.orderId).first<{ size: string }>())!.size).toBe('S');
    expect((await inputs(o.cookie, o.orderId)).status).toBe(200);
    const row = (await orderRow(o.orderId))!;
    expect(row.due_date).toBe(addWorkdays(madridDate(row.inputs_received_at), 7));
  });

  it('T2-r2: delivery.S lengthened after payment and before the inputs keeps the order\'s own due date (frozen at creation)', async () => {
    const o = await requested('US', 1, 'demo-3-before');
    expect(await env.DB.prepare('select size, delivery_min as min, delivery_max as max from order_lines where order_id = ?').bind(o.orderId).first())
      .toEqual({ size: 'S', min: 5, max: 5 });
    await putSettings((s) => (s.delivery.S = { min: 12, max: 15 }));
    expect((await inputs(o.cookie, o.orderId)).status).toBe(200);
    const row = (await orderRow(o.orderId))!;
    expect(row.due_date).toBe(addWorkdays(madridDate(row.inputs_received_at), 5));
  });

  it('T2-r2: a line from before the freeze (delivery null) takes the live settings\' days', async () => {
    const o = await requested('US', 1, 'demo-3-before');
    await env.DB.prepare('update order_lines set delivery_min = null, delivery_max = null where order_id = ?').bind(o.orderId).run();
    await putSettings((s) => (s.delivery.S = { min: 12, max: 15 }));
    expect((await inputs(o.cookie, o.orderId)).status).toBe(200);
    const row = (await orderRow(o.orderId))!;
    expect(row.due_date).toBe(addWorkdays(madridDate(row.inputs_received_at), 15));
  });

  it('the cap holds without Content-Length: a streamed body is cut off once it passes the cap, and nothing is stored', async () => {
    const o = await requested();
    let pulled = 0;
    const total = 3 * MAX_UPLOAD_BYTES;
    const res = await inputs(o.cookie, o.orderId, [{ name: 'file', filename: 'huge.txt', data: 'a'.repeat(total) }, CONFIRM], { stream: true, onPull: (n) => (pulled = n) });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'too_large' });
    // The read stopped a little past the cap: the rest of the body was never pulled.
    expect(pulled).toBeLessThanOrEqual(MAX_UPLOAD_BYTES + 1024 * 1024);
    expect(pulled).toBeLessThan(total);
    expect(await files(o.orderId)).toHaveLength(0);
  });

  it('a small streamed upload with no Content-Length is accepted', async () => {
    const o = await requested();
    const res = await inputs(o.cookie, o.orderId, [jsonFile(3), CONFIRM], { stream: true });
    expect(res.status).toBe(200);
  });

  it('two files in one request → 400; no file → 400; the box not ticked → 400 confirm_required', async () => {
    const o = await requested();
    expect((await inputs(o.cookie, o.orderId, [jsonFile(2, 'a.json'), jsonFile(2, 'b.json'), CONFIRM])).status).toBe(400);
    expect((await inputs(o.cookie, o.orderId, [CONFIRM])).status).toBe(400);
    const nobox = await inputs(o.cookie, o.orderId, [jsonFile(2)]);
    expect(nobox.status).toBe(400);
    expect(await nobox.json()).toEqual({ error: 'confirm_required' });
    const nottrue = await inputs(o.cookie, o.orderId, [jsonFile(2), { name: 'confirmNoPersonalData', data: 'yes' }]);
    expect(await nottrue.json()).toEqual({ error: 'confirm_required' });
    const notmulti = await call('POST', `/api/orders/${o.orderId}/inputs`, { file: 'x' }, o.cookie);
    expect(notmulti.status).toBe(400);
    expect(await files(o.orderId)).toHaveLength(0);
  });

  it('extension and content are checked: .exe, broken JSON, non-UTF-8 CSV and NUL bytes in TXT → 400 bad_file', async () => {
    const o = await requested();
    const bad: Part[] = [
      { name: 'file', filename: 'run.exe', data: 'MZ' },
      { name: 'file', filename: 'noext', data: '[]' },
      { name: 'file', filename: 'broken.json', data: '{"a":' },
      { name: 'file', filename: 'latin1.csv', data: new Uint8Array([0x61, 0x2c, 0xe9, 0x0a]) },
      { name: 'file', filename: 'nul.txt', data: new Uint8Array([0x61, 0x00, 0x62]) },
      { name: 'file', filename: 'image.json', data: PNG },
    ];
    for (const p of bad) {
      const res = await inputs(o.cookie, o.orderId, [p, CONFIRM]);
      expect(res.status, p.filename).toBe(400);
      expect(await res.json()).toEqual({ error: 'bad_file' });
    }
    expect(await files(o.orderId)).toHaveLength(0);
  });

  it('`../` in a file name never reaches the key: ids only in the key, the name kept for display, cleaned', async () => {
    const o = await requested();
    const res = await inputs(o.cookie, o.orderId, [jsonFile(2, '../../../etc/‮passwd.json'), CONFIRM]);
    expect(res.status).toBe(200);
    const [row] = await files(o.orderId);
    expect(row!.file_key).toMatch(new RegExp(`^u/${o.userId}/orders/${o.orderId}/inputs/[a-z2-7]{26}\\.json$`));
    expect(row!.name).toBe('passwd.json');
    expect(row!.file_key).not.toContain('..');
    const all = (await env.FILES.list()).objects.map((f) => f.key);
    // By path segment: a random id may contain "etc" (final fix wave: the old substring check flaked).
    expect(all.filter((k) => k.split('/').some((seg) => seg === 'etc' || seg === '..' || seg.includes('passwd')))).toEqual([]);
  });

  it('a 61st upload in an hour → 429 with Retry-After (60 per hour per account)', async () => {
    const o = await requested();
    await guaranteed(o.orderId);
    for (let i = 0; i < 59; i++) expect((await reserveKeySlot(env, `uploads:${o.userId}`, 60, HOUR)).ok).toBe(true);
    expect((await inputs(o.cookie, o.orderId)).status).toBe(200);
    const res = await inputs(o.cookie, o.orderId);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(((await res.json()) as Body).error).toBe('too_many');
    // The spend-proof upload shares the bucket.
    expect((await proof(o.cookie, o.orderId, { name: 'file', filename: 'inv.pdf', data: PDF })).status).toBe(429);
    expect(await files(o.orderId)).toHaveLength(1);
  });

  it('the first upload sets inputs_received_at and the due date, cancels the reminder and day-60 jobs, tells the admins once', async () => {
    const o = await requested();
    const queued = () => env.DB.prepare("select dedupe_key as k, status from jobs where dedupe_key like ? order by dedupe_key").bind(`inputs:${o.orderId}:%`).all<Body>().then((r) => r.results);
    expect(await queued()).toEqual([{ k: `inputs:${o.orderId}:60`, status: 'queued' }, { k: `inputs:${o.orderId}:reminder`, status: 'queued' }]);
    const first = await listen(o.userId, async () => {
      expect((await inputs(o.cookie, o.orderId)).status).toBe(200);
    });
    expect(await queued()).toEqual([{ k: `inputs:${o.orderId}:60`, status: 'cancelled' }, { k: `inputs:${o.orderId}:reminder`, status: 'cancelled' }]);
    const row = (await orderRow(o.orderId))!;
    expect(row.inputs_received_at).toEqual(expect.any(Number));
    expect(row.due_date).toBe(addWorkdays(madridDate(row.inputs_received_at), 10)); // one M line
    expect(row.status).toBe('data_requested');
    expect(first.own).toEqual([{ type: 'order', orderId: o.orderId, status: 'data_requested', change: 'files' }]);
    expect(first.admin).toEqual([{ type: 'admin', change: 'inputs_received', orderId: o.orderId }]);
    const second = await listen(o.userId, async () => {
      expect((await inputs(o.cookie, o.orderId)).status).toBe(200);
    });
    expect((await orderRow(o.orderId))!).toMatchObject({ inputs_received_at: row.inputs_received_at, due_date: row.due_date });
    expect(second.admin).toEqual([]);
    expect(second.own).toEqual([{ type: 'order', orderId: o.orderId, status: 'data_requested', change: 'files' }]);
  });

  it('an S + L order is due in 21 working days', async () => {
    const o = await paidOrder('US', 2);
    const ids = (await env.DB.prepare('select id from order_lines where order_id = ? order by id').bind(o.orderId).all<{ id: number }>()).results;
    // The days frozen with each size at creation (plan 4) change with it.
    await env.DB.prepare("update order_lines set size = 'S', delivery_min = 5, delivery_max = 5 where id = ?").bind(ids[0]!.id).run();
    await env.DB.prepare("update order_lines set size = 'L', delivery_min = 14, delivery_max = 21 where id = ?").bind(ids[1]!.id).run();
    expect(await markPaid(env, { orderId: o.orderId, sessionId: o.sid, paymentIntent: 'pi_1', via: 'webhook' })).toBe('paid');
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 11, 10, 0) }); // Friday 11 Dec
    expect((await inputs(o.cookie, o.orderId)).status).toBe(200);
    vi.useRealTimers();
    expect((await orderRow(o.orderId))!.due_date).toBe('2027-01-11');
    expect(addWorkdays('2026-12-11', 21)).toBe('2027-01-11');
  });

  it('a stored file whose row cannot be written is removed again (order cancelled between the check and the lock)', async () => {
    const o = await requested();
    const put = env.FILES.put.bind(env.FILES);
    vi.spyOn(env.FILES, 'put').mockImplementation(async (k, v, opts) => {
      const r = await put(k, v, opts);
      await setStatus(o.orderId, 'cancelled');
      return r;
    });
    const res = await inputs(o.cookie, o.orderId);
    expect(res.status).toBe(409);
    expect(await files(o.orderId)).toHaveLength(0);
    expect((await env.FILES.list({ prefix: `u/${o.userId}/orders/` })).objects).toEqual([]);
  });
});

describe('POST /api/orders/:id/inputs/done', () => {
  it('counts each file once: a repeated "done" records nothing new, and a mix counts only the new file (QA30)', async () => {
    const o = await requested();
    const a = ((await (await inputs(o.cookie, o.orderId, [jsonFile(6, 'b1.json'), CONFIRM])).json()) as Body).file.id;
    const b = ((await (await inputs(o.cookie, o.orderId, [jsonFile(4, 'b2.json'), CONFIRM])).json()) as Body).file.id;
    const done = (ids: string[]) => call('POST', `/api/orders/${o.orderId}/inputs/done`, { fileIds: ids }, o.cookie).then((r) => r.json());
    expect(await done([a])).toEqual({ files: 1, items: 6 });
    expect(await done([a])).toEqual({ files: 0, items: 0 });
    expect(await done([a, b])).toEqual({ files: 1, items: 4 });
    const events = (await env.DB.prepare("select props from funnel_events where kind = 'inputs_sent' and order_id = ? order by id").bind(o.orderId).all<Body>()).results;
    expect(events.map((e) => e.props)).toEqual([
      { orderId: o.orderId, files: 1, items: 6, source: 'upload' },
      { orderId: o.orderId, files: 1, items: 4, source: 'upload' },
    ]);
  });

  it('records inputs_sent with the files and items of the files named (source upload), ids and counts only', async () => {
    const o = await requested();
    const a = ((await (await inputs(o.cookie, o.orderId, [jsonFile(6, 'b1.json'), CONFIRM])).json()) as Body).file.id;
    const b = ((await (await inputs(o.cookie, o.orderId, [jsonFile(4, 'b2.json'), CONFIRM])).json()) as Body).file.id;
    const res = await call('POST', `/api/orders/${o.orderId}/inputs/done`, { fileIds: [a, b] }, o.cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ files: 2, items: 10 });
    const ev = await env.DB.prepare("select user_id, order_id, props from funnel_events where kind = 'inputs_sent' and order_id = ?").bind(o.orderId).first<Body>();
    expect(ev).toMatchObject({ user_id: o.userId, order_id: o.orderId, props: { orderId: o.orderId, files: 2, items: 10, source: 'upload' } });
  });

  it("a file id that is not this order's input → 400; another user's order → 404; a closed order → 409", async () => {
    const o = await requested();
    const other = await requested();
    const theirs = ((await (await inputs(other.cookie, other.orderId)).json()) as Body).file.id;
    expect((await call('POST', `/api/orders/${o.orderId}/inputs/done`, { fileIds: [theirs] }, o.cookie)).status).toBe(400);
    expect((await call('POST', `/api/orders/${o.orderId}/inputs/done`, { fileIds: [] }, o.cookie)).status).toBe(400);
    expect((await call('POST', `/api/orders/${other.orderId}/inputs/done`, { fileIds: [theirs] }, o.cookie)).status).toBe(404);
    await setStatus(other.orderId, 'cancelled');
    expect((await call('POST', `/api/orders/${other.orderId}/inputs/done`, { fileIds: [theirs] }, other.cookie)).status).toBe(409);
    expect(await count("funnel_events where kind = 'inputs_sent' and order_id in (?, ?)", o.orderId, other.orderId)).toBe(0);
  });

  it('an account that objected gets the service effect and no event', async () => {
    const o = await requested();
    await env.DB.prepare('update users set analytics_objected = true where id = ?').bind(o.userId).run();
    const id = ((await (await inputs(o.cookie, o.orderId)).json()) as Body).file.id;
    expect((await call('POST', `/api/orders/${o.orderId}/inputs/done`, { fileIds: [id] }, o.cookie)).status).toBe(200);
    expect(await count("funnel_events where kind = 'inputs_sent' and order_id = ?", o.orderId)).toBe(0);
  });
});

describe('POST /api/orders/:id/spend-proof (P15)', () => {
  it('accepted while pending_payment and up to delivery: pdf, png, jpg by their magic bytes; stored under spend-proof/', async () => {
    const o = await withOrder();
    await guaranteed(o.orderId);
    const res = await proof(o.cookie, o.orderId, { name: 'file', filename: 'openai-nov.pdf', data: PDF });
    expect(res.status).toBe(200);
    const b = (await res.json()) as Body;
    expect(b).toEqual({ file: { id: expect.any(String), name: 'openai-nov.pdf' } });
    expect((await files(o.orderId))[0]).toMatchObject({ kind: 'spend_proof', file_key: `u/${o.userId}/orders/${o.orderId}/spend-proof/${b.file.id}.pdf`, items: null });
    expect((await proof(o.cookie, o.orderId, { name: 'file', filename: 'shot.png', data: PNG })).status).toBe(200);
    expect((await proof(o.cookie, o.orderId, { name: 'file', filename: 'shot.JPEG', data: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1]) })).status).toBe(200);
    expect((await files(o.orderId)).map((f) => f.file_key.split('.').pop())).toEqual(['pdf', 'png', 'jpg']);
    // The client's own file is always visible to them.
    expect((await detail(o.cookie, o.orderId)).files.map((f: Body) => f.kind)).toEqual(['spend_proof', 'spend_proof', 'spend_proof']);
    await setStatus(o.orderId, 'in_progress');
    expect((await proof(o.cookie, o.orderId, { name: 'file', filename: 'b.pdf', data: PDF })).status).toBe(200);
  });

  it('at most 5 spend-proof files per order: the sixth → 409 too_many_files, and nothing is stored for it (QA30)', async () => {
    const o = await withOrder();
    await guaranteed(o.orderId);
    for (let i = 0; i < 5; i++) expect((await proof(o.cookie, o.orderId, { name: 'file', filename: `inv-${i}.pdf`, data: PDF })).status).toBe(200);
    const res = await proof(o.cookie, o.orderId, { name: 'file', filename: 'inv-6.pdf', data: PDF });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'too_many_files' });
    expect(await files(o.orderId)).toHaveLength(5);
    expect((await env.FILES.list({ prefix: `u/${o.userId}/orders/${o.orderId}/spend-proof/` })).objects).toHaveLength(5);
    // A removed proof frees its place.
    await env.DB.prepare("update order_files set deleted_at = 1 where id = (select id from order_files where order_id = ? limit 1)").bind(o.orderId).run();
    expect((await proof(o.cookie, o.orderId, { name: 'file', filename: 'inv-7.pdf', data: PDF })).status).toBe(200);
  });

  it('refused after delivery and on a cancelled or refunded order (409); a file that is not a pdf/png/jpg → 400', async () => {
    const o = await withOrder();
    await guaranteed(o.orderId);
    expect((await proof(o.cookie, o.orderId, { name: 'file', filename: 'inv.pdf', data: 'not a pdf' })).status).toBe(400);
    expect((await proof(o.cookie, o.orderId, { name: 'file', filename: 'inv.json', data: '[]' })).status).toBe(400);
    for (const s of ['delivered', 'measuring', 'done', 'cancelled', 'refunded']) {
      await setStatus(o.orderId, s);
      const res = await proof(o.cookie, o.orderId, { name: 'file', filename: 'inv.pdf', data: PDF });
      expect(res.status, s).toBe(409);
      expect(await res.json()).toEqual({ error: 'not_accepting_proof' });
    }
    expect(await files(o.orderId)).toHaveLength(0);
  });

  it("nothing to prove → 409 not_needed: an S or M line the guarantee was not offered on, or an L line (QA28); another user's order → 404", async () => {
    const o = await withOrder();
    // An M line without the guarantee (no spend known when ordered), then an S line without it.
    let res = await proof(o.cookie, o.orderId, { name: 'file', filename: 'inv.pdf', data: PDF });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'not_needed' });
    await env.DB.prepare("update order_lines set size = 'S' where order_id = ?").bind(o.orderId).run();
    expect((await proof(o.cookie, o.orderId, { name: 'file', filename: 'inv.pdf', data: PDF })).status).toBe(409);
    // L carries no guarantee, even if a line were marked.
    await env.DB.prepare("update order_lines set size = 'L', guarantee_offered = true where order_id = ?").bind(o.orderId).run();
    res = await proof(o.cookie, o.orderId, { name: 'file', filename: 'inv.pdf', data: PDF });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'not_needed' });
    expect(await files(o.orderId)).toHaveLength(0);
    const m = await withOrder();
    expect((await proof(o.cookie, m.orderId, { name: 'file', filename: 'inv.pdf', data: PDF })).status).toBe(404);
  });
});

describe('file visibility (P24) and downloads', () => {
  it('a `fixed` file uploaded during in_progress is absent from GET /api/orders/:id and its download is 404 until delivered', async () => {
    const o = await requested();
    const input = ((await (await inputs(o.cookie, o.orderId)).json()) as Body).file.id;
    await setStatus(o.orderId, 'in_progress');
    const key = `u/${o.userId}/orders/${o.orderId}/delivery/fixed-fx${o.orderId.slice(0, 10)}.json`;
    await env.FILES.put(key, '{"nodes":[]}');
    const fixedId = `fx${o.orderId.slice(0, 10)}`;
    await env.DB.prepare("insert into order_files (id, order_id, kind, name, file_key, size, created_at) values (?, ?, 'fixed', 'flow-0.fixed.json', ?, 12, ?)")
      .bind(fixedId, o.orderId, key, Date.now()).run();
    expect((await detail(o.cookie, o.orderId)).files.map((f: Body) => f.id)).toEqual([input]);
    const listed = (await (await call('GET', '/api/orders', undefined, o.cookie)).json()) as Body;
    expect(listed.orders[0].files.map((f: Body) => f.id)).toEqual([input]);
    expect((await call('GET', `/api/orders/${o.orderId}/files/${fixedId}`, undefined, o.cookie)).status).toBe(404);

    await setStatus(o.orderId, 'delivered', ', delivered_at = 1');
    expect((await detail(o.cookie, o.orderId)).files.map((f: Body) => f.kind)).toEqual(['input', 'fixed']);
    const dl = await call('GET', `/api/orders/${o.orderId}/files/${fixedId}`, undefined, o.cookie);
    expect(dl.status).toBe(200);
    expect(dl.headers.get('content-disposition')).toBe('attachment; filename="flow-0.fixed.json"');
    expect(dl.headers.get('x-content-type-options')).toBe('nosniff');
    expect(dl.headers.get('cache-control')).toBe('no-store');
    expect(await dl.text()).toBe('{"nodes":[]}');
  });

  it("the client's own input downloads at any time; a removed file never; another user's never", async () => {
    const o = await requested();
    const id = ((await (await inputs(o.cookie, o.orderId)).json()) as Body).file.id;
    const dl = await call('GET', `/api/orders/${o.orderId}/files/${id}`, undefined, o.cookie);
    expect(dl.status).toBe(200);
    expect(JSON.parse(await dl.text())).toHaveLength(12);
    const other = await account();
    expect((await call('GET', `/api/orders/${o.orderId}/files/${id}`, undefined, other.cookie)).status).toBe(404);
    expect((await call('GET', `/api/orders/${o.orderId}/files/${id}`)).status).toBe(401);
    await env.DB.prepare('update order_files set deleted_at = 1 where id = ?').bind(id).run();
    expect((await call('GET', `/api/orders/${o.orderId}/files/${id}`, undefined, o.cookie)).status).toBe(404);
    expect((await detail(o.cookie, o.orderId)).files).toEqual([]);
  });

  it('a file row of another order is not reachable through this order', async () => {
    const a = await requested();
    const b = await requested();
    const id = ((await (await inputs(b.cookie, b.orderId)).json()) as Body).file.id;
    // b's file id through b's cookie but a's order id (b does not own a), and through a's own order id.
    expect((await call('GET', `/api/orders/${a.orderId}/files/${id}`, undefined, a.cookie)).status).toBe(404);
  });
});

describe('attachment()', () => {
  it("an ASCII name as is; any other name also as filename*, with ' ( ) * encoded (RFC 5987, QA30)", () => {
    expect(attachment('flow-0.fixed.json')).toBe('attachment; filename="flow-0.fixed.json"');
    expect(attachment("it's (é)*.json")).toBe(`attachment; filename="it's (_)*.json"; filename*=UTF-8''it%27s%20%28%C3%A9%29%2A.json`);
    expect(attachment('a"b\\c.json')).toBe('attachment; filename="a_b_c.json"; filename*=UTF-8\'\'a%22b%5Cc.json');
  });
});

describe('GET /api/orders (the list with details)', () => {
  it('each order with lines, events and visible files, newest first; only the account’s own', async () => {
    const o = await requested();
    await withOrder();
    const b = (await (await call('GET', '/api/orders', undefined, o.cookie)).json()) as Body;
    expect(b.orders).toHaveLength(1);
    expect(b.orders[0]).toMatchObject({ id: o.orderId, status: 'data_requested', lines: [expect.objectContaining({ size: 'M' })], files: [] });
    expect(b.orders[0].events.map((e: Body) => e.to)).toEqual(['pending_payment', 'paid', 'data_requested']);
    expect(b.orders[0]).not.toHaveProperty('stripeSessionId');
  });
});

describe('invoices', () => {
  async function invoiced() {
    const o = await requested();
    await runHoldedInvoice(env, { orderId: o.orderId });
    return o;
  }

  it('GET /api/invoices lists the account’s issued invoices: number, date, totalMinor, currency, orderId', async () => {
    const o = await invoiced();
    await requested(); // another account's
    const mine2 = await withOrder(); // not paid: no invoice
    void mine2;
    const res = await call('GET', '/api/invoices', undefined, o.cookie);
    expect(res.status).toBe(200);
    const row = (await orderRow(o.orderId))!;
    const b = (await res.json()) as Body;
    expect(b).toEqual({
      invoices: [{ number: 'F260001', date: madridDate(row.paid_at), totalMinor: row.total_minor, netMinor: row.net_minor, currency: 'USD', orderId: o.orderId, orderNumber: row.number, lines: ['flow-0.json'], status: 'data_requested' }],
    });
  });

  it('GET /api/invoices/:orderId/pdf streams the PDF from Holded for the owner only', async () => {
    const o = await invoiced();
    const res = await call('GET', `/api/invoices/${o.orderId}/pdf`, undefined, o.cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="invoice-F260001.pdf"');
    expect(await res.text()).toContain('%PDF-1.4');
    const other = await account();
    expect((await call('GET', `/api/invoices/${o.orderId}/pdf`, undefined, other.cookie)).status).toBe(404);
    const unpaid = await withOrder();
    expect((await call('GET', `/api/invoices/${unpaid.orderId}/pdf`, undefined, unpaid.cookie)).status).toBe(404);
  });

  it('Holded down → 503 JSON "We couldn’t load the invoice. Try again in a minute."; Holded settings missing → the same 503', async () => {
    const o = await invoiced();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    holded.failNext('invoice-pdf', { status: 502 });
    const res = await call('GET', `/api/invoices/${o.orderId}/pdf`, undefined, o.cookie);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'unavailable', message: 'We couldn’t load the invoice. Try again in a minute.' });
    env.HOLDED_API_KEY = '';
    const off = await call('GET', `/api/invoices/${o.orderId}/pdf`, undefined, o.cookie);
    expect(off.status).toBe(503);
    expect(await off.json()).toEqual({ error: 'unavailable', message: 'We couldn’t load the invoice. Try again in a minute.' });
  });

  it('with the orders feature off: the invoices and upload routes answer 404', async () => {
    const o = await requested();
    env.FEATURES = { orders: false, billing: true, n8n: true };
    expect((await call('GET', '/api/invoices', undefined, o.cookie)).status).toBe(404);
    expect((await inputs(o.cookie, o.orderId)).status).toBe(404);
    expect((await call('GET', `/api/orders/${o.orderId}/files/x`, undefined, o.cookie)).status).toBe(404);
  });
});
