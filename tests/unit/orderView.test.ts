// The order dialog's view (board Portal-Dialogs #2), pure: amounts through formatMinor, "[n]" from DELIVERY_DAYS, the guarantee per line.
import { describe, expect, test } from 'vitest';
import { DEFAULT_SETTINGS, type PublicSettings } from '../../src/lib/settings';
import { buyerName, WITHDRAWAL_CONSENT, WITHDRAWAL_DAYS, withdrawalEndDate, CLAIM_COPY, claimEligibility, claimView, claimOpensDays, claimClosesDays, claimFullWeeks, coveredLines, dayText, resultFigures, writeToUsHref, orderCardView, pageActions, ORDERS_COPY, savingView, FIX_CODES, MAX_STATED_SPEND, ORDER_COPY, PAYMENT_COPY, orderHref, paymentStateFor, paymentView, readPaymentReturn, type OrderDetail, parseSpend, deliveryDaysText, orderDialogView, orderTitle, quoteErrorText, tooManyText, CANCEL_COPY, type ServerQuote } from '../../src/lib/orderView';

type Line = ServerQuote['lines'][number];
const line = (o: Partial<Line> & Pick<Line, 'workflowId' | 'size' | 'unitMinor'>): Line => ({
  name: o.workflowId, amountMinor: o.unitMinor, taxMinor: 0,
  guarantee: { minMinor: o.size === 'L' ? null : o.size === 'S' ? 30000 : 100000, offered: false, basis: null, monthlyMinor: null },
  ...o,
});
const NOT_SUBJECT_NOTE_TEXT = 'Operación no sujeta al IVA — Art. 69.Uno.1.° Ley 37/1992';
const NOT_SUBJECT = { kind: 'not-subject' as const, ratePct: 0 as const, note: NOT_SUBJECT_NOTE_TEXT };
const VAT = { kind: 'spanish-vat' as const, ratePct: 21 as const, note: null };
const quote = (lines: Line[], tax: ServerQuote['tax'] = NOT_SUBJECT): ServerQuote => {
  const subtotalMinor = lines.reduce((a, l) => a + l.unitMinor, 0);
  const netMinor = lines.reduce((a, l) => a + l.amountMinor, 0);
  const taxMinor = lines.reduce((a, l) => a + l.taxMinor, 0);
  return { lines, subtotalMinor, netMinor, tax, taxMinor, totalMinor: netMinor + taxMinor };
};
const rows = [
  { id: 'a', name: 'lead-qualifier', nodes: 12, hotspots: 4 },
  { id: 'b', name: 'support-inbox', nodes: 6, hotspots: 1 },
  { id: 'c', name: 'big-one', nodes: 30, hotspots: 9 },
];
const DS = DEFAULT_SETTINGS;
const custom = (over: (s: PublicSettings) => void): PublicSettings => {
  const s = structuredClone(DEFAULT_SETTINGS) as PublicSettings;
  over(s);
  return s;
};
const GB = { kind: 'business' as const, name: 'Acme Automation Ltd', country: 'GB', vatId: null, viesValid: null };

describe('deliveryDaysText fills "[n]" from the delivery settings', () => {
  test('a custom L range', () => {
    expect(deliveryDaysText(['L'], custom((s) => (s.delivery.L = { min: 20, max: 30 })))).toBe('20–30');
    expect(deliveryDaysText(['S', 'L'], custom((s) => (s.delivery.L = { min: 20, max: 30 })))).toBe('5–30');
  });
  test('one size', () => {
    expect(deliveryDaysText(['M'], DS)).toBe('10');
    expect(deliveryDaysText(['S', 'S'], DS)).toBe('5');
    expect(deliveryDaysText(['L'], DS)).toBe('14–21');
  });
  test('mixed sizes give the range', () => {
    expect(deliveryDaysText(['S', 'M'], DS)).toBe('5–10');
    expect(deliveryDaysText(['L', 'S'], DS)).toBe('5–21');
    expect(deliveryDaysText(['M', 'L'], DS)).toBe('10–21');
  });
});

describe('orderDialogView: the buyer kind (plan 3b)', () => {
  const q = () => quote([line({ workflowId: 'a', size: 'M', unitMinor: 69000 })]);
  test('an individual: the consent box, the Terms-only label, invoiced by name', () => {
    const v = orderDialogView(q(), rows, { kind: 'private', name: 'Ana López', country: 'ES', vatId: null, viesValid: null }, 'EUR', DS);
    expect(v.consent).toEqual({ text: WITHDRAWAL_CONSENT.text });
    expect(v.terms).toEqual({ dpa: false });
    expect(v.invoiceTo).toBe('Invoice to Ana López');
  });
  test('a business: no consent box, Terms and the DPA', () => {
    const v = orderDialogView(q(), rows, GB, 'USD', DS);
    expect(v.consent).toBeNull();
    expect(v.terms).toEqual({ dpa: true });
  });
  test('the label copy', () => {
    expect(ORDER_COPY.termsPrivate).toBe('I agree to the Terms.');
  });
});

