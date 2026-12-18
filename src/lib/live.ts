// Live updates in the browser (plan 3, Task 3): one EventSource on GET /api/stream per page, opened by the portal shell
// (src/islands/Portal.ts), which re-dispatches every event on `window` as a `datonum:live` CustomEvent for the page's own
// island. Nothing here fetches on a timer: data changes arrive as events, and after a dropped connection the page refetches
// what it shows once (onReconnect). The page's first load also waits for the first `hello` (onReady), so nothing that
// changes between that load and the subscription is lost. An island that subscribes after that first signal (its module ran
// late) gets one `reconnect` of its own from onLive, so a page never stays on "Loading".
// The browser's own EventSource auto-retry is never used: on any error the source is closed and one HEAD /api/stream tells
// why: signed out → /sign-in; 429 (too many open tabs) → no timer, the stream comes back when the tab becomes visible,
// gets focus or the visitor acts; anything else (server unreachable, 503, a stream that ended) → one-shot waits of 5, 15
// and 60 s, then the same wake events. The steps reset only after a stream stayed open for STABLE_MS, so a server that
// accepts and drops at once cannot keep the client retrying. There is no repeating timer.
import type { LiveEvent } from '../../worker/lib/bus';
import { signInUrl } from './api';

export type { LiveEvent };

/** The `window` CustomEvent pages listen to; `detail` is a LiveSignal. */
export const LIVE_EVENT = 'datonum:live';
/** What `datonum:live` carries: a server event, or `reconnect` (refetch what the page shows, one request per resource). */
export type LiveSignal = LiveEvent | { type: 'reconnect' };

/** One-shot waits before a new source after the browser closed one (not after a 429); after the last, only a wake. */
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
/** A stream open at least this long counts as healthy: its next failure starts the backoff steps from the first. */
export const STABLE_MS = 60_000;

/**
 * Opens the stream. `onReady` runs once: on the first `hello`, or on the first failure before one (the page then loads
 * without live updates). `onReconnect` runs once per later `hello` that follows an error. Returns the function that
 * closes the stream (and cancels a pending reconnect).
 */
export function connectLive(o: { onEvent(e: LiveEvent): void; onReconnect(): void; onReady?(): void }): () => void {
  let source: EventSource | null = null;
  let stopped = false;
  let hadError = false;
  let ready = false;
  let attempt = 0;
  let openedAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unwake: (() => void) | null = null;

  const markReady = () => {
    if (ready) return;
    ready = true;
    o.onReady?.();
  };

  /** Reconnects on the next sign the visitor is here: the tab becomes visible, gets focus, or a click or key press. */
  const waitForWake = () => {
    const wake = () => {
      if (document.visibilityState === 'hidden') return;
      unwake?.();
      unwake = null;
      open();
    };
    const targets: [EventTarget, string][] = [[document, 'visibilitychange'], [window, 'focus'], [window, 'pointerdown'], [window, 'keydown']];
    for (const [t, type] of targets) t.addEventListener(type, wake);
    unwake = () => {
      for (const [t, type] of targets) t.removeEventListener(type, wake);
    };
  };

  const open = () => {
    if (stopped) return;
    const es = new EventSource('/api/stream');
    source = es;
    es.addEventListener('hello', () => {
      if (es !== source) return;
      openedAt = Date.now();
      if (!ready) {
        hadError = false;
        markReady();
        return;
      }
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
      // Whether the browser would retry (CONNECTING) or gave up (CLOSED: 401, 429, 503): close it and decide here.
      es.close();
      source = null;
      hadError = true;
      if (openedAt && Date.now() - openedAt >= STABLE_MS) attempt = 0;
      openedAt = 0;
      markReady();
      void check();
    });
  };

  /** One HEAD /api/stream (it subscribes nothing): 401 → /sign-in; 429 → wait for a wake; else the next backoff step. */
  const check = async () => {
    if (stopped) return;
    let status = 0;
    try {
      status = (await fetch('/api/stream', { method: 'HEAD', credentials: 'same-origin' })).status;
    } catch {
      status = 0;
    }
    if (stopped) return;
    if (status === 401) {
      stopped = true;
      location.replace(signInUrl(location.pathname + location.search));
      return;
    }
    hadError = true;
    if (status === 429 || attempt >= RECONNECT_BACKOFF_MS.length) return waitForWake();
    const wait = RECONNECT_BACKOFF_MS[attempt]!;
    attempt += 1;
    timer = setTimeout(open, wait); // timer-ok: reconnect backoff after an error, one shot, at most three in a row; opens the stream
  };

  open();
  return () => {
    stopped = true;
    clearTimeout(timer);
    unwake?.();
    unwake = null;
    source?.close();
    source = null;
  };
}

/**
 * Set on `window` once the shell has dispatched its first `reconnect` (the session is confirmed and the stream is ready). A
 * page island's module can run after that: its chunk may still be loading while the session check and the first hello land.
 * Kept on `window` under a global symbol, so two copies of this module on one page agree.
 */
const READY = Symbol.for('datonum.live.ready');
type ReadyFlag = { [READY]?: boolean };

/**
 * Pages: runs `fn` for each live signal the portal shell re-dispatches. Returns the function that stops listening. An island
 * that subscribes after the shell's first `reconnect` gets one `reconnect` of its own (in a microtask, never on a timer), so
 * it always loads once, whatever order the shell and the island start in.
 */
export function onLive(fn: (s: LiveSignal) => void): () => void {
  let on = true;
  const h = (e: Event) => fn((e as CustomEvent<LiveSignal>).detail);
  window.addEventListener(LIVE_EVENT, h);
  if ((window as unknown as ReadyFlag)[READY]) {
    queueMicrotask(() => {
      if (on) fn({ type: 'reconnect' });
    });
  }
  return () => {
    on = false;
    window.removeEventListener(LIVE_EVENT, h);
  };
}

/** The portal shell: re-dispatches a signal on `window` for the page's islands. */
export function dispatchLive(s: LiveSignal): void {
  if (s.type === 'reconnect') (window as unknown as ReadyFlag)[READY] = true;
  window.dispatchEvent(new CustomEvent<LiveSignal>(LIVE_EVENT, { detail: s }));
}
