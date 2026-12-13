import { readFileSync } from 'node:fs';
import { vatFaqAnswer, vatLlmsClause } from '../../src/lib/vatCopy';

test('rule spanish-vat: the FAQ answer, verbatim, with the rate from the config', () => {
  expect(vatFaqAnswer('spanish-vat', 21)).toBe(
    'Prices on the site are without VAT. Businesses outside the EU, and EU businesses outside Spain with a valid VAT number, pay no Spanish VAT. Businesses in Spain, EU businesses without a valid VAT number, and individuals pay 21%. The order shows your total before you pay.',
  );
  expect(vatLlmsClause('spanish-vat', 21)).toBe('individuals pay 21% Spanish VAT on top.');
});
test('rule not-subject: individuals outside the EU pay none, individuals in the EU pay the rate; verbatim', () => {
  expect(vatFaqAnswer('not-subject', 21)).toBe(
    'Prices on the site are without VAT. Businesses outside the EU, and EU businesses outside Spain with a valid VAT number, pay no Spanish VAT. Neither do individuals outside the EU. Businesses in Spain, EU businesses without a valid VAT number, and individuals in the EU pay 21%. The order shows your total before you pay.',
  );
  expect(vatLlmsClause('not-subject', 21)).toBe('individuals in the EU pay 21% Spanish VAT on top, individuals outside the EU pay none.');
});
test('the rate is the argument, not a literal', () => {
  expect(vatFaqAnswer('spanish-vat', 19)).toContain('pay 19%');
});
test('the FAQ and llms.txt use the helpers and do not hard-code the rate', () => {
  const faq = readFileSync('src/components/v2/Faq.astro', 'utf8');
  const llms = readFileSync('src/pages/llms.txt.ts', 'utf8');
  expect(faq).toContain('vatFaqAnswer()');
  expect(llms).toContain('vatLlmsClause()');
  expect(faq + llms).not.toMatch(/individuals pay 21%|and individuals pay 21/);
});
