import { DELIVERY_LINE, GUARANTEE, SIZE_COPY, availableCurrencies, pickCurrency, formatPrice, hasGuarantee, guaranteeCovered, guaranteeIfLine, guaranteeFromLabel, privateGrossMinor, privatePriceLine, privateTotalLine } from '../../src/lib/quoteView';
import { PRICES } from '../../src/config/pricing';

const partial = { S: { USD: 199, EUR: 180, GBP: null }, M: { USD: 690, EUR: null, GBP: null }, L: { USD: 1690, EUR: 1500, GBP: null } };
const usdOnly = { S: { USD: 199, EUR: null, GBP: null }, M: { USD: 690, EUR: null, GBP: null }, L: { USD: 1690, EUR: null, GBP: null } };

test('all three currencies are offered, USD first', () => expect(availableCurrencies()).toEqual(['USD', 'EUR', 'GBP']));
test('a currency with one unset price is not offered', () => expect(availableCurrencies(partial)).toEqual(['USD']));
test('only USD while EUR and GBP are unset', () => expect(availableCurrencies(usdOnly)).toEqual(['USD']));
test('EUR visitor falls back to USD when EUR prices are unset', () => expect(pickCurrency('EUR', usdOnly)).toBe('USD'));
test('EUR and GBP visitors get their currency', () => {
  expect(pickCurrency('EUR')).toBe('EUR');
  expect(pickCurrency('GBP')).toBe('GBP');
});
test('no preference gives USD', () => expect(pickCurrency(null)).toBe('USD'));
test('formats en-US without decimals', () => {
  expect(formatPrice(1690, 'USD')).toBe('$1,690');
  expect(formatPrice(199, 'USD')).toBe('$199');
  expect(formatPrice(0, 'USD')).toBe('$0');
  expect(formatPrice(1500, 'EUR')).toBe('€1,500');
  expect(formatPrice(1350, 'GBP')).toBe('£1,350');
});
test('the configured prices format per currency', () => {
  const f = (c: 'USD' | 'EUR' | 'GBP') => (['S', 'M', 'L'] as const).map((s) => formatPrice(PRICES[s][c] as number, c));
  expect(f('USD')).toEqual(['$199', '$690', '$1,690']);
  expect(f('EUR')).toEqual(['€179', '€639', '€1,549']);
  expect(f('GBP')).toEqual(['£149', '£529', '£1,299']);
});
test('delivery per size, in working days', () => {
  expect(SIZE_COPY.S.delivery).toBe('5 working days');
  expect(SIZE_COPY.M.delivery).toBe('10 working days');
  expect(SIZE_COPY.L.delivery).toBe('14–21 working days');
  expect(DELIVERY_LINE).toBe('5 working days for S, 10 for M and 14–21 for L');
});
test('size copy has no open placeholders', () => {
  for (const c of Object.values(SIZE_COPY)) expect(JSON.stringify(c)).not.toMatch(/\[[^\]]*\]/);
});
test('the payback guarantee covers S and M only', () => {
  expect(hasGuarantee('S')).toBe(true);
  expect(hasGuarantee('M')).toBe(true);
  expect(hasGuarantee('L')).toBe(false);
  expect(hasGuarantee('custom')).toBe(false);
  expect(hasGuarantee(null)).toBe(false);
});
test('guarantee copy states both spend conditions', () => {
  expect(GUARANTEE.title).toBe('90-day payback guarantee on S and M.');
  expect(GUARANTEE.body).toBe(
    'If the fix doesn’t save its price in 90 days, we refund it. It applies when you spend $300+ a month on models for S, or $1,000+ for M (or the same in EUR or GBP). L has no payback guarantee.',
  );
  expect(GUARANTEE.none).toBe('No payback guarantee on L.');
});

