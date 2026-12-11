// The order dialog's view (board Portal-Dialogs #2), pure: amounts through formatMinor, "[n]" from DELIVERY_DAYS, the guarantee per line.
import { describe, expect, test } from 'vitest';
import { MAX_STATED_SPEND, ORDER_COPY, parseSpend, deliveryDaysText, orderDialogView, orderTitle, quoteErrorText, type ServerQuote } from '../../src/lib/orderView';

type Line = ServerQuote['lines'][number];
const line = (o: Partial<Line> & Pick<Line, 'workflowId' | 'size' | 'unitMinor'>): Line => ({
  name: o.workflowId, discountPct: 0, amountMinor: o.unitMinor, taxMinor: 0,
  guarantee: { minMinor: o.size === 'L' ? null : o.size === 'S' ? 30000 : 100000, offered: false, basis: null, monthlyMinor: null },
  ...o,
});
const NOT_SUBJECT_NOTE_TEXT = 'Operación no sujeta al IVA — Art. 69.Uno.1.° Ley 37/1992';
const NOT_SUBJECT = { kind: 'not-subject' as const, ratePct: 0 as const, note: NOT_SUBJECT_NOTE_TEXT };
const VAT = { kind: 'spanish-vat' as const, ratePct: 21 as const, note: null };
const quote = (lines: Line[], tax: ServerQuote['tax'] = NOT_SUBJECT, discountPct = 0): ServerQuote => {
  const subtotalMinor = lines.reduce((a, l) => a + l.unitMinor, 0);
  const netMinor = lines.reduce((a, l) => a + l.amountMinor, 0);
  const taxMinor = lines.reduce((a, l) => a + l.taxMinor, 0);
  return { lines, subtotalMinor, discountPct, netMinor, tax, taxMinor, totalMinor: netMinor + taxMinor };
};
const rows = [
  { id: 'a', name: 'lead-qualifier', nodes: 12, hotspots: 4 },
  { id: 'b', name: 'support-inbox', nodes: 6, hotspots: 1 },
  { id: 'c', name: 'big-one', nodes: 30, hotspots: 9 },
];
const GB = { companyName: 'Acme Automation Ltd', country: 'GB', vatId: null, viesValid: null };

describe('deliveryDaysText fills "[n]" from DELIVERY_DAYS', () => {
  test('one size', () => {
    expect(deliveryDaysText(['M'])).toBe('10');
    expect(deliveryDaysText(['S', 'S'])).toBe('5');
    expect(deliveryDaysText(['L'])).toBe('14–21');
  });
  test('mixed sizes give the range', () => {
    expect(deliveryDaysText(['S', 'M'])).toBe('5–10');
    expect(deliveryDaysText(['L', 'S'])).toBe('5–21');
    expect(deliveryDaysText(['M', 'L'])).toBe('10–21');
  });
});