describe('orderDialogView', () => {
  test('two M lines in USD: board copy, amounts through formatMinor', () => {
    const v = orderDialogView(quote([line({ workflowId: 'a', size: 'M', unitMinor: 69000 }), line({ workflowId: 'b', size: 'M', unitMinor: 69000 })]), rows, GB, 'USD', DS);
    expect(v.title).toBe('Order 2 fixes');
    expect(v.sub).toBe('We fix a copy of each workflow, test it on your past inputs, and check the saving on your invoice.');
    expect(v.lines.map((l) => [l.name, l.size, l.meta, l.amount])).toEqual([
      ['lead-qualifier', 'M', '12 nodes · 4 cost hotspots', '$690'],
      ['support-inbox', 'M', '6 nodes · 1 cost hotspot', '$690'],
    ]);
    expect(Object.keys(v).sort()).toEqual(['consent', 'invoiceTo', 'lines', 'next', 'refund', 'spendField', 'sub', 'taxNote', 'terms', 'title', 'total', 'vat']);
    expect(v.vat).toBeNull();
    expect(v.total).toEqual({ label: 'Total, one-time', sub: 'ex. VAT · USD', value: '$1,380' });
    expect(v.next.title).toBe('What happens next');
    expect(v.next.steps).toEqual([
      'You pay on the next screen. Card, Apple Pay or Google Pay.',
      'We ask for 10–20 past inputs for each workflow.',
      'You get each fixed copy in 10 working days, then we measure the saving.',
    ]);
    expect(v.invoiceTo).toBe('Invoice to Acme Automation Ltd');
    expect(v.taxNote).toBe(NOT_SUBJECT_NOTE_TEXT);
  });

  test('one line: "Order fix"', () => {
    expect(orderTitle(1)).toBe('Order fix');
    expect(orderTitle(3)).toBe('Order 3 fixes');
  });

  test('guarantee per line: the offered line says so, an S/M line without the spend shows guaranteeIfLine, L shows nothing', () => {
    const offered = line({ workflowId: 'a', size: 'M', unitMinor: 69000, guarantee: { minMinor: 100000, offered: true, basis: 'stated', monthlyMinor: 100000 } });
    const unknown = line({ workflowId: 'b', size: 'S', unitMinor: 19900 });
    const big = line({ workflowId: 'c', size: 'L', unitMinor: 169000 });
    const v = orderDialogView(quote([offered, unknown, big]), rows, GB, 'USD', DS);
    expect(v.lines[0]!.guarantee).toEqual({ offered: true, text: '90-day payback guarantee' });
    expect(v.lines[1]!.guarantee).toEqual({ offered: false, text: '90-day payback guarantee if you spend $300+ a month on models' });
    expect(v.lines[2]!.guarantee).toBeNull();
    expect(v.refund).toBe('If the fix doesn’t save its price in 90 days, we refund it.');
    expect(v.spendField).toBe(true);
    expect(v.next.steps[2]).toBe('You get each fixed copy in 5–21 working days, then we measure the saving.');
  });

  test('no line offered: no refund sentence; only L lines: no spend field', () => {
    const v = orderDialogView(quote([line({ workflowId: 'b', size: 'M', unitMinor: 69000 })]), rows, GB, 'EUR', DS);
    expect(v.refund).toBeNull();
    expect(v.spendField).toBe(true);
    expect(v.lines[0]!.guarantee!.text).toBe('90-day payback guarantee if you spend €1,000+ a month on models');
    const l = orderDialogView(quote([line({ workflowId: 'c', size: 'L', unitMinor: 169000 })]), rows, GB, 'USD', DS);
    expect(l.spendField).toBe(false);
    expect(l.refund).toBeNull();
  });

  test('five lines: every line at list price and the net total equals the subtotal', () => {
    const ls = (['a', 'b', 'c', 'd', 'e'] as const).map((id) => line({ workflowId: id, size: 'S', unitMinor: 19900, amountMinor: 19900 }));
    const q = quote(ls, NOT_SUBJECT);
    expect(q.netMinor).toBe(q.subtotalMinor);
    const v = orderDialogView(q, rows, GB, 'USD', DS);
    expect(v.lines.map((l) => l.amount)).toEqual(['$199', '$199', '$199', '$199', '$199']);
    expect(v.total.value).toBe('$995');
  });

  test('spanish-vat: a "VAT 21%" row, the total includes it, no treatment note', () => {
    const ls = [line({ workflowId: 'a', size: 'M', unitMinor: 63900, taxMinor: 13419 })];
    const v = orderDialogView(quote(ls, VAT), rows, { kind: 'business' as const, name: 'Acme SL', country: 'ES', vatId: 'ESB12345678', viesValid: null }, 'EUR', DS);
    expect(v.vat).toEqual({ label: 'VAT 21%', value: '€134.19' });
    expect(v.total).toEqual({ label: 'Total, one-time', sub: 'incl. VAT · EUR', value: '€773.19' });
    expect(v.taxNote).toBeNull();
  });

  test('spanish-vat for an EU number VIES could not check: the preview has 21%, and says the VAT comes off if the number is valid (QA44)', () => {
    const v = orderDialogView(quote([line({ workflowId: 'a', size: 'M', unitMinor: 63900, taxMinor: 13419 })], VAT), rows, { kind: 'business' as const, name: 'Acme GmbH', country: 'DE', vatId: 'DE123456789', viesValid: null }, 'EUR', DS);
    expect(v.vat!.label).toBe('VAT 21%');
    expect(v.taxNote).toBe('We couldn’t check your VAT number just now, so this total includes 21% Spanish VAT. We check it again when you place the order. If the number is valid, the VAT comes off.');
  });

  test('reverse charge: no VAT row, the treatment note in small print', () => {
    const v = orderDialogView(quote([line({ workflowId: 'a', size: 'M', unitMinor: 63900 })], { kind: 'reverse-charge', ratePct: 0, note: 'Inversión del sujeto pasivo' }), rows, { kind: 'business' as const, name: 'Acme GmbH', country: 'DE', vatId: 'DE123456789', viesValid: true }, 'EUR', DS);
    expect(v.vat).toBeNull();
    expect(v.taxNote).toBe('Inversión del sujeto pasivo');
    expect(v.total.sub).toBe('ex. VAT · EUR');
  });

  test('a row the opener does not know still renders its line, without the meta', () => {
    const v = orderDialogView(quote([line({ workflowId: 'zz', name: 'other.json', size: 'S', unitMinor: 19900 })]), rows, GB, 'USD', DS);
    expect(v.lines[0]).toMatchObject({ name: 'other.json', meta: '' });
  });
});

describe('fixed copy', () => {
  test('board strings', () => {
    expect(ORDER_COPY.cancel).toBe('Cancel');
    expect(ORDER_COPY.cont).toBe('Continue to payment');
    expect(ORDER_COPY.edit).toBe('Edit');
    expect(ORDER_COPY.terms).toEqual({ before: 'I agree to the ', terms: 'Terms', mid: ' and the ', dpa: 'Data Processing Agreement', after: '.' });
  });
  test('no open placeholders in shipped dialog copy', () => {
    const all = JSON.stringify(ORDER_COPY) + orderDialogView(quote([line({ workflowId: 'a', size: 'M', unitMinor: 69000 })]), rows, GB, 'USD', DS).next.steps.join(' ');
    expect(all).not.toMatch(/\[[^\]]*\]/);
  });
  test('error texts', () => {
    expect(quoteErrorText('billing_required')).toMatch(/billing details/);
    expect(quoteErrorText('not_found')).toBeTruthy();
    expect(quoteErrorText('not_orderable')).toBeTruthy();
    expect(quoteErrorText('server_error')).toBeTruthy();
    expect(quoteErrorText('not_orderable')).toBe('One of these workflows has no fix we can offer at a fixed price.');
    expect(quoteErrorText('currency_mismatch')).toBe('Prices changed since this page loaded. Reload to see them.');
    expect(quoteErrorText('vies_unavailable')).toBe('We couldn’t check your VAT number just now. Try again in a few minutes.');
    // F-r2: the copy file's words, verbatim.
    expect(quoteErrorText('terms_changed')).toBe('Our terms changed a moment ago. Reload the page to see them, then place your order again.');
  });
  test('the stated-spend hint (QA21)', () => {
    expect(ORDER_COPY.spendLabel).toBe('Your monthly model spend');
    expect(ORDER_COPY.spendHint).toBe('Use the figure from your model provider’s invoice. The payback guarantee depends on it.');
  });
});

describe('parseSpend (the stated-spend field)', () => {
  test('reads grouped figures; empty means none stated', () => {
    expect(parseSpend('1,200')).toBe(1200);
    expect(parseSpend(' 1 200 ')).toBe(1200);
    expect(parseSpend('12.5')).toBe(12.5);
    expect(parseSpend('')).toBeUndefined();
    expect(parseSpend('   ')).toBeUndefined();
  });
  test('the same cap as the API: more is a field error, not a request', () => {
    expect(MAX_STATED_SPEND).toBe(10_000_000);
    expect(parseSpend('10,000,000')).toBe(10_000_000);
    expect(parseSpend('10,000,001')).toBeNull();
    expect(parseSpend('99999999')).toBeNull();
    expect(parseSpend('1e5')).toBeNull();
    expect(parseSpend('-5')).toBeNull();
    expect(parseSpend('lots')).toBeNull();
  });
});