test('the guarantee is covered only when the estimate reaches the size threshold', () => {
  expect(guaranteeCovered('M', 124)).toBe(false);
  expect(guaranteeCovered('M', 999.4)).toBe(false);
  expect(guaranteeCovered('M', 1000)).toBe(true);
  expect(guaranteeCovered('M', 25000)).toBe(true);
  expect(guaranteeCovered('S', 299)).toBe(false);
  expect(guaranteeCovered('S', 300)).toBe(true);
  expect(guaranteeCovered('M', null)).toBe(false);
  expect(guaranteeCovered('L', 1_000_000)).toBe(false);
  expect(guaranteeCovered(null, 5000)).toBe(false);
});

test('the guarantee condition lines follow the currency and are empty for L', () => {
  expect(guaranteeIfLine('M', 'USD')).toBe('90-day payback guarantee if you spend $1,000+ a month on models');
  expect(guaranteeIfLine('S', 'EUR')).toBe('90-day payback guarantee if you spend €300+ a month on models');
  expect(guaranteeIfLine('L', 'USD')).toBeNull();
  expect(guaranteeFromLabel('M', 'GBP')).toBe('90-day guarantee from £1,000/mo');
  expect(guaranteeFromLabel('L', 'USD')).toBeNull();
});

/* ---------- order amounts in minor units (plan 3, Task 5, P23) ---------- */
import { formatMinor, toMinor } from '../../src/lib/quoteView';

test('formatMinor: whole amounts as formatPrice, otherwise two decimals', () => {
  expect(formatMinor(17910, 'USD')).toBe('$179.10');
  expect(formatMinor(69000, 'USD')).toBe('$690');
  expect(formatMinor(57510, 'EUR')).toBe('€575.10');
  expect(formatMinor(44965, 'GBP')).toBe('£449.65');
  expect(formatMinor(123456, 'USD')).toBe('$1,234.56');
  expect(formatMinor(169000, 'USD')).toBe('$1,690');
  expect(formatMinor(0, 'USD')).toBe('$0');
  expect(formatMinor(5, 'USD')).toBe('$0.05');
});

test('toMinor stays an integer', () => {
  expect(toMinor(639)).toBe(63900);
  expect(toMinor(0.1 + 0.2)).toBe(30);
  expect(toMinor(320.456)).toBe(32046);
});

test('the guarantee label and refund sentence are the same words as the body', () => {
  expect(GUARANTEE.label).toBe('90-day payback guarantee');
  expect(GUARANTEE.refund).toBe('If the fix doesn’t save its price in 90 days, we refund it.');
  expect(GUARANTEE.body.startsWith(GUARANTEE.refund)).toBe(true);
});

test('the price for an individual: list price plus 21% Spanish VAT, in minor units', () => {
  expect(privateGrossMinor('S', 'USD')).toBe(24079);
  expect(privateGrossMinor('S', 'EUR')).toBe(21659);
  expect(privateGrossMinor('M', 'GBP')).toBe(64009);
  expect(privateGrossMinor('M', 'EUR')).toBe(77319);
});
test('the individual line reads "Individuals: $240.79 incl. 21% VAT"', () => {
  expect(privatePriceLine('S', 'USD')).toBe('Individuals: $240.79 incl. 21% VAT');
  expect(privatePriceLine('M', 'EUR')).toBe('Individuals: €773.19 incl. 21% VAT');
});
test('the scan total sums the gross of each priced line', () => {
  expect(privateTotalLine([199], 'USD')).toBe('Individuals: $240.79 incl. 21% VAT');
  expect(privateTotalLine([199, 690], 'USD')).toBe('Individuals: $1,075.69 incl. 21% VAT');
});
test('when non-EU individuals are not subject to Spanish VAT, the line says "in the EU"', async () => {
  vi.resetModules();
  vi.doMock('../../src/config/tax', async (orig) => ({ ...(await orig<typeof import('../../src/config/tax')>()), PRIVATE_NON_EU_RULE: 'not-subject' }));
  const mod = await import('../../src/lib/quoteView');
  expect(mod.privatePriceLine('S', 'EUR')).toBe('Individuals in the EU: €216.59 incl. 21% VAT');
  vi.doUnmock('../../src/config/tax');
  vi.resetModules();
});
