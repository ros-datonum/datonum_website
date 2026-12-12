// GET /api/stream: one Server-Sent Events stream per open portal page (plan 3, Task 3). Server changes reach the browser
// here instead of by polling: each LiveEvent from worker/lib/bus.ts is written as `event: {type}` with JSON `data`.
// The browser client is src/lib/live.ts; nginx serves this path unbuffered (`location = /api/stream` in nginx.conf).
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { AppEnv } from '../env';
import { isAdminEmail } from '../lib/admin';
import { armAt, busClosing, openStreams, subscribe, type LiveEvent } from '../lib/bus';
import { fail } from '../lib/http';
import { requireUser } from '../lib/session';

/** A comment line this often keeps Cloudflare (drops a connection idle for 100 s) and nginx from closing the stream. */
export const HEARTBEAT_MS = 25_000;
/** Open streams per account; the next one is a 429. */
export const MAX_STREAMS_PER_USER = 5;
/** The browser's reconnect delay after a dropped connection. */
const RETRY_MS = 5_000;

/** Writes queued but not yet taken by the client; past this the client has stopped reading and the stream ends. */
export const MAX_WRITES_IN_FLIGHT = 32;

/** Tests only: runs after loadUser and before the subscription (to land a sign-out in between). */
export const streamTesting: { beforeSubscribe: null | (() => Promise<void>) } = { beforeSubscribe: null };

export const stream = new Hono<AppEnv>();

const SSE_HEADERS = { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' };

stream.get('/', requireUser(), async (c) => {
  const user = c.get('user')!;
  const session = c.get('session')!;
  if (streamTesting.beforeSubscribe) await streamTesting.beforeSubscribe();
  if (busClosing()) return fail(c, 503, 'unavailable');
  if (openStreams(user.id) >= MAX_STREAMS_PER_USER) return fail(c, 429, 'too_many');
  // Hono answers HEAD with this GET handler. A HEAD never reads a body, so it must not subscribe: it answers what a GET
  // would get now (the client asks this after the browser closed a stream: 401, 429, 503 or 200) and holds nothing.
  if (c.req.method === 'HEAD') return c.body(null, 200, SSE_HEADERS);
  const isAdmin = isAdminEmail(c.env, user.email);
  c.header('Cache-Control', 'no-store');
  c.header('X-Accel-Buffering', 'no');
  // streamSSE runs this callback synchronously up to its first await, so the subscription below is in place before the
  // next request can count this user's streams.
  const res = streamSSE(c, async (s) => {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => (finish = resolve));
    // Writes go out in order; a write to a stream the client has left resolves quietly (Hono swallows it). A client that
    // stops reading leaves writes pending: past MAX_WRITES_IN_FLIGHT the stream ends (the browser reconnects, the page
    // refetches once) instead of the queue growing.
    let queue: Promise<unknown> = Promise.resolve();
    let inFlight = 0;
    let stalled = false;
    const write = (text: string) => {
      if (stalled) return;
      if (inFlight >= MAX_WRITES_IN_FLIGHT) {
        stalled = true;
        finish();
        return;
      }
      inFlight += 1;
      queue = queue.then(() => s.write(text)).finally(() => (inFlight -= 1));
    };
    const send = (e: LiveEvent) => {
      write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      if (e.type === 'signed_out') finish();
    };
    const unsubscribe = subscribe({ userId: user.id, sessionHash: session.hash, isAdmin }, send, () => finish());
    s.onAbort(() => finish());
    write(`retry: ${RETRY_MS}\nevent: hello\ndata: {}\n\n`);
    const heartbeat = setInterval(() => write(': hb\n\n'), HEARTBEAT_MS);
    const cancelExpiry = armAt(session.expiresAt, () => finish());
    try {
      // A sign-out that ran between loadUser and subscribe found no stream to end: check the session once more.
      const still = await c.env.DB.prepare('select 1 as ok from sessions where id_hash = ?').bind(session.hash).first<{ ok: number }>().catch(() => ({ ok: 1 }));
      if (!still) send({ type: 'signed_out' });
      await finished;
    } finally {
      unsubscribe();
      clearInterval(heartbeat);
      cancelExpiry();
      // A stalled client never takes the pending writes: cancel the stream so they settle and the response ends.
      if (stalled) s.abort();
      await queue;
    }
  });
  // The connection ends with the stream: a kept-alive idle socket would hold up server.close() on shutdown for the
  // keep-alive timeout, and a stream connection is not reused anyway.
  res.headers.set('Connection', 'close');
  return res;
});
