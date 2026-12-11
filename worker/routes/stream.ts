// GET /api/stream: one Server-Sent Events stream per open portal page (plan 3, Task 3). Server changes reach the browser
// here instead of by polling: each LiveEvent from worker/lib/bus.ts is written as `event: {type}` with JSON `data`.
// The browser client is src/lib/live.ts; nginx serves this path unbuffered (`location = /api/stream` in nginx.conf).
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { AppEnv } from '../env';
import { isAdminEmail } from '../lib/admin';
import { armAt, openStreams, subscribe, type LiveEvent } from '../lib/bus';
import { fail } from '../lib/http';
import { requireUser } from '../lib/session';

/** A comment line this often keeps Cloudflare (drops a connection idle for 100 s) and nginx from closing the stream. */
export const HEARTBEAT_MS = 25_000;
/** Open streams per account; the next one is a 429. */
export const MAX_STREAMS_PER_USER = 5;
/** The browser's reconnect delay after a dropped connection. */
const RETRY_MS = 5_000;

export const stream = new Hono<AppEnv>();

stream.get('/', requireUser(), (c) => {
  const user = c.get('user')!;
  const session = c.get('session')!;
  if (openStreams(user.id) >= MAX_STREAMS_PER_USER) return fail(c, 429, 'too_many');
  const isAdmin = isAdminEmail(c.env, user.email);
  c.header('Cache-Control', 'no-store');
  c.header('X-Accel-Buffering', 'no');
  // streamSSE runs this callback synchronously up to its first await, so the subscription below is in place before the
  // next request can count this user's streams.
  const res = streamSSE(c, async (s) => {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => (finish = resolve));
    // Writes go out in order; a write to a stream the client has left resolves quietly (Hono swallows it).
    let queue: Promise<unknown> = Promise.resolve();
    const write = (text: string) => (queue = queue.then(() => s.write(text)));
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
      await finished;
    } finally {
      unsubscribe();
      clearInterval(heartbeat);
      cancelExpiry();
      await queue;
    }
  });
  // The connection ends with the stream: a kept-alive idle socket would hold up server.close() on shutdown for the
  // keep-alive timeout, and a stream connection is not reused anyway.
  res.headers.set('Connection', 'close');
  return res;
});
