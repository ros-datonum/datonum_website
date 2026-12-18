// src/lib/live.ts: one EventSource per page, one refetch per reconnect, never anything on a timer while the stream is open.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectLive, dispatchLive, expectSignOut, LIVE_EVENT, onLive, RECONNECT_BACKOFF_MS, STABLE_MS } from '../../src/lib/live';

type Listener = (e: { data?: string }) => void;

class FakeEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static all: FakeEventSource[] = [];
  readyState = 0;
  private listeners = new Map<string, Listener[]>();
  constructor(readonly url: string) {
    FakeEventSource.all.push(this);
  }
  addEventListener(type: string, fn: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  close() {
    this.readyState = 2;
  }
  emit(type: string, data?: unknown) {
    if (type === 'hello') this.readyState = 1;
    for (const fn of this.listeners.get(type) ?? []) fn({ data: data === undefined ? '{}' : JSON.stringify(data) });
  }
  /** A dropped connection the browser retries by itself (CONNECTING), or one it gave up on (CLOSED: 401, 429, 503). */
  fail(closed: boolean) {
    this.readyState = closed ? 2 : 0;
    for (const fn of this.listeners.get('error') ?? []) fn({});
  }
}

const last = () => FakeEventSource.all.at(-1)!;
let fetchMock: ReturnType<typeof vi.fn>;
let replace: ReturnType<typeof vi.fn>;
/** What HEAD /api/stream answers when the client checks why the browser closed the stream. */
const probeAnswers = (status: number) => fetchMock.mockImplementation(async () => new Response(null, { status }));
let win: EventTarget;
let doc: EventTarget & { visibilityState: string };
const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