describe('the return from Stripe (board Portal-Payment)', () => {
  const lineOf = (size: 'S' | 'M' | 'L'): OrderDetail['lines'][number] => ({
    id: 1, workflowId: 'w', kind: 'fix', name: 'x', size, unitMinor: 69000, amountMinor: 69000, taxMinor: 0,
    guarantee: { offered: false, minMinor: null, basis: null, monthlyMinor: null }, delivery: { ...DS.delivery[size] },
  });
  const order = (sizes: ('S' | 'M' | 'L')[], totalMinor: number, currency: 'USD' | 'EUR' | 'GBP' = 'USD'): OrderDetail => ({
    id: 'ord1', number: 1043, status: 'pending_payment', currency, invoiceIssued: false, subtotalMinor: totalMinor, netMinor: totalMinor, taxKind: 'not-subject',
    taxRatePct: 0, taxMinor: 0, totalMinor, buyerKind: 'business', buyerName: 'Acme', withdrawnAt: null, billingEmail: 'ros@acme.io', createdAt: 1, paidAt: null, inputsRequestedAt: null,
    inputsReceivedAt: null, dueDate: null, deliveredAt: null, liveAt: null, measureUntil: null, doneAt: null, refundedAt: null, cancelledAt: null,
    lines: sizes.map(lineOf), events: [], files: [], guaranteeDays: 90, termsVersion: 0, inputs: { min: 10, max: 20 },
  });

  test('paid: the board text with the order line, the receipt address and "[n]" from DELIVERY_DAYS', () => {
    const v = paymentView('paid', order(['M', 'M'], 138000), DS);
    expect(v.title).toBe('Payment received');
    expect(v.text).toBe('Order #1043 · 2 fixes · $1,380. The receipt is on its way to ros@acme.io.');
    expect(v.need).toEqual({
      title: 'One thing we need from you',
      text: 'Send 10–20 past inputs for each workflow. The work starts when they arrive, and delivery takes 10 working days from then.',
      action: { label: 'Send past inputs', href: '#order-ord1' },
    });
    expect(v.link).toEqual({ label: 'See the order', href: '#order-ord1' });
    expect(v.actions).toEqual([]);
    expect(paymentView('paid', order(['S', 'L'], 18900, 'GBP'), DS).need!.text).toContain('delivery takes 5–21 working days');
    expect(paymentView('paid', order(['S'], 17910, 'EUR'), DS).text).toBe('Order #1043 · 1 fix · €179.10. The receipt is on its way to ros@acme.io.');
  });

  test('plan 4 (T2-r2): the order’s own inputs range and delivery days, not the settings passed in', () => {
    const later = structuredClone(DEFAULT_SETTINGS) as PublicSettings;
    later.inputs = { min: 5, max: 15, maxFileMb: 8 };
    later.delivery.M = { min: 30, max: 30 };
    const o = order(['M'], 69000);
    expect(paymentView('paid', o, later).need!.text).toBe('Send 10–20 past inputs for each workflow. The work starts when they arrive, and delivery takes 10 working days from then.');
    const sold = { ...o, inputs: { min: 3, max: 8 }, lines: [{ ...o.lines[0]!, delivery: { min: 7, max: 12 } }] };
    expect(paymentView('paid', sold, DS).need!.text).toBe('Send 3–8 past inputs for each workflow. The work starts when they arrive, and delivery takes 7–12 working days from then.');
    // No order read yet: the settings passed in.
    expect(paymentView('paid', null, later).need!.text).toBe('Send 5–15 past inputs for each workflow. The work starts when they arrive.');
  });

  test('paid: "See the invoice" (its entry on Invoices and billing) once the invoice exists, from the event or the order read; never when not paid', () => {
    expect(paymentView('paid', order(['M'], 69000), DS).invoice).toBeNull();
    expect(paymentView('paid', order(['M'], 69000), DS, true).invoice).toEqual({ label: 'See the invoice', href: '/account/billing#invoice-ord1' });
    expect(paymentView('paid', { ...order(['M'], 69000), invoiceIssued: true }, DS).invoice).toEqual({ label: 'See the invoice', href: '/account/billing#invoice-ord1' });
    for (const s of ['pending', 'not_paid', 'cancelled', 'error'] as const) expect(paymentView(s, order(['M'], 69000), DS, true).invoice).toBeNull();
  });

  test('declined, cancelled, pending and error', () => {
    const d = paymentView('not_paid', order(['M'], 69000), DS);
    expect([d.title, d.text, d.foot]).toEqual(['The payment didn’t go through', 'Your bank declined it, and nothing was charged. Try another card, or ask your bank to allow the payment.', 'Your scans and the quote are saved.']);
    expect(d.actions).toEqual([{ label: 'Try again', pay: true }, { label: 'Back to workflows', href: '/account' }]);
    const c = paymentView('cancelled', order(['M', 'M'], 138000), DS);
    expect([c.title, c.text]).toEqual(['Payment canceled', 'Nothing was charged. Your quote for 2 fixes, $1,380, stays in your account.']);
    expect(c.actions).toEqual([{ label: 'Continue to payment', pay: true }, { label: 'Back to workflows', href: '/account' }]);
    expect(paymentView('pending', null, DS)).toMatchObject({ title: 'We’re confirming your payment', text: 'Stripe hasn’t confirmed it yet. This page updates as soon as it does.', actions: [] });
    expect(paymentView('error', null, DS)).toMatchObject({ title: PAYMENT_COPY.error, actions: [] });
  });

  test('a paid order that was cancelled or refunded: plain states with a link to the order, never "Try again"', () => {
    const c = paymentView('order_cancelled', order(['M'], 69000), DS);
    expect([c.title, c.text]).toEqual(['This order was canceled', 'We’re refunding your payment.']);
    expect(c.link).toEqual({ label: 'See the order', href: '#order-ord1' });
    expect(c.actions).toEqual([]);
    expect(c.need).toBeNull();
    expect(c.invoice).toBeNull();
    const r = paymentView('order_refunded', order(['M'], 69000), DS);
    expect([r.title, r.text]).toEqual(['This order was refunded', '']);
    expect(r.link).toEqual({ label: 'See the order', href: '#order-ord1' });
    expect(r.actions).toEqual([]);
    for (const v of [c, r]) expect(JSON.stringify(v)).not.toContain('Try again');
  });

  test('no bracket placeholders, even without the order', () => {
    for (const s of ['paid', 'pending', 'not_paid', 'cancelled', 'error', 'order_cancelled', 'order_refunded'] as const) {
      for (const o of [null, order(['M'], 69000)]) {
        const v = paymentView(s, o, DS);
        const words = [v.title, v.text, v.need?.title, v.need?.text, v.need?.action.label, v.foot, v.link?.label, ...v.actions.map((a) => a.label)].join(' ');
        expect(words).not.toMatch(/\[[^\]]*\]/);
      }
    }
  });

  test('paymentStateFor: paid for paid and every later active status; never for cancelled or refunded', () => {
    for (const st of ['paid', 'data_requested', 'in_progress', 'delivered', 'measuring', 'done'] as const) expect(paymentStateFor(st)).toBe('paid');
    // Task 11 carry-over: a paid order that was then cancelled or refunded has its own plain state, never the declined one.
    expect(paymentStateFor('cancelled')).toBe('order_cancelled');
    expect(paymentStateFor('refunded')).toBe('order_refunded');
    expect(paymentStateFor('pending_payment')).toBeNull();
    expect(PAYMENT_COPY.alreadyPaid).toBe('This order is already paid.');
    expect(orderHref('ord1')).toBe('/account/orders#order-ord1');
  });

  test('readPaymentReturn reads ?paid=&session_id= or ?cancelled=, and nothing else', () => {
    expect(readPaymentReturn('?paid=ord1&session_id=cs_test_a1')).toEqual({ kind: 'paid', orderId: 'ord1', sessionId: 'cs_test_a1' });
    expect(readPaymentReturn('?cancelled=ord1')).toEqual({ kind: 'cancelled', orderId: 'ord1' });
    expect(readPaymentReturn('?paid=ord1&session_id={CHECKOUT_SESSION_ID}')).toBeNull();
    expect(readPaymentReturn('?paid=ord1')).toBeNull();
    expect(readPaymentReturn('?paid=<x>&session_id=cs_1')).toBeNull();
    expect(readPaymentReturn('')).toBeNull();
  });
});

