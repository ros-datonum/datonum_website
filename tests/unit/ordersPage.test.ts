// Plan 3, Task 8: the pure views of the Orders page (board Portal, Orders), the inputs dialog (board Portal-Dialogs #1) and the
// invoices table (board Portal, Invoices and billing), plus the shared file checks the browser and the API both use.
import { describe, expect, test } from 'vitest';
import { DEFAULT_SETTINGS, type PublicSettings } from '../../src/lib/settings';
import {
  MAX_PROOF_FILES, maxUploadBytes, inputsNeeded, cleanFileName, uploadErrorText, countItems, fileExt, inputsDialogView, invoiceRows, orderCardView, personalDataHints, personalDataWarning,
  pageActions, quoteCardView, liveRefusedText, goLiveDeadline, goLiveLastDay, ORDERS_COPY, WITHDRAWAL_CONSENT, WITHDRAW_COPY, WITHDRAW_STATUSES, withdrawUntil, type OrderDetail, type QuoteItem,
} from '../../src/lib/orderView';

const DS = DEFAULT_SETTINGS;
const custom = (over: (s: PublicSettings) => void): PublicSettings => {
  const s = structuredClone(DEFAULT_SETTINGS) as PublicSettings;
  over(s);
  return s;
};
const D = (iso: string) => Date.parse(`${iso}T10:00:00Z`);
const lineOf = (size: 'S' | 'M' | 'L', name = 'support-inbox.json'): OrderDetail['lines'][number] => ({
  id: 1, workflowId: 'w', kind: 'fix', name, size, unitMinor: 69000, amountMinor: 69000, taxMinor: 0,
  guarantee: { offered: false, minMinor: null, basis: null, monthlyMinor: null },
});
function order(o: Partial<OrderDetail> = {}): OrderDetail {
  return {
    id: 'ord1', number: 1042, status: 'data_requested', currency: 'USD', invoiceIssued: true, subtotalMinor: 69000, netMinor: 69000,
    taxKind: 'not-subject', taxRatePct: 0, taxMinor: 0, totalMinor: 69000, buyerKind: 'business', buyerName: 'Acme', withdrawnAt: null, billingEmail: 'ap@acme.io', createdAt: D('2026-12-01'),
    paidAt: D('2026-12-02'), inputsRequestedAt: D('2026-12-02'), inputsReceivedAt: null, dueDate: null, deliveredAt: null, liveAt: null, measureUntil: null,
    doneAt: null, refundedAt: null, cancelledAt: null, lines: [lineOf('M')],
    events: [
      { at: D('2026-12-01'), from: null, to: 'pending_payment' },
      { at: D('2026-12-02'), from: 'pending_payment', to: 'paid' },
      { at: D('2026-12-02'), from: 'paid', to: 'data_requested' },
    ],
    files: [], testedOn: null, result: null,
    ...o,
  };
}
const steps = (o: OrderDetail) => orderCardView(o, { settings: DS, n8n: true }).timeline.map((s) => `${s.label}:${s.state}:${s.date ?? ''}`);