beforeEach(() => {
  vi.useFakeTimers();
  FakeEventSource.all = [];
  fetchMock = vi.fn();
  replace = vi.fn();
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('location', { pathname: '/account/orders', search: '', replace });
  win = new EventTarget();
  doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function start() {
  const onEvent = vi.fn();
  const onReconnect = vi.fn();
  const onReady = vi.fn();
  const stop = connectLive({ onEvent, onReconnect, onReady });
  return { onEvent, onReconnect, onReady, stop };
}

describe('connectLive', () => {
  it('opens one EventSource on /api/stream; the first hello is not a reconnect; events reach onEvent', () => {
    const { onEvent, onReconnect } = start();
    expect(FakeEventSource.all).toHaveLength(1);
    expect(last().url).toBe('/api/stream');
    last().emit('hello');
    expect(onReconnect).not.toHaveBeenCalled();
    last().emit('workflows', { type: 'workflows', change: 'saved', count: 2 });
    last().emit('order', { type: 'order', orderId: 'o1', status: 'paid', change: 'status' });
    expect(onEvent.mock.calls.map((c) => c[0])).toEqual([
      { type: 'workflows', change: 'saved', count: 2 },
      { type: 'order', orderId: 'o1', status: 'paid', change: 'status' },
    ]);
    expect(LIVE_EVENT).toBe('datonum:live');
  });

  it('calls onReconnect exactly once per reconnect (after an error, on the next hello)', async () => {
    probeAnswers(200);
    const { onReconnect } = start();
    last().emit('hello');
    await vi.advanceTimersByTimeAsync(STABLE_MS);
    last().fail(false);
    await flush();
    expect(onReconnect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(FakeEventSource.all).toHaveLength(2);
    last().emit('hello');
    expect(onReconnect).toHaveBeenCalledTimes(1);
    last().emit('hello');
    expect(onReconnect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(STABLE_MS);
    last().fail(false);
    await flush();
    await vi.advanceTimersByTimeAsync(5_000);
    last().emit('hello');
    expect(onReconnect).toHaveBeenCalledTimes(2);
    expect(FakeEventSource.all).toHaveLength(3);
  });

  it('never lets the browser auto-retry: any error closes the source; unreachable server → 5, 15, 60 s, then only a wake', async () => {
    fetchMock.mockRejectedValue(new TypeError('unreachable'));
    start();
    last().emit('hello');
    last().fail(false); // CONNECTING: the browser would retry every `retry` ms
    expect(FakeEventSource.all[0]!.readyState).toBe(2);
    for (const ms of RECONNECT_BACKOFF_MS) {
      await flush();
      await vi.advanceTimersByTimeAsync(ms);
      last().fail(false);
      expect(last().readyState).toBe(2);
    }
    await flush();
    expect(FakeEventSource.all).toHaveLength(4);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(FakeEventSource.all).toHaveLength(4);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(FakeEventSource.all).toHaveLength(5);
  });

  it('a server that accepts and drops at once does not reset the steps: three waits, then only a wake', async () => {
    probeAnswers(200);
    start();
    for (const ms of RECONNECT_BACKOFF_MS) {
      last().emit('hello');
      last().fail(false);
      await flush();
      await vi.advanceTimersByTimeAsync(ms);
    }
    last().emit('hello');
    last().fail(false);
    await flush();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(FakeEventSource.all).toHaveLength(4);
  });

  it('never does anything on a timer while the stream is open', async () => {
    const { onEvent, onReconnect } = start();
    last().emit('hello');
    await vi.advanceTimersByTimeAsync(10 * 60 * 60 * 1000);
    expect(FakeEventSource.all).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onReconnect).not.toHaveBeenCalled();
    expect(onEvent).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the first hello calls onReady (the page loads then), once; later hellos are reconnects', async () => {
    const { onReady, onReconnect } = start();
    expect(onReady).not.toHaveBeenCalled();
    last().emit('hello');
    expect(onReady).toHaveBeenCalledOnce();
    expect(onReconnect).not.toHaveBeenCalled();
    probeAnswers(200);
    last().fail(false);
    await flush();
    await vi.advanceTimersByTimeAsync(5_000);
    last().emit('hello');
    expect(onReady).toHaveBeenCalledOnce();
    expect(onReconnect).toHaveBeenCalledOnce();
  });

  it('a stream that fails before its first hello still calls onReady once, so the page loads without it', async () => {
    probeAnswers(429);
    const { onReady } = start();
    last().fail(true);
    await flush();
    expect(onReady).toHaveBeenCalledOnce();
    const again = start();
    last().fail(false);
    expect(again.onReady).toHaveBeenCalledOnce();
    last().emit('hello');
    expect(again.onReady).toHaveBeenCalledOnce();
  });

  it('a closed stream checks HEAD /api/stream once; signed out goes to /sign-in with the page as return', async () => {
    probeAnswers(401);
    start();
    last().emit('hello');
    last().fail(true);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/stream');
    expect((fetchMock.mock.calls[0]![1] as RequestInit).method).toBe('HEAD');
    expect(replace).toHaveBeenCalledWith('/sign-in?return=%2Faccount%2Forders');
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(FakeEventSource.all).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('429 (stream cap): no timer at all; reconnects only on visible, focus or a user action, then refetches once', async () => {
    probeAnswers(429);
    const { onReconnect } = start();
    last().emit('hello');
    last().fail(true);
    await flush();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(FakeEventSource.all).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Hidden tab becoming hidden does nothing; becoming visible reconnects.
    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(FakeEventSource.all).toHaveLength(1);
    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(FakeEventSource.all).toHaveLength(2);
    // The wake listeners are gone: a second wake does not open another source.
    win.dispatchEvent(new Event('focus'));
    expect(FakeEventSource.all).toHaveLength(2);
    last().emit('hello');
    expect(onReconnect).toHaveBeenCalledOnce();
    for (const wake of ['focus', 'pointerdown', 'keydown']) {
      last().fail(true);
      await flush();
      const before = FakeEventSource.all.length;
      win.dispatchEvent(new Event(wake));
      expect(FakeEventSource.all).toHaveLength(before + 1);
    }
  });

  it('other failures (503, network): one-shot waits of 5, 15 and 60 s, then only a wake reconnects; a stream that stayed open resets it', async () => {
    expect(RECONNECT_BACKOFF_MS).toEqual([5_000, 15_000, 60_000]);
    probeAnswers(503);
    const { onReconnect } = start();
    for (const [i, ms] of RECONNECT_BACKOFF_MS.entries()) {
      last().fail(true);
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(i + 1);
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(FakeEventSource.all).toHaveLength(i + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(FakeEventSource.all).toHaveLength(i + 2);
      expect(vi.getTimerCount()).toBe(0);
    }
    // Past the last step: no timer, wait for the visitor.
    last().fail(true);
    await flush();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(FakeEventSource.all).toHaveLength(4);
    win.dispatchEvent(new Event('focus'));
    expect(FakeEventSource.all).toHaveLength(5);
    expect(onReconnect).not.toHaveBeenCalled();
    last().emit('hello');
    expect(onReconnect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(STABLE_MS);
    last().fail(true);
    await flush();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(FakeEventSource.all).toHaveLength(6);
  });

  it('a failed probe (network) counts as signed in and backs off', async () => {
    fetchMock.mockRejectedValue(new TypeError('offline'));
    start();
    last().fail(true);
    await flush();
    expect(replace).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(FakeEventSource.all).toHaveLength(2);
  });

  it('signed_out closes the stream, reaches onEvent and leads to /sign-in', async () => {
    probeAnswers(401);
    const { onEvent } = start();
    last().emit('hello');
    last().emit('signed_out', { type: 'signed_out' });
    expect(last().readyState).toBe(2);
    expect(onEvent).toHaveBeenCalledWith({ type: 'signed_out' });
    await flush();
    expect(replace).toHaveBeenCalledWith('/sign-in?return=%2Faccount%2Forders');
  });

  it('after expectSignOut (the page ends its own session), signed_out closes the stream without a redirect; undone, it redirects again', async () => {
    probeAnswers(401);
    const undo = expectSignOut();
    const first = start();
    last().emit('signed_out', { type: 'signed_out' });
    await flush();
    expect(first.onEvent).toHaveBeenCalledWith({ type: 'signed_out' });
    expect(last().readyState).toBe(2);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeEventSource.all).toHaveLength(1);
    undo();
    undo();
    start();
    last().emit('signed_out', { type: 'signed_out' });
    await flush();
    expect(replace).toHaveBeenCalledOnce();
  });

  it('the returned function closes the source and cancels a pending reconnect', async () => {
    probeAnswers(200);
    const { stop } = start();
    last().fail(true);
    await flush();
    stop();
    expect(last().readyState).toBe(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeEventSource.all).toHaveLength(1);
    // Nor does a wake after stop (429 path).
    probeAnswers(429);
    const paused = start();
    last().fail(true);
    await flush();
    paused.stop();
    win.dispatchEvent(new Event('focus'));
    expect(FakeEventSource.all).toHaveLength(2);
    const again = start();
    again.stop();
    expect(last().readyState).toBe(2);
  });
});

// Batch 4, item 1: /admin/scans and /admin/clients sometimes stayed on "Loading …". The shell dispatches the first `reconnect`
// on the stream's first hello; the page island's module can run after that (its chunk still loading while the session check
// and the hello land), so it subscribed too late and never loaded. A late subscriber now gets that first signal itself.
describe('onLive: the first signal reaches a page island whatever the order', () => {
  /** The shell as AdminShell and Portal wire it: the first hello dispatches `reconnect` for the page's island. */
  function shell() {
    return connectLive({ onReady: () => dispatchLive({ type: 'reconnect' }), onEvent: dispatchLive, onReconnect: () => dispatchLive({ type: 'reconnect' }) });
  }

  it('an island that subscribes after the first hello still gets one reconnect, and later events as usual', async () => {
    shell();
    last().emit('hello'); // the shell's first reconnect goes out before the island exists
    const island = vi.fn();
    onLive(island);
    await flush();
    expect(island.mock.calls.map((c) => c[0])).toEqual([{ type: 'reconnect' }]);
    last().emit('admin', { type: 'admin', change: 'scan' });
    expect(island.mock.calls.map((c) => c[0])).toEqual([{ type: 'reconnect' }, { type: 'admin', change: 'scan' }]);
  });

  it('an island that subscribes before the first hello gets exactly the real one (no extra)', async () => {
    shell();
    const island = vi.fn();
    onLive(island);
    await flush();
    expect(island).not.toHaveBeenCalled();
    last().emit('hello');
    await flush();
    expect(island.mock.calls.map((c) => c[0])).toEqual([{ type: 'reconnect' }]);
  });

  it('the late signal is not sent once the island stopped listening, and only a reconnect marks the page ready', async () => {
    dispatchLive({ type: 'admin', change: 'scan' } as never);
    const early = vi.fn();
    onLive(early);
    await flush();
    expect(early).not.toHaveBeenCalled();
    dispatchLive({ type: 'reconnect' });
    const late = vi.fn();
    const off = onLive(late);
    off();
    await flush();
    expect(late).not.toHaveBeenCalled();
  });
});