describe('savingView (terms §9: (cost per run before − cost per run in the week) × runs in the week, summed)', () => {
  // The Emails board's example: $84.10 the week before, $31.60 the week after, $52.50 saved a week, a $199 fix pays back in about 4 weeks.
  const board = { weekBeforeMinor: 8410, runsBefore: 100, weeks: [{ costMinor: 3160, runs: 100 }] };

  test('one week: saved per week, the total and the payback in weeks', () => {
    expect(savingView(board, 19900)).toEqual({ savedMinor: 5250, savedPerWeekMinor: 5250, paybackWeeks: 4, weeksMeasured: 1 });
  });

  test('doubling the runs at the same cost per run gives the same saving per run', () => {
    const doubled = savingView({ weekBeforeMinor: 16820, runsBefore: 200, weeks: [{ costMinor: 6320, runs: 200 }] }, 19900);
    const single = savingView(board, 19900);
    expect(doubled.savedMinor / 200).toBeCloseTo(single.savedMinor / 100, 10);
    expect(doubled.savedMinor).toBe(single.savedMinor * 2);
  });

  test('the cost per run is used, so a week with more runs saves more in total', () => {
    // 100 runs before at 84.1 each; the week has 300 runs at 31.6 each: (84.1 − 31.6) × 300 = 15,750.
    expect(savingView({ ...board, weeks: [{ costMinor: 9480, runs: 300 }] }, 19900).savedMinor).toBe(15750);
  });

  test('a week with runs = 0 contributes 0 and still counts as a week', () => {
    const r = savingView({ ...board, weeks: [{ costMinor: 3160, runs: 100 }, { costMinor: 0, runs: 0 }] }, 19900);
    expect(r).toMatchObject({ savedMinor: 5250, savedPerWeekMinor: 2625, weeksMeasured: 2 });
  });

  test('the sum is rounded once, not per week', () => {
    // 1/3 saved in each of two weeks: 2/3 rounds to 1 once; rounded per week it would be 0 + 0.
    const thirds = { weekBeforeMinor: 1, runsBefore: 3, weeks: [{ costMinor: 0, runs: 1 }, { costMinor: 0, runs: 1 }] };
    expect(savingView(thirds, 100).savedMinor).toBe(1);
  });

  test('no saving or a loss: no payback weeks; no weeks measured yet: nothing saved', () => {
    expect(savingView({ ...board, weeks: [{ costMinor: 8410, runs: 100 }] }, 19900)).toMatchObject({ savedMinor: 0, paybackWeeks: null });
    expect(savingView({ ...board, weeks: [{ costMinor: 9410, runs: 100 }] }, 19900)).toMatchObject({ savedMinor: -1000, paybackWeeks: null });
    expect(savingView({ ...board, weeks: [] }, 19900)).toEqual({ savedMinor: 0, savedPerWeekMinor: 0, paybackWeeks: null, weeksMeasured: 0 });
  });

  test('runsBefore = 0 has no cost per run: nothing saved', () => {
    expect(savingView({ weekBeforeMinor: 500, runsBefore: 0, weeks: [{ costMinor: 100, runs: 10 }] }, 19900).savedMinor).toBe(0);
  });

  test('fix codes are the catalogue list', () => {
    expect(FIX_CODES).toEqual(['memory-window', 'tool-description-trim', 'model-downgrade', 'prompt-caching', 'batching', 'trigger-debounce', 'dedupe', 'output-cap', 'routing', 'other']);
  });
});

/* ---------- Task 10: delivery, "It's live" and the result (boards Portal-Delivery #1 and #2) ---------- */

describe('dayText (the date as the boards show it)', () => {
  test('"2026-12-19" is "19 Dec"; with the year when asked', () => {
    expect(dayText('2026-12-19')).toBe('19 Dec');
    expect(dayText('2026-01-05', true)).toBe('5 Jan 2026');
  });
});

describe('resultFigures: the three figures of email 7 and of the Done panel, one helper', () => {
  const board = { weekBeforeMinor: 8410, runsBefore: 100, weeks: [{ costMinor: 3160, runs: 100 }] };

  test("the board's example, through formatMinor", () => {
    expect(resultFigures(board, 19900, 'USD')).toEqual({
      weeks: 1, weekBefore: '$84.10', weekAfterLabel: 'Week after', weekAfter: '$31.60', savedPerWeek: '$52.50', price: '$199', paybackWeeks: 4, saving: true,
    });
  });

  test('several weeks: "Average week after" is the average weekly cost; saved per week is the average saving', () => {
    const f = resultFigures({ weekBeforeMinor: 8000, runsBefore: 100, weeks: [{ costMinor: 3000, runs: 100 }, { costMinor: 5000, runs: 100 }] }, 19900, 'USD');
    expect(f).toMatchObject({ weeks: 2, weekAfterLabel: 'Average week after', weekAfter: '$40', savedPerWeek: '$40', paybackWeeks: 5, saving: true });
  });

  test('no saving or a loss: no saved-per-week figure and no payback', () => {
    expect(resultFigures({ ...board, weeks: [{ costMinor: 8410, runs: 100 }] }, 19900, 'USD')).toMatchObject({ savedPerWeek: null, paybackWeeks: null, saving: false });
    expect(resultFigures({ ...board, weeks: [{ costMinor: 9410, runs: 100 }] }, 19900, 'EUR')).toMatchObject({ weekAfter: '€94.10', savedPerWeek: null, saving: false });
  });
});

describe('writeToUsHref', () => {
  test('mailto:hello@datonum.com with the order number in the URL-encoded subject', () => {
    const href = writeToUsHref(1042);
    expect(href.startsWith('mailto:hello@datonum.com?subject=')).toBe(true);
    expect(href).not.toContain(' ');
    expect(decodeURIComponent(href.split('subject=')[1]!)).toContain('Order #1042');
  });
});

