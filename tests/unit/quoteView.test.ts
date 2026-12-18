import { deliveryLine, guaranteeCopy, sizeCopy, availableCurrencies, pickCurrency, formatPrice, hasGuarantee, guaranteeCovered, guaranteeIfLine, guaranteeFromLabel, privateGrossMinor, privatePriceLine, privateTotalLine, estimateIn } from '../../src/lib/quoteView';
import { DEFAULT_SETTINGS, type PublicSettings } from '../../src/lib/settings';

const D = DEFAULT_SETTINGS;
const PRICES = D.prices;
const GUARANTEE = guaranteeCopy(D);
const SIZE_COPY = sizeCopy(D);
/** A copy of the defaults with `over` applied (the settings an admin Save makes). */
const custom = (over: (s: PublicSettings) => void): PublicSettings => {
  const s = structuredClone(DEFAULT_SETTINGS) as PublicSettings;
  over(s);
  return s;
};

const partial = { S: { USD: 199, EUR: 180, GBP: null }, M: { USD: 690, EUR: null, GBP: null }, L: { USD: 1690, EUR: 1500, GBP: null } };
const usdOnly = { S: { USD: 199, EUR: null, GBP: null }, M: { USD: 690, EUR: null, GBP: null }, L: { USD: 1690, EUR: null, GBP: null } };

test('all three currencies are offered, USD first', () => expect(availableCurrencies(PRICES)).toEqual(['USD', 'EUR', 'GBP']));
test('a currency with one unset price is not offered', () => expect(availableCurrencies(partial)).toEqual(['USD']));
test('only USD while EUR and GBP are unset', () => expect(availableCurrencies(usdOnly)).toEqual(['USD']));
test('EUR visitor falls back to USD when EUR prices are unset', () => expect(pickCurrency('EUR', usdOnly)).toBe('USD'));
test('EUR and GBP visitors get their currency', () => {
  expect(pickCurrency('EUR', PRICES)).toBe('EUR');
  expect(pickCurrency('GBP', PRICES)).toBe('GBP');
});
test('no preference gives USD', () => expect(pickCurrency(null, PRICES)).toBe('USD'));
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
  expect(deliveryLine(D)).toBe('5 working days for S, 10 for M and 14–21 for L');
});
test('size copy has no open placeholders', () => {
  for (const c of Object.values(SIZE_COPY)) expect(JSON.stringify(c)).not.toMatch(/\[[^\]]*\]/);
});
test('the payback guarantee covers S and M only', () => {
  expect(hasGuarantee('S', D)).toBe(true);
  expect(hasGuarantee('M', D)).toBe(true);
  expect(hasGuarantee('L', D)).toBe(false);
  expect(hasGuarantee('custom', D)).toBe(false);
  expect(hasGuarantee(null, D)).toBe(false);
});
test('guarantee copy states both spend conditions', () => {
  expect(GUARANTEE.title).toBe('90-day payback guarantee on S and M.');
  expect(GUARANTEE.body).toBe(
    'If the fix doesn’t save its price in 90 days, we refund it. It applies when you spend $300+ a month on models for S, or $1,000+ for M (or the same in EUR or GBP). L has no payback guarantee.',
  );
  expect(GUARANTEE.none).toBe('No payback guarantee on L.');
});

test('the guarantee is covered only when the estimate reaches the size threshold', () => {
  expect(guaranteeCovered('M', 124, D)).toBe(false);
  expect(guaranteeCovered('M', 999.4, D)).toBe(false);
  expect(guaranteeCovered('M', 1000, D)).toBe(true);
  expect(guaranteeCovered('M', 25000, D)).toBe(true);
  expect(guaranteeCovered('S', 299, D)).toBe(false);
  expect(guaranteeCovered('S', 300, D)).toBe(true);
  expect(guaranteeCovered('M', null, D)).toBe(false);
  expect(guaranteeCovered('L', 1_000_000, D)).toBe(false);
  expect(guaranteeCovered(null, 5000, D)).toBe(false);
});

test('the guarantee condition lines follow the currency and are empty for L', () => {
  expect(guaranteeIfLine('M', 'USD', D)).toBe('90-day payback guarantee if you spend $1,000+ a month on models');
  expect(guaranteeIfLine('S', 'EUR', D)).toBe('90-day payback guarantee if you spend €300+ a month on models');
  expect(guaranteeIfLine('L', 'USD', D)).toBeNull();
  expect(guaranteeFromLabel('M', 'GBP', D)).toBe('90-day guarantee from £1,000/mo');
  expect(guaranteeFromLabel('L', 'USD', D)).toBeNull();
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
  expect(privateGrossMinor('S', 'USD', PRICES)).toBe(24079);
  expect(privateGrossMinor('S', 'EUR', PRICES)).toBe(21659);
  expect(privateGrossMinor('M', 'GBP', PRICES)).toBe(64009);
  expect(privateGrossMinor('M', 'EUR', PRICES)).toBe(77319);
});
test('the individual line reads "Individuals: $240.79 incl. 21% VAT"', () => {
  expect(privatePriceLine('S', 'USD', PRICES)).toBe('Individuals: $240.79 incl. 21% VAT');
  expect(privatePriceLine('M', 'EUR', PRICES)).toBe('Individuals: €773.19 incl. 21% VAT');
});
test('the scan total sums the gross of each priced line', () => {
  expect(privateTotalLine([199], 'USD')).toBe('Individuals: $240.79 incl. 21% VAT');
  expect(privateTotalLine([199, 690], 'USD')).toBe('Individuals: $1,075.69 incl. 21% VAT');
});
test('when non-EU individuals are not subject to Spanish VAT, the line says "in the EU"', async () => {
  vi.resetModules();
  vi.doMock('../../src/config/tax', async (orig) => ({ ...(await orig<typeof import('../../src/config/tax')>()), PRIVATE_NON_EU_RULE: 'not-subject' }));
  const mod = await import('../../src/lib/quoteView');
  expect(mod.privatePriceLine('S', 'EUR', PRICES)).toBe('Individuals in the EU: €216.59 incl. 21% VAT');
  vi.doUnmock('../../src/config/tax');
  vi.resetModules();
});