describe('orderCardView: the order card (board Portal, Orders)', () => {
  test('data requested: board header, title, status and timeline with dates; the inputs card', () => {
    const v = orderCardView(order(), { settings: DS, n8n: true });
    expect(v.anchor).toBe('order-ord1');
    expect(v.head).toBe('Order #1042 · 2 Dec 2026');
    expect(v.title).toBe('support-inbox.json · Size M · $690');
    expect(v.status).toEqual({ label: 'Data requested', tone: 'ac' });
    expect(steps(order())).toEqual(['Paid:done:2 Dec', 'Data requested:current:2 Dec', 'In progress:todo:', 'Delivered:todo:', 'Measuring:todo:', 'Done:todo:']);
    expect(v.inputs).toEqual({
      title: 'We need 10–20 past inputs for this workflow',
      text: 'Export recent executions from n8n, or connect n8n and pick them. Remove personal data first.',
      action: 'Upload inputs',
    });
    expect(v.sent).toBeNull();
    expect(v.delivered).toBeNull();
    expect(v.pay).toBeNull();
  });

  test('several lines: "2 fixes · $1,380" and the lines listed; the inputs card says "each workflow"; n8n off drops the n8n advice', () => {
    const o = order({ lines: [lineOf('M', 'lead-qualifier.json'), lineOf('M')], netMinor: 138000, totalMinor: 138000 });
    const v = orderCardView(o, { settings: DS, n8n: false });
    expect(v.title).toBe('2 fixes · $1,380');
    expect(v.lines).toEqual(['lead-qualifier.json · Size M', 'support-inbox.json · Size M']);
    expect(v.inputs).toEqual({ title: 'We need 10–20 past inputs for each workflow', text: 'Export recent executions from n8n. Remove personal data first.', action: 'Upload inputs' });
    expect(orderCardView(order(), { settings: DS, n8n: true }).lines).toEqual([]);
  });

  test('inputs received: the files with their item counts, the total, the due date; no "We need" card', () => {
    const o = order({
      inputsReceivedAt: D('2026-12-03'), dueDate: '2026-12-17',
      files: [
        { id: 'f1', kind: 'input', name: 'inputs-batch-1.json', size: 10, items: 6, createdAt: 1 },
        { id: 'f2', kind: 'input', name: 'inputs-batch-2.json', size: 10, items: 1, createdAt: 2 },
      ],
    });
    const v = orderCardView(o, { settings: DS, n8n: true });
    expect(v.inputs).toBeNull();
    expect(v.sent).toEqual({
      title: 'Your inputs',
      files: [{ id: 'f1', name: 'inputs-batch-1.json', meta: '6 items', href: '/api/orders/ord1/files/f1' }, { id: 'f2', name: 'inputs-batch-2.json', meta: '1 item', href: '/api/orders/ord1/files/f2' }],
      total: '7 inputs sent',
      due: 'Delivery due 17 Dec',
      action: 'Upload more',
    });
    // In progress: still open for more inputs.
    expect(orderCardView({ ...o, status: 'in_progress' }, { settings: DS, n8n: true }).sent?.action).toBe('Upload more');
    expect(orderCardView({ ...o, status: 'delivered', deliveredAt: D('2026-12-15') }, { settings: DS, n8n: true }).sent?.action).toBeNull();
  });

  test('measuring: "Measuring until 5 Dec" (warn tone), the measuring step dated from live_at, delivered files listed', () => {
    const o = order({
      status: 'measuring', number: 1038, paidAt: D('2026-11-24'), deliveredAt: D('2026-11-28'), liveAt: D('2026-11-28'), measureUntil: D('2026-12-05'),
      lines: [lineOf('S', 'content-digest.json')], netMinor: 19900, totalMinor: 19900,
      events: [
        { at: D('2026-11-24'), from: 'pending_payment', to: 'paid' }, { at: D('2026-11-24'), from: 'paid', to: 'data_requested' },
        { at: D('2026-11-25'), from: 'data_requested', to: 'in_progress' }, { at: D('2026-11-28'), from: 'in_progress', to: 'delivered' },
        { at: D('2026-11-28'), from: 'delivered', to: 'measuring' },
      ],
      files: [
        { id: 'i1', kind: 'input', name: 'in.json', size: 1, items: 12, createdAt: 1 },
        { id: 'x1', kind: 'fixed', name: 'content-digest.fixed.json', size: 1, items: null, createdAt: 2 },
        { id: 'r1', kind: 'report', name: 'report.pdf', size: 1, items: null, createdAt: 3 },
      ],
    });
    const v = orderCardView(o, { settings: DS, n8n: true });
    expect(v.head).toBe('Order #1038 · 24 Nov 2026');
    expect(v.title).toBe('content-digest.json · Size S · $199');
    expect(v.status).toEqual({ label: 'Measuring until 5 Dec', tone: 'wn' });
    expect(steps(o)).toEqual(['Paid:done:24 Nov', 'Data requested:done:24 Nov', 'In progress:done:25 Nov', 'Delivered:done:28 Nov', 'Measuring:current:28 Nov', 'Done:todo:']);
    expect(v.delivered).toEqual({
      title: 'Delivered',
      files: [{ id: 'x1', name: 'content-digest.fixed.json', href: '/api/orders/ord1/files/x1' }, { id: 'r1', name: 'report.pdf', href: '/api/orders/ord1/files/r1' }],
      tested: null,
    });
    expect(v.live).toBeNull();
    expect(v.result).toBeNull();
    expect(v.inputs).toBeNull();
  });

  test('done: every step checked; pending payment: "Waiting for payment" with "Continue to payment"; cancelled and refunded', () => {
    const done = order({ status: 'done', doneAt: D('2026-12-20'), events: [...order().events, { at: D('2026-12-20'), from: 'measuring', to: 'done' }] });
    expect(orderCardView(done, { settings: DS, n8n: true }).timeline.every((s) => s.state === 'done')).toBe(true);
    expect(orderCardView(done, { settings: DS, n8n: true }).status).toEqual({ label: 'Done', tone: 'ac' });
    const pending = order({ status: 'pending_payment', paidAt: null, inputsRequestedAt: null, invoiceIssued: false, events: [order().events[0]!] });
    const p = orderCardView(pending, { settings: DS, n8n: true });
    expect(p.head).toBe('Order #1042 · 1 Dec 2026');
    expect(p.status).toEqual({ label: 'Waiting for payment', tone: 'muted' });
    expect(p.pay).toEqual({ label: 'Continue to payment' });
    expect(p.inputs).toBeNull();
    expect(p.timeline.every((s) => s.state === 'todo')).toBe(true);
    expect(orderCardView(order({ status: 'cancelled' }), { settings: DS, n8n: true }).status).toEqual({ label: 'Canceled', tone: 'muted' });
    expect(orderCardView(order({ status: 'refunded' }), { settings: DS, n8n: true }).status).toEqual({ label: 'Refunded', tone: 'muted' });
    expect(orderCardView(order({ status: 'cancelled' }), { settings: DS, n8n: true }).inputs).toBeNull();
    expect(steps(order({ status: 'cancelled' }))).toEqual(['Paid:done:2 Dec', 'Data requested:done:2 Dec', 'In progress:todo:', 'Delivered:todo:', 'Measuring:todo:', 'Done:todo:']);
  });

  test('the spend-proof block: with an S or M line that carries the guarantee, until delivery; lists what was sent (QA28)', () => {
    const offered = (size: 'S' | 'M' | 'L'): OrderDetail['lines'][number] => ({ ...lineOf(size), guarantee: { offered: true, minMinor: 100000, basis: 'stated', monthlyMinor: 120000 } });
    const g = (o: Partial<OrderDetail> = {}) => order({ lines: [offered('M')], ...o });
    const v = orderCardView(g({ files: [{ id: 'p1', kind: 'spend_proof', name: 'openai-nov.pdf', size: 1, items: null, createdAt: 1 }] }), { settings: DS, n8n: true });
    expect(v.proof).toEqual({
      title: 'Provider invoice for the payback guarantee',
      text: 'Upload your model provider’s invoice for the month you ordered. We use it to confirm your monthly spend.',
      files: [{ id: 'p1', name: 'openai-nov.pdf', href: '/api/orders/ord1/files/p1' }],
      action: 'Upload invoice',
    });
    // An S or M line the guarantee was not offered on has nothing to prove; nor has an L line.
    expect(orderCardView(order({ lines: [lineOf('S')] }), { settings: DS, n8n: true }).proof).toBeNull();
    expect(orderCardView(order({ lines: [lineOf('M')] }), { settings: DS, n8n: true }).proof).toBeNull();
    expect(orderCardView(order({ lines: [lineOf('L')] }), { settings: DS, n8n: true }).proof).toBeNull();
    expect(orderCardView(g({ lines: [lineOf('S'), offered('M')] }), { settings: DS, n8n: true }).proof).not.toBeNull();
    expect(orderCardView(g({ status: 'delivered', deliveredAt: 1 }), { settings: DS, n8n: true }).proof).toBeNull();
    expect(orderCardView(g({ status: 'pending_payment' }), { settings: DS, n8n: true }).proof).not.toBeNull();
    expect(orderCardView(g({ status: 'cancelled' }), { settings: DS, n8n: true }).proof).toBeNull();
  });

  test('pageActions: one primary per page: the first order waiting for inputs, else the first unpaid one', () => {
    const cards = [orderCardView(order({ id: 'a', status: 'in_progress' }), { settings: DS, n8n: true }), orderCardView(order({ id: 'b' }), { settings: DS, n8n: true }), orderCardView(order({ id: 'c' }), { settings: DS, n8n: true })];
    expect(pageActions(cards)).toEqual({ primary: 'b' });
    // A paid order waiting for inputs comes before an unpaid one; an unpaid one alone gets it.
    expect(pageActions([orderCardView(order({ id: 'p', status: 'pending_payment' }), { settings: DS, n8n: true }), cards[1]!])).toEqual({ primary: 'b' });
    expect(pageActions([orderCardView(order({ id: 'p', status: 'pending_payment' }), { settings: DS, n8n: true }), cards[0]!])).toEqual({ primary: 'p' });
    expect(pageActions([cards[0]!])).toEqual({ primary: null });
  });

  test('delivered: the "It’s live" panel names the last day, delivery + 14 days as a Madrid day (plan 3b, Task 8)', () => {
    const o = order({ status: 'delivered', deliveredAt: D('2026-12-16'), testedOn: 16 });
    expect(orderCardView(o, { settings: DS, n8n: true }).live?.deadline).toBe('Click “It’s live” by 30 Dec. If you don’t, we’ll close the order.');
    // 23:30 UTC on 16 Dec is already 17 Dec in Madrid: the last day follows Madrid.
    const late = order({ status: 'delivered', deliveredAt: Date.parse('2026-12-16T23:30:00Z') });
    expect(orderCardView(late, { settings: DS, n8n: true }).live?.deadline).toBe('Click “It’s live” by 31 Dec. If you don’t, we’ll close the order.');
  });

  test('goLiveLastDay and goLiveDeadline (QB8): 14 calendar days after the delivery’s Madrid day, ending at midnight Madrid, across clock changes', () => {
    expect(goLiveLastDay(D('2026-12-16'))).toBe('2026-12-30');
    expect(goLiveDeadline(D('2026-12-16'))).toBe(Date.UTC(2026, 11, 30, 22, 59, 59, 999));
    // Summer time starts on 28 Mar 2027: the last day (3 Apr) ends at 22:00 UTC.
    expect(goLiveLastDay(Date.UTC(2027, 2, 20, 11, 0))).toBe('2027-04-03');
    expect(goLiveDeadline(Date.UTC(2027, 2, 20, 11, 0))).toBe(Date.UTC(2027, 3, 3, 21, 59, 59, 999));
    // Winter time from 25 Oct 2026; delivered 23:30 CEST on 20 Oct (21:30 UTC): the last day is 3 Nov, ending at 23:00 UTC.
    expect(goLiveLastDay(Date.UTC(2026, 9, 20, 21, 30))).toBe('2026-11-03');
    expect(goLiveDeadline(Date.UTC(2026, 9, 20, 21, 30))).toBe(Date.UTC(2026, 10, 3, 22, 59, 59, 999));
    // The card names the same day.
    const o = order({ status: 'delivered', deliveredAt: Date.UTC(2027, 2, 20, 11, 0) });
    expect(orderCardView(o, { settings: DS, n8n: true }).live?.deadline).toBe('Click “It’s live” by 3 Apr. If you don’t, we’ll close the order.');
  });

  test('"It’s live" refused (409) on an order closed without going live: the close copy; none when it went live meanwhile', () => {
    expect(ORDERS_COPY.liveClosed).toBe('This order closed 14 days after delivery, so you can’t mark it live now.');
    expect(liveRefusedText(order({ status: 'done', liveAt: null }))).toBe(ORDERS_COPY.liveClosed);
    expect(liveRefusedText(order({ status: 'measuring', liveAt: D('2026-12-10') }))).toBeNull();
    expect(liveRefusedText(order({ status: 'done', liveAt: D('2026-12-10') }))).toBeNull();
    expect(liveRefusedText(order({ status: 'refunded' }))).toBeNull();
    expect(liveRefusedText(undefined)).toBeNull();
  });

  test('no bracket placeholders in any state', () => {
    for (const status of ['pending_payment', 'paid', 'data_requested', 'in_progress', 'delivered', 'measuring', 'done', 'refunded', 'cancelled'] as const) {
      const v = orderCardView(order({ status, measureUntil: D('2026-12-05') }), { settings: DS, n8n: true });
      const words: string[] = [];
      JSON.stringify(v, (_k, x) => (typeof x === 'string' && words.push(x), x));
      expect(words.join(' '), status).not.toMatch(/\[[^\]]*\]/);
    }
  });
});