describe('orderCardView, delivered, measuring and done', () => {
  const D2 = (iso: string) => Date.parse(`${iso}T10:00:00Z`);
  const wf = (name: string, guaranteed = false): OrderDetail['lines'][number] => ({
    id: 1, workflowId: 'w', kind: 'fix', name, size: 'S', unitMinor: 19900, amountMinor: 19900, taxMinor: 0,
    guarantee: { offered: guaranteed, minMinor: 30000, basis: guaranteed ? 'stated' : null, monthlyMinor: guaranteed ? 40000 : null }, delivery: { min: 5, max: 5 },
  });
  const file = (id: string, kind: OrderDetail['files'][number]['kind'], name: string): OrderDetail['files'][number] => ({ id, kind, name, size: 10, items: null, createdAt: 1 });
  const base = (o: Partial<OrderDetail> = {}): OrderDetail => ({
    id: 'o1', number: 1042, status: 'delivered', currency: 'USD', invoiceIssued: true, subtotalMinor: 19900, netMinor: 19900, taxKind: 'not-subject',
    taxRatePct: 0, taxMinor: 0, totalMinor: 19900, buyerKind: 'business', buyerName: 'Acme', withdrawnAt: null, billingEmail: 'ap@acme.io', createdAt: D2('2026-12-01'), paidAt: D2('2026-12-02'),
    inputsRequestedAt: D2('2026-12-02'), inputsReceivedAt: D2('2026-12-03'), dueDate: '2026-12-10', deliveredAt: D2('2026-12-08'), liveAt: null, measureUntil: null,
    doneAt: null, refundedAt: null, cancelledAt: null, lines: [wf('support-inbox.json')], events: [], testedOn: 16,
    files: [file('f1', 'input', 'in.json'), file('f2', 'fixed', 'support-inbox.fixed.json'), file('f3', 'report', 'report.pdf')], result: null,
    guaranteeDays: 90, termsVersion: 0, inputs: { min: 10, max: 20 }, ...o,
  });
  const card = (o: Partial<OrderDetail> = {}) => orderCardView(base(o), { n8n: true });

  test('delivered (board #1): the files, the testing line, "Put it live" with its four steps verbatim, "It’s live" and "Write to us"', () => {
    const c = card();
    expect(c.delivered).toMatchObject({ title: 'support-inbox · your fixed copy is ready', tested: 'Tested on 16 of your past inputs: same results on all 16.' });
    expect(c.delivered!.files.map((f) => f.name)).toEqual(['support-inbox.fixed.json', 'report.pdf']);
    expect(c.live).toEqual({
      title: 'Put it live',
      steps: [
        { text: 'In n8n, open Workflows › ⋯ › Import from file, and choose the .json.', sub: null },
        { text: 'Pick your credentials on the nodes marked in the report.', sub: 'Credentials are never inside the file, so n8n asks for them once.' },
        { text: 'Deactivate the old workflow, then activate the new one.', sub: 'Keep the old one for a week in case you want to switch back.' },
        { text: 'Tell us it’s live. The measurement week starts then.', sub: null },
      ],
      action: 'It’s live',
      deadline: 'Click “It’s live” by 22 Dec. If you don’t, we’ll close the order.',
      help: { label: 'Something doesn’t work? Write to us', href: writeToUsHref(1042) },
    });
    expect(c.result).toBeNull();
  });

  test('several workflows say "copies"; no testing entered shows no testing line', () => {
    const c = card({ lines: [wf('a.json'), wf('b.json')], testedOn: null });
    expect(c.delivered).toMatchObject({ title: 'a and b · your fixed copies are ready', tested: null });
  });

  test('the "It’s live" panel is only for a delivered order', () => {
    for (const status of ['measuring', 'done', 'in_progress'] as const) expect(card({ status }).live).toBeNull();
  });

  test('pageActions: one primary; inputs first, then "It’s live", then payment', () => {
    const live = card();
    const pay = orderCardView(base({ id: 'p', status: 'pending_payment', deliveredAt: null, files: [] }), { n8n: true });
    const need = orderCardView(base({ id: 'n', status: 'data_requested', deliveredAt: null, files: [] }), { n8n: true });
    expect(pageActions([pay, live]).primary).toBe('o1');
    expect(pageActions([pay, live, need]).primary).toBe('n');
    expect(pageActions([pay]).primary).toBe('p');
  });

  test('measuring: the status says until when; no "It’s live" any more', () => {
    const c = card({ status: 'measuring', liveAt: D2('2026-12-12'), measureUntil: D2('2026-12-19') });
    expect(c.status.label).toBe('Measuring until 19 Dec');
    expect(c.live).toBeNull();
  });

  const measured = { weekBeforeMinor: 8410, runsBefore: 9410, weeks: [{ costMinor: 3160, runs: 9622 }] };
  const done = (o: Partial<OrderDetail> = {}) => card({ status: 'done', doneAt: D2('2026-12-12'), liveAt: D2('2026-12-05'), result: measured, ...o });

  test('done (board #2): the three figures, the payback sentence, the footnote and the two actions', () => {
    const c = done({ lines: [wf('content-digest.json', true)] });
    expect(c.result).toEqual({
      title: 'content-digest · the saving, from your invoice',
      tiles: [
        { label: 'Week before', value: '$84.10', accent: false },
        { label: 'Week after', value: '$31.60', accent: false },
        { label: 'Saved per week', value: '$54.39', accent: true },
      ],
      payback: 'At this rate the fix pays back its $199 in about 4 weeks, well inside the 90 days.',
      note: 'Both weeks come from your provider’s invoice for the same model and API key. Run counts were similar in both weeks: 9,410 and 9,622.',
      pdf: { id: 'f3', name: 'report.pdf', href: '/api/orders/o1/files/f3' },
      scan: { label: 'Scan another workflow', href: '/account' },
    });
    expect(c.result!.tiles.map((t) => t.value)).toEqual(['$84.10', '$31.60', '$54.39']);
  });

  test('plan 4: "well inside the N days" is the order’s own guarantee period', () => {
    expect(done({ lines: [wf('content-digest.json', true)], guaranteeDays: 120 }).result!.payback)
      .toBe('At this rate the fix pays back its $199 in about 4 weeks, well inside the 120 days.');
    // 4 weeks × 7 × 2 = 56 days: more than half of a 50-day period, so not "well inside".
    expect(done({ lines: [wf('content-digest.json', true)], guaranteeDays: 50 }).result!.payback).toBe('At this rate the fix pays back its $199 in about 4 weeks.');
  });

  test('done without the guarantee: no "well inside the 90 days"; a slow payback never claims it', () => {
    expect(done().result!.payback).toBe('At this rate the fix pays back its $199 in about 4 weeks.');
    const slow = done({ lines: [wf('x.json', true)], result: { ...measured, weeks: [{ costMinor: 8000, runs: 9410 }] } });
    expect(slow.result!.payback).toMatch(/^At this rate the fix pays back its \$199 in about \d+ weeks\.$/);
  });

  test('done, several weeks: the label says "Average week after", the footnote leaves out the run counts', () => {
    const c = done({ result: { weekBeforeMinor: 8000, runsBefore: 100, weeks: [{ costMinor: 3000, runs: 100 }, { costMinor: 5000, runs: 100 }] } });
    expect(c.result!.tiles.map((t) => [t.label, t.value])).toEqual([['Week before', '$80'], ['Average week after', '$40'], ['Saved per week', '$40']]);
    expect(c.result!.note).toBe('The weeks come from your provider’s invoice for the same model and API key.');
  });

  test('done, run counts far apart: the footnote does not call them similar', () => {
    const c = done({ result: { weekBeforeMinor: 8410, runsBefore: 9410, weeks: [{ costMinor: 800, runs: 2000 }] } });
    expect(c.result!.note).toBe('Both weeks come from your provider’s invoice for the same model and API key. Run counts were 9,410 and 2,000.');
  });

  test('done with no saving or a loss: two figures, no payback sentence, the plain notice', () => {
    const c = done({ result: { ...measured, weeks: [{ costMinor: 9410, runs: 9410 }] } });
    expect(c.result!.tiles.map((t) => t.label)).toEqual(['Week before', 'Week after']);
    expect(c.result!.payback).toBeNull();
    expect(c.result!.note).toContain('We didn’t measure a saving in the week after the change.');
  });

  test('done with no measurement (closed as never live): no result panel; a removed report leaves no PDF link', () => {
    expect(done({ result: null }).result).toBeNull();
    expect(done({ files: [] }).result!.pdf).toBeNull();
  });

  test('copy constants', () => {
    expect(ORDERS_COPY.live).toBe('It’s live');
  });
});

/* ---------- Task 11: the guarantee claim (terms §9, board Portal-Delivery #3) and cancelling before inputs ---------- */