/* ---------- plan 4, Task 2: the copy follows the settings ---------- */

describe('copy from settings', () => {
  test('sizeCopy prints the ranges of custom size limits', () => {
    const c = sizeCopy(custom((s) => (s.sizeLimits = { S: 3, M: 8, L: 20, workflows: 10 })));
    expect([c.S.range, c.M.range, c.L.range]).toEqual(['0–3 AI nodes', '4–8 AI nodes', '9–20 AI nodes']);
    expect(c.S.scope).toBe('0–3 AI nodes · 1 workflow');
    expect(c.L.scope).toBe('9–20 AI nodes');
  });
  test('the default ranges are today\'s', () => {
    expect([SIZE_COPY.S.range, SIZE_COPY.M.range, SIZE_COPY.L.range]).toEqual(['0–2 AI nodes', '3–6 AI nodes', '7–15 AI nodes']);
  });
  test('delivery copy follows the settings', () => {
    const s = custom((x) => (x.delivery = { S: { min: 3, max: 4 }, M: { min: 7, max: 7 }, L: { min: 20, max: 30 } }));
    expect(sizeCopy(s).L.delivery).toBe('20–30 working days');
    expect(deliveryLine(s)).toBe('3–4 working days for S, 7 for M and 20–30 for L');
  });
  test('guaranteeCopy with 60 days: the title, label and refund say 60', () => {
    const g = guaranteeCopy(custom((s) => (s.guarantee.days = 60)));
    expect(g.title).toContain('60-day');
    expect(g.title).toBe('60-day payback guarantee on S and M.');
    expect(g.label).toBe('60-day payback guarantee');
    expect(g.refund).toBe('If the fix doesn’t save its price in 60 days, we refund it.');
    expect(JSON.stringify(g)).not.toContain('90');
  });
  test('guaranteeCopy names the covered sizes and their spends', () => {
    const g = guaranteeCopy(custom((s) => (s.guarantee.minSpend = { S: 500, M: null, L: 2000 })));
    expect(g.title).toBe('90-day payback guarantee on S and L.');
    expect(g.condition).toBe('It applies when you spend $500+ a month on models for S, or $2,000+ for L (or the same in EUR or GBP).');
    expect(g.body).toBe(`${g.refund} ${g.condition} M has no payback guarantee.`);
    expect(g.none).toBe('No payback guarantee on M.');
  });
  test('the guarantee helpers read the settings', () => {
    const s = custom((x) => ((x.guarantee.days = 120), (x.guarantee.minSpend = { S: 500, M: 1000, L: 3000 })));
    expect(hasGuarantee('L', s)).toBe(true);
    expect(guaranteeCovered('S', 400, s)).toBe(false);
    expect(guaranteeCovered('L', 3000, s)).toBe(true);
    expect(guaranteeIfLine('S', 'USD', s)).toBe('120-day payback guarantee if you spend $500+ a month on models');
    expect(guaranteeFromLabel('L', 'EUR', s)).toBe('120-day guarantee from €3,000/mo');
  });
  test('prices come from the settings', () => {
    const s = custom((x) => (x.prices.S.USD = 249));
    expect(privateGrossMinor('S', 'USD', s.prices)).toBe(24900 + Math.round(24900 * 0.21));
    expect(availableCurrencies(custom((x) => (x.prices.M.GBP = null)).prices)).toEqual(['USD', 'EUR']);
  });
});

// Batch 4, item 3: the lead email's saving is written in the currency of the price next to it.
describe('estimateIn', () => {
  it('USD stays USD, whole dollars', () => {
    expect(estimateIn(712.4, 'M', 'USD', PRICES)).toBe('$712');
  });
  it('EUR and GBP: converted at the rate the size\'s prices imply, so price ÷ saving is the same in every currency', () => {
    expect(estimateIn(712, 'M', 'EUR', PRICES)).toBe(formatPrice(Math.round((712 * PRICES.M.EUR!) / PRICES.M.USD), 'EUR'));
    expect(estimateIn(690, 'M', 'EUR', PRICES)).toBe(formatPrice(PRICES.M.EUR!, 'EUR'));
    expect(estimateIn(1690, 'L', 'GBP', PRICES)).toBe(formatPrice(PRICES.L.GBP!, 'GBP'));
  });
  it('a size with no price in that currency gives the USD figure', () => {
    const p = custom((s) => (s.prices.S.EUR = null)).prices;
    expect(estimateIn(100, 'S', 'EUR', p)).toBe('$100');
  });
});
