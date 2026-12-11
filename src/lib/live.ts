// Live updates in the browser (plan 3, Task 3): one EventSource on GET /api/stream per page, opened by the portal shell
// (src/islands/Portal.ts), which re-dispatches every event on `window` as a `datonum:live` CustomEvent for the page's own
// island. Nothing here fetches on a timer: data changes arrive as events, and after a dropped connection the page refetches
// what it shows once (onReconnect). The only timer is the one-shot reconnect backoff after the browser gave up on the
// stream (401, 429, 503), preceded by one GET /api/me to tell a signed-out visitor from a busy server.
import type { LiveEvent } from '../../worker/lib/bus';
import { signInUrl } from './api';

export type { LiveEvent };

/** The `window` CustomEvent pages listen to; `detail` is a LiveSignal. */
export const LIVE_EVENT = 'datonum:live';
/** What `datonum:live` carries: a server event, or `reconnect` (refetch what the page shows, one request per resource). */
export type LiveSignal = LiveEvent | { type: 'reconnect' };

/** One-shot waits before a new source after the browser closed one; the last value repeats. */
export const RECONNECT_BACKOFF_MS = [5_000, 15_000, 60_000] as const;

/** Own sign-outs in flight on this page (sign out, sign out everywhere, delete account): the page navigates itself. */
let ownSignOuts = 0;

/**
 * Call before this page ends its own session: the `signed_out` event that follows then closes the stream without sending
 * the visitor to /sign-in, so the page's own navigation wins. Returns the function to call if the request failed.
 */
export function expectSignOut(): () => void {
  ownSignOuts += 1;
  let undone = false;
  return () => {
    if (!undone) (undone = true), (ownSignOuts -= 1);
  };
}

const TYPES: LiveEvent['type'][] = ['order', 'quotes', 'workflows', 'n8n', 'billing', 'admin', 'signed_out'];
const CLOSED = 2;

/** Opens the stream. Returns the function that closes it (and cancels a pending reconnect). */
export function connectLive(o: { onEvent(e: LiveEvent): void; onReconnect(): void }): () => void {
  let source: EventSource | null = null;
  let stopped = false;
  let hadError = false;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const open = () => {
    if (stopped) return;
    const es = new EventSource('/api/stream');
    source = es;
    es.addEventListener('hello', () => {
      attempt = 0;
      if (hadError) {
        hadError = false;
        o.onReconnect();
      }
    });
    for (const type of TYPES) {
      es.addEventListener(type, (m) => {
        if (es !== source) return;
        let e: LiveEvent;
        try {
          e = { ...(JSON.parse((m as MessageEvent<string>).data) as object), type } as LiveEvent;
        } catch {
          return;
        }
        if (type === 'signed_out') {
          es.close();
          source = null;
          o.onEvent(e);
          if (ownSignOuts > 0) stopped = true;
          else void check();
          return;
        }
        o.onEvent(e);
      });
    }
    es.addEventListener('error', () => {
      if (es !== source) return;
      hadError = true;
      // CONNECTING: the browser reconnects by itself after `retry`. CLOSED: it gave up (401, 429, 503).
      if (es.readyState === CLOSED) {
        source = null;
        void check();
      }
    });
  };

  /** One GET /api/me: signed out → /sign-in; anything else → a new source after the next backoff step. */
  const check = async () => {
    if (stopped) return;
    let signedOut = false;
    try {
      const res = await fetch('/api/me', { credentials: 'same-origin', headers: { accept: 'application/json' } });
      signedOut = res.status === 401;
    } catch {
      signedOut = false;
    }
    if (stopped) return;
    if (signedOut) {
      stopped = true;
      location.replace(signInUrl(location.pathname + location.search));
      return;
    }
    hadError = true;
    const wait = RECONNECT_BACKOFF_MS[Math.min(attempt, RECONNECT_BACKOFF_MS.length - 1)]!;
    attempt += 1;
    timer = setTimeout(open, wait); // timer-ok: reconnect backoff, one shot; opens the stream, fetches nothing
  };

  open();
  return () => {
    stopped = true;
    clearTimeout(timer);
    source?.close();
    source = null;
  };
}

/** Pages: runs `fn` for each live signal the portal shell re-dispatches. Returns the function that stops listening. */
export function onLive(fn: (s: LiveSignal) => void): () => void {
  const h = (e: Event) => fn((e as CustomEvent<LiveSignal>).detail);
  window.addEventListener(LIVE_EVENT, h);
  return () => window.removeEventListener(LIVE_EVENT, h);
}

/** The portal shell: re-dispatches a signal on `window` for the page's islands. */
export function dispatchLive(s: LiveSignal): void {
  window.dispatchEvent(new CustomEvent<LiveSignal>(LIVE_EVENT, { detail: s }));
}