describe('the inputs dialog (board Portal-Dialogs #1)', () => {
  test('one workflow: the board title and sub; the count and "Send N inputs"', () => {
    const v = inputsDialogView(order(), [{ items: 6 }, { items: 4 }], DS);
    expect(v.title).toBe('Send past inputs for support-inbox.json');
    expect(v.sub).toBe('Order #1042. We test the fixed copy on these and check it gives the same results.');
    expect(v.ready).toBe('10 inputs ready');
    expect(v.send).toBe('Send 10 inputs');
    expect(v.consent).toBe('I confirm these inputs contain no personal or sensitive data, or that I have removed or anonymized it. I’m responsible for what I send.');
    expect(v.mix).toBe('Pick a mix: typical messages and a few unusual ones.');
  });
  test('fewer than 10 items is allowed, with the hint "10–20 needed"; one input is singular', () => {
    expect(inputsDialogView(order(), [{ items: 6 }], DS).ready).toBe('6 inputs ready · 10–20 needed');
    expect(inputsDialogView(order(), [{ items: 1 }], DS)).toMatchObject({ ready: '1 input ready · 10–20 needed', send: 'Send 1 input' });
    expect(inputsDialogView(order(), [{ items: 24 }], DS).ready).toBe('24 inputs ready');
    expect(inputsDialogView(order(), [], DS).send).toBe('Send inputs');
  });
  test('several workflows: the order in the title, "each fixed copy" in the sub (QA29 copy)', () => {
    const v = inputsDialogView(order({ lines: [lineOf('M', 'a.json'), lineOf('S', 'b.json')] }), [], DS);
    expect(v.title).toBe('Send past inputs for order #1042');
    expect(v.sub).toBe('Order #1042. We run each fixed copy on these inputs and check it gives the same results.');
  });
});