describe('claimEligibility (terms §9, word for word)', () => {
  const DAY = 86_400_000;
  const LIVE = Date.parse('2026-09-09T10:00:00Z');
  type L = Parameters<typeof claimEligibility>[1][number];
  const S = (o: Partial<L> = {}): L => ({ size: 'S', amountMinor: 19900, taxMinor: 0, guaranteeOffered: true, guaranteeMinMinor: 30000, ...o });
  const M = (o: Partial<L> = {}): L => ({ size: 'M', amountMinor: 69000, taxMinor: 0, guaranteeOffered: true, guaranteeMinMinor: 100000, ...o });
  const L_ = (o: Partial<L> = {}): L => ({ size: 'L', amountMinor: 169000, taxMinor: 0, guaranteeOffered: false, guaranteeMinMinor: null, ...o });
  type O = Parameters<typeof claimEligibility>[0];
  const ord = (o: Partial<O> = {}): O => ({
    status: 'done', liveAt: LIVE, guaranteeVoid: null, spendProofChecked: true, spendProofMonthlyMinor: 30000, savedMinor: 14280, measuredWeeks: 13,
    guaranteeRefunded: false, guaranteeDays: 90, ...o,
  });
  const at = (days: number) => LIVE + days * DAY;
  const check = (o: Partial<O> = {}, lines: L[] = [S()], now = at(91)) => claimEligibility(ord(o), lines, now);

  test('eligible: an S fix with the guarantee, spend checked at the threshold, live on time, day 91, saved less than its price', () => {
    expect(check()).toMatchObject({ eligible: true, reasons: [] });
    expect(check({ status: 'measuring' })).toMatchObject({ eligible: true, reasons: [] });
  });

  test('the window: from day 90 to day 120 after going live (asked within 30 days after day 90)', () => {
    expect(check({}, [S()], at(90) - 1).reasons).toEqual(['too-early']);
    expect(check({}, [S()], at(90)).eligible).toBe(true);
    expect(check({}, [S()], at(120)).eligible).toBe(true);
    expect(check({}, [S()], at(120) + 1).reasons).toEqual(['window-closed']);
  });

  test('L fixes have no payback guarantee: an L-only order is not-s-or-m', () => {
    expect(check({}, [L_()]).reasons).toContain('not-s-or-m');
    expect(check({}, [L_({ guaranteeOffered: true })]).reasons).toContain('not-s-or-m');
  });

  test('a line not offered at order time: not-offered (the spend shown later does not add it)', () => {
    expect(check({}, [S({ guaranteeOffered: false })]).reasons).toEqual(['not-offered']);
    expect(check({}, [S({ guaranteeOffered: false }), L_()]).reasons).toEqual(['not-offered']);
  });

  test('the spend proof: unchecked (or not confirmed) → spend-unchecked; checked below the size threshold → spend-below', () => {
    expect(check({ spendProofChecked: null }).reasons).toEqual(['spend-unchecked']);
    expect(check({ spendProofChecked: false }).reasons).toEqual(['spend-unchecked']);
    expect(check({ spendProofMonthlyMinor: null }).reasons).toEqual(['spend-unchecked']);
    expect(check({ spendProofMonthlyMinor: 29_900 }).reasons).toEqual(['spend-below']);
    // M needs $1,000+ a month (guaranteeCovered compares whole units, as the UI did): $999 checked is below; S at $300 is enough on its own line.
    expect(check({ spendProofMonthlyMinor: 99_900, savedMinor: 0 }, [M()]).reasons).toEqual(['spend-below']);
    expect(check({ spendProofMonthlyMinor: 100_000, savedMinor: 0 }, [M()]).eligible).toBe(true);
    expect(check({ spendProofMonthlyMinor: 50_000, savedMinor: 0 }, [S(), M()]).eligible).toBe(true);
  });

  test('go-live within 14 days: late-go-live; never put live: never-live', () => {
    expect(check({ guaranteeVoid: 'late_go_live' }).reasons).toEqual(['late-go-live']);
    expect(check({ guaranteeVoid: 'never_live' }).reasons).toContain('never-live');
    expect(check({ liveAt: null, status: 'delivered' }).reasons).toEqual(['never-live']);
  });

  test('saved its price within 90 days: saved-enough (the §9 sum against the price of the fix, ex. VAT)', () => {
    expect(check({ savedMinor: 19899 }).eligible).toBe(true);
    expect(check({ savedMinor: 19900 }).reasons).toEqual(['saved-enough']);
    expect(check({ savedMinor: null }).eligible).toBe(true);
    // VAT is not part of the price the fix has to save.
    expect(check({ savedMinor: 19900 }, [S({ taxMinor: 4179 })]).reasons).toEqual(['saved-enough']);
    // QA34: the measurement is per order, §9 per fix. An order of several lines is never refused on the saving, even when the
    // order saved more than the covered fixes cost: the admin checks the saving per fix.
    expect(check({ spendProofMonthlyMinor: 50_000, savedMinor: 20_000 }, [S(), M()])).toMatchObject({ eligible: true, reasons: [] });
    expect(check({ spendProofMonthlyMinor: 100_000, savedMinor: 1_000_000 }, [M(), M()])).toMatchObject({ eligible: true, reasons: [] });
    expect(check({ spendProofMonthlyMinor: 100_000, savedMinor: 1_000_000 }, [M(), L_()])).toMatchObject({ eligible: true, reasons: [] });
  });

  test('QA36: the saving is judged only once the weeks entered cover the 90 days (13 weeks); fewer leaves it to the admin', () => {
    expect(check({ savedMinor: 50_000, measuredWeeks: 13 })).toEqual({ eligible: false, reasons: ['saved-enough'], savingChecked: true });
    expect(check({ savedMinor: 50_000, measuredWeeks: 12 })).toEqual({ eligible: true, reasons: [], savingChecked: false });
    expect(check({ savedMinor: 50_000, measuredWeeks: 1 })).toEqual({ eligible: true, reasons: [], savingChecked: false });
    expect(check({ savedMinor: null, measuredWeeks: 0 })).toMatchObject({ eligible: true, savingChecked: false });
    // An order of several lines is never judged on it, however many weeks.
    expect(check({ spendProofMonthlyMinor: 100_000, savedMinor: 1_000_000, measuredWeeks: 13 }, [M(), L_()])).toMatchObject({ eligible: true, savingChecked: false });
  });

  test('QA36: one guarantee refund per order: already-refunded', () => {
    expect(check({ guaranteeRefunded: true }).reasons).toEqual(['already-refunded']);
    expect(check({ guaranteeRefunded: true, status: 'done' }, [S(), L_()]).eligible).toBe(false);
  });

  test('every reason that applies is listed; a refunded or cancelled order is never eligible', () => {
    expect(check({ spendProofChecked: null, guaranteeVoid: 'late_go_live', savedMinor: 50_000 }, [S()], at(130)).reasons)
      .toEqual(['spend-unchecked', 'late-go-live', 'window-closed', 'saved-enough']);
    expect(check({ status: 'refunded' }).eligible).toBe(false);
    expect(check({ status: 'cancelled' }).eligible).toBe(false);
  });
});

