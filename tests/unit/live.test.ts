// src/lib/live.ts: one EventSource per page, one refetch per reconnect, never anything on a timer while the stream is open.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectLive, expectSignOut, LIVE_EVENT, RECONNECT_BACKOFF_MS } from '../../src/lib/live';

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
const meAnswers = (status: number) => fetchMock.mockResolvedValue(new Response(JSON.stringify(status === 200 ? { id: 'u' } : { error: 'signed_out' }), { status, headers: { 'content-type': 'application/json' } }));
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
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function start() {
  const onEvent = vi.fn();
  const onReconnect = vi.fn();
  const stop = connectLive({ onEvent, onReconnect });
  return { onEvent, onReconnect, stop };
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

  it('calls onReconnect exactly once per reconnect (after an error, on the next hello)', () => {
    const { onReconnect } = start();
    last().emit('hello');
    last().fail(false);
    last().fail(false);
    expect(onReconnect).not.toHaveBeenCalled();
    last().emit('hello');
    expect(onReconnect).toHaveBeenCalledTimes(1);
    last().emit('hello');
    expect(onReconnect).toHaveBeenCalledTimes(1);
    last().fail(false);
    last().emit('hello');
    expect(onReconnect).toHaveBeenCalledTimes(2);
    // The browser reconnected by itself: no extra source and no request.
    expect(FakeEventSource.all).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();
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

  it('a closed stream checks /api/me once; signed out goes to /sign-in with the page as return', async () => {
    meAnswers(401);
    start();
    last().emit('hello');
    last().fail(true);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/me');
    expect(replace).toHaveBeenCalledWith('/sign-in?return=%2Faccount%2Forders');
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(FakeEventSource.all).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('signed in but closed (429, 503): a new source after 5, 15, 60, 60 s, one shot each; a hello resets the backoff', async () => {
    expect(RECONNECT_BACKOFF_MS).toEqual([5_000, 15_000, 60_000]);
    meAnswers(200);
    const { onReconnect } = start();
    const waits = [5_000, 15_000, 60_000, 60_000];
    for (const [i, ms] of waits.entries()) {
      last().fail(true);
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(i + 1);
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(FakeEventSource.all).toHaveLength(i + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(FakeEventSource.all).toHaveLength(i + 2);
      expect(vi.getTimerCount()).toBe(0);
    }
    expect(onReconnect).not.toHaveBeenCalled();
    last().emit('hello');
    expect(onReconnect).toHaveBeenCalledTimes(1);
    last().fail(true);
    await flush();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(FakeEventSource.all).toHaveLength(6);
  });

  it('a failed /api/me (network) counts as signed in and backs off', async () => {
    fetchMock.mockRejectedValue(new TypeError('offline'));
    start();
    last().fail(true);
    await flush();
    expect(replace).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(FakeEventSource.all).toHaveLength(2);
  });

  it('signed_out closes the stream, reaches onEvent and leads to /sign-in', async () => {
    meAnswers(401);
    const { onEvent } = start();
    last().emit('hello');
    last().emit('signed_out', { type: 'signed_out' });
    expect(last().readyState).toBe(2);
    expect(onEvent).toHaveBeenCalledWith({ type: 'signed_out' });
    await flush();
    expect(replace).toHaveBeenCalledWith('/sign-in?return=%2Faccount%2Forders');
  });

  it('after expectSignOut (the page ends its own session), signed_out closes the stream without a redirect; undone, it redirects again', async () => {
    meAnswers(401);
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
    meAnswers(200);
    const { stop } = start();
    last().fail(true);
    await flush();
    stop();
    expect(last().readyState).toBe(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeEventSource.all).toHaveLength(1);
    const again = start();
    again.stop();
    expect(last().readyState).toBe(2);
  });
});