describe('input limits from the settings (plan 4, Task 2)', () => {
  const s = custom((x) => (x.inputs = { min: 5, max: 15, maxFileMb: 2 }));
  test('inputsNeeded is the settings range, and it flows into the inputs copy', () => {
    expect(inputsNeeded(s)).toEqual({ min: 5, max: 15 });
    expect(inputsDialogView(order(), [{ items: 4 }], s).ready).toBe('4 inputs ready · 5–15 needed');
    expect(inputsDialogView(order(), [{ items: 6 }], s).ready).toBe('6 inputs ready');
    expect(orderCardView(order(), { settings: s, n8n: true }).inputs?.title).toBe('We need 5–15 past inputs for this workflow');
    expect(orderCardView(order({ lines: [lineOf('M', 'a.json'), lineOf('S', 'b.json')] }), { settings: s, n8n: true }).inputs?.title).toBe('We need 5–15 past inputs for each workflow');
  });
  test('the upload cap and its words follow maxFileMb', () => {
    expect(maxUploadBytes(s)).toBe(2 * 1024 * 1024);
    expect(uploadErrorText('too_large', s)).toBe('This file is over 2 MB. Split it into smaller files.');
  });
});

describe('invoiceRows (board Portal, Invoices and billing)', () => {
  test('number, date, order, amount without VAT through formatMinor, status, the PDF link and the entry anchor', () => {
    const rows = invoiceRows([
      { number: 'INV-2026-0012', date: '2026-12-02', totalMinor: 83490, netMinor: 69000, currency: 'USD', orderId: 'o1', orderNumber: 1042, lines: ['support-inbox.json'], status: 'data_requested' },
      { number: 'INV-2026-0009', date: '2026-11-24', totalMinor: 19900, netMinor: 19900, currency: 'EUR', orderId: 'o2', orderNumber: 1038, lines: ['a.json', 'b.json'], status: 'refunded' },
      { number: 'INV-2026-0010', date: '2026-11-25', totalMinor: 19900, netMinor: 19900, currency: 'EUR', orderId: 'o3', orderNumber: 1039, lines: ['c.json'], status: 'cancelled' },
    ]);
    expect(rows).toEqual([
      { anchor: 'invoice-o1', number: 'INV-2026-0012', date: '2 Dec 2026', order: '#1042 · support-inbox.json', amount: '$690', status: 'Paid', tone: 'ac', pdf: '/api/invoices/o1/pdf', pdfLabel: 'PDF' },
      { anchor: 'invoice-o2', number: 'INV-2026-0009', date: '24 Nov 2026', order: '#1038 · 2 fixes', amount: '€199', status: 'Refunded', tone: 'muted', pdf: '/api/invoices/o2/pdf', pdfLabel: 'PDF' },
      // A cancelled order's invoice is not shown as paid (QA30).
      { anchor: 'invoice-o3', number: 'INV-2026-0010', date: '25 Nov 2026', order: '#1039 · c.json', amount: '€199', status: 'Canceled', tone: 'muted', pdf: '/api/invoices/o3/pdf', pdfLabel: 'PDF' },
    ]);
  });
});

