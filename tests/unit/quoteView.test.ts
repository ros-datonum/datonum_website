import { availableCurrencies, pickCurrency, formatPrice } from '../../src/lib/quoteView';

const partial = { S: { USD: 199, EUR: 180, GBP: null }, M: { USD: 690, EUR: null, GBP: null }, L: { USD: 1690, EUR: 1500, GBP: null } };
const full = { S: { USD: 199, EUR: 180, GBP: 160 }, M: { USD: 690, EUR: 640, GBP: 550 }, L: { USD: 1690, EUR: 1500, GBP: 1350 } };

test('only USD is offered while EUR and GBP are unset', () => expect(availableCurrencies()).toEqual(['USD']));
test('a currency with one unset price is not offered', () => expect(availableCurrencies(partial)).toEqual(['USD']));
test('all set: all three offered', () => expect(availableCurrencies(full)).toEqual(['USD', 'EUR', 'GBP']));
test('EUR visitor falls back to USD when EUR prices are unset', () => expect(pickCurrency('EUR')).toBe('USD'));
test('EUR visitor gets EUR when set', () => expect(pickCurrency('EUR', full)).toBe('EUR'));
test('no preference gives USD', () => expect(pickCurrency(null, full)).toBe('USD'));
test('formats en-US without decimals', () => {
  expect(formatPrice(1690, 'USD')).toBe('$1,690');
  expect(formatPrice(199, 'USD')).toBe('$199');
  expect(formatPrice(0, 'USD')).toBe('$0');
  expect(formatPrice(1500, 'EUR')).toBe('€1,500');
  expect(formatPrice(1350, 'GBP')).toBe('£1,350');
});