describe('the claim panel (board Portal-Delivery #3) and cancelling before inputs', () => {
  const DAY = 86_400_000;
  const LIVE = Date.parse('2026-09-09T10:00:00Z');
  const line = (o: Partial<OrderDetail['lines'][number]> = {}): OrderDetail['lines'][number] => ({
    id: 1, workflowId: 'w', kind: 'fix', name: 'lead-router.json', size: 'S', unitMinor: 19900, amountMinor: 19900, taxMinor: 0,
    guarantee: { offered: true, minMinor: 30000, basis: 'stated', monthlyMinor: 30000 }, delivery: { min: 5, max: 5 }, ...o,
  });
  const order = (o: Partial<OrderDetail> = {}): OrderDetail => ({
    id: 'o9', number: 1031, status: 'done', currency: 'USD', invoiceIssued: true, subtotalMinor: 19900, netMinor: 19900, taxKind: 'not-subject',
    taxRatePct: 0, taxMinor: 0, totalMinor: 19900, buyerKind: 'business', buyerName: 'Acme', withdrawnAt: null, billingEmail: 'ap@acme.io', createdAt: Date.parse('2026-09-01T10:00:00Z'),
    paidAt: Date.parse('2026-09-02T10:00:00Z'), inputsRequestedAt: null, inputsReceivedAt: Date.parse('2026-09-03T10:00:00Z'), dueDate: null,
    deliveredAt: Date.parse('2026-09-08T10:00:00Z'), liveAt: LIVE, measureUntil: LIVE + 7 * DAY, doneAt: LIVE + 8 * DAY, refundedAt: null, cancelledAt: null,
    lines: [line()], events: [], files: [], testedOn: 16, result: null,
    guaranteeVoid: null, spendProofChecked: true, spendProofMonthlyMinor: 30000, savedMinor: 14280, measuredWeeks: 13, guaranteeRefunded: false,
    refundedMinor: 0, claim: null, guaranteeDays: 90, termsVersion: 0, inputs: { min: 10, max: 20 }, ...o,
  });
  const at = (days: number) => LIVE + days * DAY;

  test('eligible on day 91: the board panel with the four figures, "within 5 working days" from REFUND_DAYS', () => {
    const v = claimView(order(), at(91))!;
    expect(v).toEqual({
      title: 'Ask for your money back',
      sub: 'Order #1031 · lead-router · Size S · $199. Paid 2 Sep, live 9 Sep.',
      rows: [
        { label: 'Days since it went live', value: '91 of 90' },
        { label: 'Saved so far, from your invoices', value: '$142.80' },
        { label: 'Price of the fix', value: '$199' },
        { label: 'Your monthly model spend', value: '$300+ · checked' },
      ],
      note: 'The fix saved less than its price in 90 days, so the guarantee applies. We refund $199 to the card you paid with, within 5 working days.',
      refund: '$199',
      message: 'Anything you want to tell us?',
      optional: 'Optional',
      cancel: 'Cancel',
      submit: 'Request refund',
      keep: 'You keep the fixed workflow.',
    });
    expect(CLAIM_COPY.open).toBe('Ask for your money back');
  });

  test('the refund is what was paid for the covered fix, VAT included, never more than is left to refund', () => {
    const vat = order({ taxKind: 'spanish-vat', taxRatePct: 21, taxMinor: 4179, totalMinor: 24079, lines: [line({ taxMinor: 4179 })] });
    expect(claimView(vat, at(95))!.note).toContain('We refund $240.79 to the card');
    expect(claimView(vat, at(95))!.rows[2]).toEqual({ label: 'Price of the fix', value: '$199' });
    expect(claimView({ ...vat, refundedMinor: 10000 }, at(95))!.note).toContain('We refund $140.79 to the card');
  });

  test('QA36: fewer weeks than the 90 days: the panel promises to check the invoices instead of the board\'s saving sentence', () => {
    const v = claimView(order({ measuredWeeks: 1 }), at(91))!;
    expect(v.note).toBe('Ask for your money back and we’ll check your provider invoices for the 90 days.');
    expect(v.rows[1]).toEqual({ label: 'Saved so far, from your invoices', value: '$142.80' });
    expect(claimView(order({ measuredWeeks: 13 }), at(91))!.note).toMatch(/^The fix saved less than its price in 90 days, so the guarantee applies\./);
  });

  test('QA36: after a guarantee refund (partial, the order still done) the panel never comes back', () => {
    expect(claimView(order({ guaranteeRefunded: true, claim: { status: 'refunded', at: at(92) } }), at(95))).toBeNull();
    expect(orderCardView(order({ guaranteeRefunded: true }), { n8n: true }, at(95)).claim).toBeNull();
  });

  test('not shown before day 90, after day 120, when not eligible, or while a claim is open', () => {
    expect(claimView(order(), at(89))).toBeNull();
    expect(claimView(order(), at(121))).toBeNull();
    expect(claimView(order({ savedMinor: 19900 }), at(95))).toBeNull();
    expect(claimView(order({ spendProofChecked: null }), at(95))).toBeNull();
    expect(claimView(order({ claim: { status: 'open', at: at(92) } }), at(95))).toBeNull();
  });

  test('plan 4: the panel prints the order’s own period and the line’s frozen minimum spend', () => {
    const long = order({ guaranteeDays: 120, lines: [line({ guarantee: { offered: true, minMinor: 25000, basis: 'stated', monthlyMinor: 30000 } })], measuredWeeks: 18 });
    expect(claimView(long, at(119))).toBeNull();
    const v = claimView(long, at(121))!;
    expect(v.rows[0]).toEqual({ label: 'Days since it went live', value: '121 of 120' });
    expect(v.rows[3]).toEqual({ label: 'Your monthly model spend', value: '$250+ · checked' });
    expect(v.note).toBe('The fix saved less than its price in 120 days, so the guarantee applies. We refund $199 to the card you paid with, within 5 working days.');
    expect(claimView({ ...long, measuredWeeks: 17 }, at(121))!.note).toBe('Ask for your money back and we’ll check your provider invoices for the 120 days.');
    expect(claimView(long, at(150))).not.toBeNull();
    expect(claimView(long, at(151))).toBeNull();
  });

  test('the card: the claim button when eligible, "request sent" while a claim is open', () => {
    const now = at(95);
    expect(orderCardView(order(), { n8n: true }, now).claim).toEqual({ label: 'Ask for your money back' });
    expect(orderCardView(order(), { n8n: true }, at(80)).claim).toBeNull();
    const open = orderCardView(order({ claim: { status: 'open', at: at(92) } }), { n8n: true }, now);
    expect(open.claim).toBeNull();
    expect(open.claimSent).toBe('We got your refund request on 10 Dec. We’ll email you when the refund is on its way.');
  });

  test('cancel before inputs: offered while paid or data requested with no inputs, with the amount and REFUND_DAYS', () => {
    const req = order({ status: 'data_requested', deliveredAt: null, liveAt: null, measureUntil: null, doneAt: null, inputsReceivedAt: null, files: [] });
    const c = orderCardView(req, { n8n: true });
    expect(c.cancel).toEqual({
      label: 'Cancel order',
      confirm: 'Cancel order #1031? We refund $199 to the card you paid with, within 5 working days.',
      yes: 'Cancel and refund',
      no: 'Keep the order',
    });
    expect(orderCardView({ ...req, status: 'paid' }, { n8n: true }).cancel).not.toBeNull();
    const withInput = { ...req, files: [{ id: 'f', kind: 'input' as const, name: 'in.json', size: 1, items: 3, createdAt: 1 }] };
    expect(orderCardView(withInput, { n8n: true }).cancel).toBeNull();
    expect(orderCardView({ ...req, inputsReceivedAt: 1 }, { n8n: true }).cancel).toBeNull();
    for (const status of ['pending_payment', 'in_progress', 'cancelled', 'refunded'] as const) expect(orderCardView({ ...req, status }, { n8n: true }).cancel).toBeNull();
  });
});

