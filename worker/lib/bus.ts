// The live-update bus (plan 3, Task 3): in-process, one API process. Routes and jobs publish after the transaction that
// caused the change has committed; GET /api/stream (worker/routes/stream.ts) subscribes one SSE stream per page.
//
// Events carry ids, statuses and counts only: never names, amounts or file contents. They go only to the owner's sessions;
// admin events go only to sessions whose email passes isAdminEmail (worker/lib/admin.ts).
//
// Multi-process extension (not built): `publish` would `pg_notify('live', json)` (payloads are ids only, far under the
// 8,000-byte limit) and each process would `listen('live')` and hand the events to its local subscribers.
import type { OrderStatus } from './orderStatus';

export type LiveEvent =
  | { type: 'order'; orderId: string; status: OrderStatus; change: 'status' | 'files' | 'invoice' | 'refund' | 'claim' | 'due' | 'measurement' }
  | { type: 'quotes'; change: 'created' | 'accepted' }
  | { type: 'workflows'; change: 'saved' | 'deleted' | 'rescanned'; count: number }
  // n8n sync (Task 15): counts and an enum reason only. `disconnected` lets the account's other open n8n pages drop the form.
  | { type: 'n8n'; phase: 'started' | 'progress' | 'done' | 'failed' | 'disconnected'; done?: number; total?: number; added?: number; changed?: number; noAi?: number; reason?: string }
  | { type: 'billing'; change: 'saved' }
  | {
      type: 'admin';
      change: 'order_paid' | 'inputs_received' | 'claim_filed' | 'job_failed' | 'quote_accepted' | 'other_paid_session' | 'inputs_60_day' | 'order' | 'settings' | 'scan' | 'client';
      orderId?: string;
      jobId?: number;
      /** The account a `client` or `scan` change concerns (an id, never an email). */
      userId?: string;
    }
  | { type: 'signed_out' };

/** Events for one account's own sessions, and the admin events (sessions whose email passes isAdminEmail). */
export type UserEvent = Exclude<LiveEvent, { type: 'admin' }>;
export type AdminEvent = Extract<LiveEvent, { type: 'admin' }>;

export type Subscriber = { userId: string; sessionHash: string; isAdmin: boolean };

type Entry = Subscriber & { send: (e: LiveEvent) => void; close: () => void };

const subscribers = new Set<Entry>();
/** Set by closeAll() (shutdown) until openBus() (startServer): no new streams meanwhile. */
let closing = false;

function deliver(entry: Entry, e: LiveEvent): void {
  try {
    entry.send(e);
  } catch {
    // A broken stream must not stop delivery to the others; its own abort handler unsubscribes it.
  }
}

/** Sends `e` to every open stream of `userId`. Call only after the transaction behind the change has committed. */
export function publish(userId: string, e: UserEvent): void {
  for (const s of [...subscribers]) if (s.userId === userId) deliver(s, e);
}

/** Sends `e` to every open stream of an admin session. */
export function publishAdmin(e: AdminEvent): void {
  for (const s of [...subscribers]) if (s.isAdmin) deliver(s, e);
}

/**
 * Registers one stream. `send` gets each event; `close` (optional) is called when the bus ends the stream (sign-out,
 * account deletion, shutdown). Returns the function that unsubscribes; calling it twice is harmless. While the bus is
 * closing, `close` runs at once and nothing is registered.
 */
export function subscribe(s: Subscriber, send: (e: LiveEvent) => void, close: () => void = () => undefined): () => void {
  if (closing) {
    close();
    return () => undefined;
  }
  const entry: Entry = { userId: s.userId, sessionHash: s.sessionHash, isAdmin: s.isAdmin, send, close };
  subscribers.add(entry);
  return () => void subscribers.delete(entry);
}

/** Open streams of one user (GET /api/stream caps them). */
export function openStreams(userId: string): number {
  let n = 0;
  for (const s of subscribers) if (s.userId === userId) n++;
  return n;
}

/** Sends `signed_out` to the streams of `userId` (only those of `sessionHash` when given) and closes them. */
export function endSessions(userId: string, sessionHash?: string): void {
  for (const s of [...subscribers]) {
    if (s.userId !== userId || (sessionHash !== undefined && s.sessionHash !== sessionHash)) continue;
    subscribers.delete(s);
    deliver(s, { type: 'signed_out' });
    s.close();
  }
}

/** Closes every stream without an event (server shutdown: the browsers reconnect to the next process) and refuses new ones. */
export function closeAll(): void {
  closing = true;
  const all = [...subscribers];
  subscribers.clear();
  for (const s of all) s.close();
}

/** Accepts streams again (startServer; tests). */
export function openBus(): void {
  closing = false;
}

/** True between closeAll() and openBus(): GET /api/stream answers 503. */
export function busClosing(): boolean {
  return closing;
}

/** Longest delay setTimeout accepts (about 24.8 days); a longer one fires at once. */
const MAX_DELAY = 2_147_483_647;

/** Calls `fn` once at epoch ms `at`, re-arming while the due time is beyond the timer limit. Returns a cancel function. */
export function armAt(at: number, fn: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    const wait = at - Date.now();
    if (wait <= 0) return fn();
    timer = setTimeout(arm, Math.min(wait, MAX_DELAY));
  };
  arm();
  return () => clearTimeout(timer);
}