describe('file checks shared by the dialog and the API', () => {
  test('maxUploadBytes is 8 MiB by default; fileExt lower-cases and maps jpeg to jpg', () => {
    expect(maxUploadBytes(DS)).toBe(8 * 1024 * 1024);
    expect(uploadErrorText('too_large', DS)).toBe('This file is over 8 MB. Split it into smaller files.');
    expect(MAX_PROOF_FILES).toBe(5);
    expect(uploadErrorText('too_many_files', DS, 'proof')).toBe('You’ve added the maximum of 5 files to this order.');
    expect(uploadErrorText('not_accepting_inputs', DS)).toBe('This order no longer takes new files.');
    expect(fileExt('a.JSON')).toBe('json');
    expect(fileExt('shot.jpeg')).toBe('jpg');
    expect(fileExt('noext')).toBeNull();
    expect(fileExt('.json')).toBeNull();
  });
  test('cleanFileName keeps only the last path part, without control or bidi characters', () => {
    expect(cleanFileName('../../etc/\u202epasswd.json')).toBe('passwd.json');
    expect(cleanFileName('C:\\Users\\me\\in.csv')).toBe('in.csv');
    expect(cleanFileName('  \u0000 ')).toBe('file');
    expect(cleanFileName(`${'a'.repeat(300)}.json`)).toHaveLength(200);
  });
  test('countItems: a JSON array → its length; an object with one list → that list; another object → 1; CSV rows; TXT lines', () => {
    expect(countItems('json', '[1,2,3]')).toBe(3);
    expect(countItems('json', '{"data":[{"a":1},{"a":2}]}')).toBe(2);
    expect(countItems('json', '{"a":1}')).toBe(1);
    expect(countItems('json', '{"a":')).toBeNull();
    expect(countItems('csv', 'h1,h2\na,b\nc,d\n')).toBe(2);
    expect(countItems('csv', 'h1,h2\n')).toBe(0);
    expect(countItems('txt', 'one\n\n two \n')).toBe(2);
  });
  test('personalDataHints: email addresses and phone numbers, never blocking; dates and ids are not phones', () => {
    expect(personalDataHints('write to ana@example.com today')).toEqual(['email']);
    expect(personalDataHints('call +44 20 7946 0958')).toEqual(['phone']);
    expect(personalDataHints('(415) 555-0132 or bob@x.io')).toEqual(['email', 'phone']);
    expect(personalDataHints('{"id":48211,"at":"2026-12-04T16:02:00Z","n":1234567890123}')).toEqual([]);
    expect(personalDataWarning(['email'])).toBe('This file looks like it has email addresses in it. Remove them or replace them with made-up ones.');
    expect(personalDataWarning(['phone'])).toBe('This file looks like it has phone numbers in it. Remove them or replace them with made-up ones.');
    expect(personalDataWarning(['email', 'phone'])).toBe('This file looks like it has email addresses and phone numbers in it. Remove them or replace them with made-up ones.');
    expect(personalDataWarning([])).toBeNull();
  });
});

