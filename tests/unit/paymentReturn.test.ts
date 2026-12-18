import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

// The <payment-return> island (src/islands/PaymentReturn.ts) on a minimal stand-in for the browser: no DOM library is
// installed, so HTMLElement, customElements, window, document, location and history are small fakes, and the API calls are
// mocked with promises the test resolves in a chosen order (review I-3: a stream event that beats the order read).

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const api = vi.hoisted(() => ({ getOrder: vi.fn(), confirmPayment: vi.fn(), startCheckout: vi.fn() }));
vi.mock('../../src/lib/api', async (importOriginal) => ({ ...(await importOriginal<object>()), ...api }));

const ORDER = {
  id: 'ord1', number: 1038, status: 'paid', currency: 'USD', invoiceIssued: false, totalMinor: 138000, billingEmail: 'ap@acme.example',
  inputs: { min: 10, max: 20 },
  lines: [{ delivery: { min: 10, max: 10 } }, { delivery: { min: 10, max: 10 } }],
};

let Island: new () => HTMLElement & { connectedCallback(): void; innerHTML: string };
let listeners: Record<string, ((e: Event) => void)[]>;

beforeEach(async () => {
  vi.resetModules();
  listeners = {};
  class FakeElement {
    innerHTML = '';
    hidden = true;
    addEventListener(): void {}
    querySelector(): null { return null; }
  }
  vi.stubGlobal('HTMLElement', FakeElement);
  vi.stubGlobal('customElements', { define: (_: string, c: typeof Island) => (Island = c) });
  vi.stubGlobal('window', {
    addEventListener: (t: string, h: (e: Event) => void) => (listeners[t] ??= []).push(h),
    removeEventListener: () => undefined,
    dispatchEvent: () => true,
  });
  vi.stubGlobal('document', { querySelector: () => null, activeElement: null });
  vi.stubGlobal('location', { search: '?paid=ord1&session_id=cs_test_1', pathname: '/account/orders', hash: '' });
  vi.stubGlobal('history', { state: null, replaceState: () => undefined });
  vi.stubGlobal('CustomEvent', class { constructor(public type: string, public init: { detail: unknown }) {} get detail() { return this.init.detail; } });
  await import('../../src/islands/PaymentReturn');
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

/** The stream signal as the portal shell re-dispatches it (src/lib/live.ts). */
function live(detail: Record<string, unknown>): void {
  for (const [type, hs] of Object.entries(listeners)) for (const h of hs) h({ type, detail } as unknown as Event);
}
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('payment return banner', () => {
  test('a "paid" stream event that arrives before the order read is redrawn with the order line once the read lands (I-3)', async () => {
    const order = deferred<typeof ORDER>();
    const confirm = deferred<string>();
    api.getOrder.mockReturnValue(order.promise);
    api.confirmPayment.mockReturnValue(confirm.promise);
    const el = new Island();
    el.connectedCallback();
    live({ type: 'reconnect' }); // the shell's first live signal starts the island
    await flush();
    live({ type: 'order', orderId: 'ord1', status: 'paid', change: 'status' }); // the webhook's event beats both calls
    expect(el.innerHTML).toContain('Payment received');
    expect(el.innerHTML).not.toContain('Order #1038');
    confirm.resolve('paid');
    await flush();
    order.resolve(ORDER);
    await flush();
    expect(el.innerHTML).toContain('Order #1038 · 2 fixes · $1,380. The receipt is on its way to ap@acme.example.');
    expect(el.innerHTML).toContain('delivery takes 10 working days from then');
  });

  test('the read landing before the event: one banner with the order line (the usual order)', async () => {
    api.getOrder.mockResolvedValue(ORDER);
    api.confirmPayment.mockResolvedValue('paid');
    const el = new Island();
    el.connectedCallback();
    live({ type: 'reconnect' });
    await flush();
    await flush();
    expect(el.innerHTML).toContain('Order #1038 · 2 fixes · $1,380.');
  });

  test('nothing is drawn by the order read alone while no state is known', async () => {
    const confirm = deferred<string>();
    api.getOrder.mockResolvedValue(ORDER);
    api.confirmPayment.mockReturnValue(confirm.promise);
    const el = new Island();
    el.connectedCallback();
    live({ type: 'reconnect' });
    await flush();
    expect(el.innerHTML).toBe('');
    confirm.resolve('paid');
    await flush();
    expect(el.innerHTML).toContain('Order #1038');
  });
});

// Review r-1 (batch 4, item 8): a redraw replaces the banner's nodes; focus that was in it moves to the new heading.
describe('payment return banner: focus across a redraw', () => {
  /** The island with a fake DOM of its own: each innerHTML write makes a new heading; contains() knows only the banner's nodes. */
  async function paidBanner() {
    api.getOrder.mockResolvedValue(ORDER);
    api.confirmPayment.mockResolvedValue('paid');
    const el = new Island() as unknown as HTMLElement & { connectedCallback(): void; contains(n: unknown): boolean };
    const headings: { focus: ReturnType<typeof vi.fn> }[] = [];
    let html = '';
    Object.defineProperty(el, 'innerHTML', { get: () => html, set: (v: string) => { html = v; headings.push({ focus: vi.fn() }); } });
    (el as unknown as { querySelector(s: string): unknown }).querySelector = (sel: string) => (sel === 'h2' ? headings.at(-1) ?? null : null);
    el.contains = (n: unknown) => headings.includes(n as never);
    el.connectedCallback();
    live({ type: 'reconnect' });
    await flush();
    await flush();
    expect(html).toContain('Payment received');
    return { el, headings };
  }

  test('focus on the heading: the invoice redraw focuses the new heading', async () => {
    const { headings } = await paidBanner();
    const before = headings.at(-1)!;
    (document as unknown as { activeElement: unknown }).activeElement = before;
    live({ type: 'order', orderId: 'ord1', change: 'invoice' });
    expect(headings.length).toBeGreaterThan(1);
    expect(headings.at(-1)).not.toBe(before);
    expect(headings.at(-1)!.focus).toHaveBeenCalledTimes(1);
  });

  test('focus elsewhere on the page: a redraw leaves it there', async () => {
    const { headings } = await paidBanner();
    (document as unknown as { activeElement: unknown }).activeElement = { somewhere: 'else' };
    const calls = headings.map((h) => h.focus.mock.calls.length);
    live({ type: 'order', orderId: 'ord1', change: 'invoice' });
    expect(headings.at(-1)!.focus).not.toHaveBeenCalled();
    expect(headings.slice(0, calls.length).map((h) => h.focus.mock.calls.length)).toEqual(calls);
  });
});