describe('plan 4, Task 3: the guarantee period frozen on each order', () => {
  const DAY = 86_400_000;
  const LIVE = Date.parse('2026-09-09T10:00:00Z');
  const at = (days: number) => LIVE + days * DAY;
  type L = Parameters<typeof claimEligibility>[1][number];
  type O = Parameters<typeof claimEligibility>[0];
  const S = (o: Partial<L> = {}): L => ({ size: 'S', amountMinor: 19900, taxMinor: 0, guaranteeOffered: true, guaranteeMinMinor: 30000, ...o });
  // An order paid at 90 days; the settings were then saved with 60 days (or 120 for the other order). claimEligibility reads
  // only the order's own period, so the Save cannot move the window of an order already sold.
  const ord = (o: Partial<O> = {}): O => ({
    status: 'done', liveAt: LIVE, guaranteeVoid: null, spendProofChecked: true, spendProofMonthlyMinor: 30000, savedMinor: 14280, measuredWeeks: 20,
    guaranteeRefunded: false, guaranteeDays: 90, ...o,
  });
  const check = (o: Partial<O>, now: number) => claimEligibility(ord(o), [S()], now);

  test('claimOpensDays is the period, claimClosesDays 30 days after it, claimFullWeeks ceil(days / 7)', () => {
    expect([90, 120, 60, 365].map((d) => [claimOpensDays({ guaranteeDays: d }), claimClosesDays({ guaranteeDays: d }), claimFullWeeks({ guaranteeDays: d })]))
      .toEqual([[90, 120, 13], [120, 150, 18], [60, 90, 9], [365, 395, 53]]);
  });

  test('a 90-day order after a Save to 60: too early on day 60 and day 89, eligible on day 90, closed after day 120', () => {
    expect(check({}, at(60)).reasons).toEqual(['too-early']);
    expect(check({}, at(90) - 1).reasons).toEqual(['too-early']);
    expect(check({}, at(90)).eligible).toBe(true);
    expect(check({}, at(120)).eligible).toBe(true);
    expect(check({}, at(120) + 1).reasons).toEqual(['window-closed']);
  });

  test('a 120-day order: too early on day 119, eligible from day 120 to day 150, closed after day 150', () => {
    expect(check({ guaranteeDays: 120 }, at(120) - 1).reasons).toEqual(['too-early']);
    expect(check({ guaranteeDays: 120 }, at(120)).eligible).toBe(true);
    expect(check({ guaranteeDays: 120 }, at(150)).eligible).toBe(true);
    expect(check({ guaranteeDays: 120 }, at(150) + 1).reasons).toEqual(['window-closed']);
  });

  test('the saving is judged once the weeks cover the period: 13 weeks for 90 days, 18 for 120', () => {
    expect(check({ measuredWeeks: 12 }, at(91)).savingChecked).toBe(false);
    expect(check({ measuredWeeks: 13 }, at(91)).savingChecked).toBe(true);
    expect(check({ guaranteeDays: 120, measuredWeeks: 17 }, at(121)).savingChecked).toBe(false);
    expect(check({ guaranteeDays: 120, measuredWeeks: 18 }, at(121)).savingChecked).toBe(true);
  });

  test('coveredLines reads each line’s frozen minimum (W3): $300 frozen stays covered at $300 after a Save raising S to $500', () => {
    const proof = { spendProofChecked: true, spendProofMonthlyMinor: 30000 };
    expect(coveredLines(proof, [S()])).toHaveLength(1);
    // A line sold at a $500 minimum is not covered by $300, whatever the settings say now.
    expect(coveredLines(proof, [S({ guaranteeMinMinor: 50000 })])).toHaveLength(0);
    // A line with no minimum (its size had no guarantee) is never covered.
    expect(coveredLines(proof, [S({ guaranteeMinMinor: null })])).toHaveLength(0);
    expect(coveredLines({ spendProofChecked: true, spendProofMonthlyMinor: 29_900 }, [S()])).toHaveLength(0);
  });
});

describe('buyerName (plan 3b)', () => {
  test('a business is named by its company, a private person by full name; no kind means a business', () => {
    expect(buyerName({ kind: 'business', companyName: 'Acme Ltd', fullName: null })).toBe('Acme Ltd');
    expect(buyerName({ kind: 'private', companyName: null, fullName: 'Ana López' })).toBe('Ana López');
    expect(buyerName({ companyName: 'Acme Ltd', fullName: null })).toBe('Acme Ltd');
  });
});

describe('the consent to start at once (plan 3b, Task 4)', () => {
  test('consent text is pinned to its version: changing the wording needs a new version', () => {
    expect(WITHDRAWAL_CONSENT).toEqual({
      version: '2026-12-13',
      text: 'Please start the work now. I understand I lose my right to withdraw once you deliver the fixed workflow. If I withdraw before then, I pay for the work done up to that point.',
    });
    expect(WITHDRAWAL_DAYS).toBe(14);
  });

  test('the withdrawal period ends 14 Madrid calendar days after payment, across a DST change and near midnight', () => {
    expect(withdrawalEndDate(Date.parse('2026-12-14T09:00:00Z'))).toBe('2026-12-28');
    // 23:30 in Madrid on 20 Mar (CET); clocks go forward on 29 Mar: still 3 Apr, never 4 Apr.
    expect(withdrawalEndDate(Date.parse('2027-03-20T22:30:00Z'))).toBe('2027-04-03');
    // 00:30 in Madrid on 21 Mar is already the 21st there.
    expect(withdrawalEndDate(Date.parse('2027-03-20T23:30:00Z'))).toBe('2027-04-04');
  });

  test('tooManyText says how long to wait (plan 3b, C8)', () => {
    expect(tooManyText(30)).toBe('Too many tries. Try again in a minute.');
    expect(tooManyText(90)).toBe('Too many tries. Try again in a minute.');
    expect(tooManyText(91)).toBe('Too many tries. Try again in 2 minutes.');
    expect(tooManyText(3000)).toBe('Too many tries. Try again in 50 minutes.');
    expect(tooManyText()).toBe('Too many tries. Try again within the hour.');
    expect(quoteErrorText('too_many', 3000)).toBe('Too many tries. Try again in 50 minutes.');
    expect(quoteErrorText('too_many')).toBe('Too many tries. Try again within the hour.');
    expect(quoteErrorText('too_many', 3000)).not.toMatch(/a minute/);
  });
  test('the cancel notice says canceled (US)', () => {
    expect(CANCEL_COPY.tooLate).toBe('We’ve received your inputs, so you can’t cancel this order anymore.');
  });
  test('quoteErrorText says to check the box', () => {
    expect(quoteErrorText('withdrawal_consent_required')).toBe('Check the box that asks us to start now. We can’t take the order without it.');
  });
});

describe('the inputs range comes from the settings (plan 4, Task 2)', () => {
  const s = custom((x) => (x.inputs = { min: 5, max: 15, maxFileMb: 2 }));
  test('the order dialog and the paid banner ask for 5–15', () => {
    const v = orderDialogView(quote([line({ workflowId: 'a', size: 'M', unitMinor: 69000 })]), rows, GB, 'USD', s);
    expect(v.next.steps).toContain('We ask for 5–15 past inputs for each workflow.');
    expect(JSON.stringify(v)).not.toContain('10–20');
  });
});