describe('quoteCardView: what the buyer agrees to (plan 3b)', () => {
  const item: QuoteItem = { id: 'q1', title: 'Support stack', workflows: 14, aiNodes: 61, amountMinor: 450000, currency: 'USD', deliveryDays: 15, validUntil: '2027-01-10', expired: false } as QuoteItem;
  test('an individual carries the withdrawal consent and no DPA', () => {
    expect(quoteCardView(item, 'private').agree).toEqual({ dpa: false, consent: WITHDRAWAL_CONSENT.text });
  });
  test('a business, or no billing yet, agrees to the Terms and the DPA', () => {
    expect(quoteCardView(item, 'business').agree).toEqual({ dpa: true, consent: null });
    expect(quoteCardView(item, null).agree).toEqual({ dpa: true, consent: null });
    expect(quoteCardView(item).agree).toEqual({ dpa: true, consent: null });
  });
});

describe('withdraw: "Withdraw from contract" for an individual (plan 3b, Task 6)', () => {
  // Paid 2 Dec 2026, 11:00 in Madrid: the last day is 16 Dec (email 3's date), to its last instant in Madrid.
  const paidAt = D('2026-12-02');
  const priv = (o: Partial<OrderDetail> = {}) => order({ buyerKind: 'private', buyerName: 'Ana López', paidAt, ...o });
  const day = (n: number) => paidAt + n * 86_400_000;

  test('the card shows withdraw for a private data_requested order on day 13 with the until date, not on day 15, not for a business', () => {
    const v = orderCardView(priv(), { settings: DS, n8n: true, email: 'ana@me.example' }, day(13));
    expect(v.withdraw).toEqual({
      label: 'Withdraw from contract',
      until: 'You can withdraw until 16 Dec 2026.',
      title: 'Withdraw from order #1042?',
      body: 'We’ll cancel the order and refund the full amount within 14 days.',
      sendTo: 'We’ll send the confirmation to ana@me.example. Name on the order: Ana López.',
      yes: 'Confirm withdrawal',
      no: 'Keep the order',
    });
    expect(orderCardView(priv(), { settings: DS, n8n: true }, day(15)).withdraw).toBeNull();
    expect(orderCardView(order({ paidAt }), { settings: DS, n8n: true }, day(3)).withdraw).toBeNull();
    // "Cancel order" (terms §10) stays alongside it for everyone before inputs.
    expect(orderCardView(priv(), { settings: DS, n8n: true }, day(3)).cancel).not.toBeNull();
  });

  test('the last day counts to its end in Madrid: 23:59 on 16 Dec yes, 00:00 on 17 Dec no', () => {
    const until = withdrawUntil(priv())!;
    expect(until).toBe(Date.parse('2026-12-16T23:00:00Z') - 1);
    expect(orderCardView(priv(), { settings: DS, n8n: true }, until).withdraw).not.toBeNull();
    expect(orderCardView(priv(), { settings: DS, n8n: true }, until + 1).withdraw).toBeNull();
    // Summer time: paid 10 Jun 2027 at 10:00 Madrid → until the end of 24 Jun (22:00 UTC).
    expect(withdrawUntil(priv({ paidAt: Date.parse('2027-06-10T08:00:00Z') }))).toBe(Date.parse('2027-06-24T22:00:00Z') - 1);
  });

  test('statuses: paid, data requested and in progress only; withdrawn already or unpaid: none', () => {
    expect(WITHDRAW_STATUSES).toEqual(['paid', 'data_requested', 'in_progress']);
    for (const status of ['pending_payment', 'paid', 'data_requested', 'in_progress', 'delivered', 'measuring', 'done', 'refunded', 'cancelled'] as const) {
      expect(withdrawUntil(priv({ status })) !== null, status).toBe(WITHDRAW_STATUSES.includes(status));
    }
    expect(withdrawUntil(priv({ withdrawnAt: day(1) }))).toBeNull();
    expect(withdrawUntil(priv({ paidAt: null }))).toBeNull();
    expect(withdrawUntil(order({ paidAt }))).toBeNull();
  });

  test('inputs sent: the confirm step says we refund the price of the work not done; without the account email the billing email stands in', () => {
    const v = orderCardView(priv({ status: 'in_progress', inputsReceivedAt: day(1) }), { settings: DS, n8n: true }, day(2));
    expect(v.withdraw!.body).toBe('We’ll stop the work, cancel the order and refund the price of the work we haven’t done yet within 14 days. We’ll email you the amount.');
    expect(v.withdraw!.sendTo).toBe('We’ll send the confirmation to ap@acme.io. Name on the order: Ana López.');
    expect(v.cancel).toBeNull();
    const file = { id: 'f', kind: 'input' as const, name: 'in.json', size: 1, items: 2, createdAt: day(1) };
    expect(orderCardView(priv({ files: [file] }), { settings: DS, n8n: true }, day(2)).withdraw!.body).toBe(WITHDRAW_COPY.bodyShare);
  });

  test('the error copy', () => {
    expect(WITHDRAW_COPY.tooLate).toBe('You can’t withdraw from this order anymore. Either the 14 days have passed or we’ve delivered the work.');
    expect(WITHDRAW_COPY.failed).toBe('We couldn’t record that just now. Try again, or email legal@datonum.com.');
  });
});