describe('orderDialogView', () => {
  test('two M lines in USD: board copy, amounts through formatMinor, no discount yet', () => {
    const v = orderDialogView(quote([line({ workflowId: 'a', size: 'M', unitMinor: 69000 }), line({ workflowId: 'b', size: 'M', unitMinor: 69000 })]), rows, GB, 'USD');
    expect(v.title).toBe('Order 2 fixes');
    expect(v.sub).toBe('We fix a copy of each workflow, test it on your past inputs, and check the saving on your invoice.');
    expect(v.lines.map((l) => [l.name, l.size, l.meta, l.amount])).toEqual([
      ['lead-qualifier', 'M', '12 nodes · 4 cost hotspots', '$690'],
      ['support-inbox', 'M', '6 nodes · 1 cost hotspot', '$690'],
    ]);
    expect(v.discount).toEqual({ label: 'Volume discount starts at 3 workflows', value: '—' });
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
    const v = orderDialogView(quote([offered, unknown, big]), rows, GB, 'USD');
    expect(v.lines[0]!.guarantee).toEqual({ offered: true, text: '90-day payback guarantee' });
    expect(v.lines[1]!.guarantee).toEqual({ offered: false, text: '90-day payback guarantee if you spend $300+ a month on models' });
    expect(v.lines[2]!.guarantee).toBeNull();
    expect(v.refund).toBe('If the fix doesn’t save its price in 90 days, we refund it.');
    expect(v.spendField).toBe(true);
    expect(v.next.steps[2]).toBe('You get each fixed copy in 5–21 working days, then we measure the saving.');
  });

  test('no line offered: no refund sentence; only L lines: no spend field', () => {
    const v = orderDialogView(quote([line({ workflowId: 'b', size: 'M', unitMinor: 69000 })]), rows, GB, 'EUR');
    expect(v.refund).toBeNull();
    expect(v.spendField).toBe(true);
    expect(v.lines[0]!.guarantee!.text).toBe('90-day payback guarantee if you spend €1,000+ a month on models');
    const l = orderDialogView(quote([line({ workflowId: 'c', size: 'L', unitMinor: 169000 })]), rows, GB, 'USD');
    expect(l.spendField).toBe(false);
    expect(l.refund).toBeNull();
  });

  test('a discount shows the list price per line, the discount as the difference, and the net total', () => {
    const ls = (['a', 'b', 'c'] as const).map((id) => line({ workflowId: id, size: 'S', unitMinor: 19900, discountPct: 10, amountMinor: 17910 }));
    const v = orderDialogView(quote(ls, NOT_SUBJECT, 10), rows, GB, 'USD');
    expect(v.lines.map((l) => l.amount)).toEqual(['$199', '$199', '$199']);
    expect(v.discount).toEqual({ label: '10% volume discount applied', value: '−$59.70' });
    expect(v.total.value).toBe('$537.30');
  });

  test('spanish-vat: a "VAT 21%" row, the total includes it, no treatment note', () => {
    const ls = [line({ workflowId: 'a', size: 'M', unitMinor: 63900, taxMinor: 13419 })];
    const v = orderDialogView(quote(ls, VAT), rows, { companyName: 'Acme SL', country: 'ES', vatId: 'ESB12345678', viesValid: null }, 'EUR');
    expect(v.vat).toEqual({ label: 'VAT 21%', value: '€134.19' });
    expect(v.total).toEqual({ label: 'Total, one-time', sub: 'incl. VAT · EUR', value: '€773.19' });
    expect(v.taxNote).toBeNull();
  });

  test('spanish-vat for an EU number VIES could not check: says it is checked again on order', () => {
    const v = orderDialogView(quote([line({ workflowId: 'a', size: 'M', unitMinor: 63900, taxMinor: 13419 })], VAT), rows, { companyName: 'Acme GmbH', country: 'DE', vatId: 'DE123456789', viesValid: null }, 'EUR');
    expect(v.vat!.label).toBe('VAT 21%');
    expect(v.taxNote).toBe('We couldn’t check your VAT number just now, so 21% Spanish VAT applies. We’ll check it again when you order.');
  });

  test('reverse charge: no VAT row, the treatment note in small print', () => {
    const v = orderDialogView(quote([line({ workflowId: 'a', size: 'M', unitMinor: 63900 })], { kind: 'reverse-charge', ratePct: 0, note: 'Inversión del sujeto pasivo' }), rows, { companyName: 'Acme GmbH', country: 'DE', vatId: 'DE123456789', viesValid: true }, 'EUR');
    expect(v.vat).toBeNull();
    expect(v.taxNote).toBe('Inversión del sujeto pasivo');
    expect(v.total.sub).toBe('ex. VAT · EUR');
  });

  test('a row the opener does not know still renders its line, without the meta', () => {
    const v = orderDialogView(quote([line({ workflowId: 'zz', name: 'other.json', size: 'S', unitMinor: 19900 })]), rows, GB, 'USD');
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
    const all = JSON.stringify(ORDER_COPY) + orderDialogView(quote([line({ workflowId: 'a', size: 'M', unitMinor: 69000 })]), rows, GB, 'USD').next.steps.join(' ');
    expect(all).not.toMatch(/\[[^\]]*\]/);
  });
  test('error texts', () => {
    expect(quoteErrorText('billing_required')).toMatch(/billing details/);
    expect(quoteErrorText('not_found')).toBeTruthy();
    expect(quoteErrorText('not_orderable')).toBeTruthy();
    expect(quoteErrorText('server_error')).toBeTruthy();
    expect(quoteErrorText('not_orderable')).toBe('One of these workflows has no fix we can offer at a fixed price.');
    expect(quoteErrorText('currency_mismatch')).toBe('Prices changed since this page loaded. Reload to see them.');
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
