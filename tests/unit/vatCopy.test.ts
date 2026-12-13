import { readFileSync } from 'node:fs';
import { vatFaqAnswer, vatLlmsClause } from '../../src/lib/vatCopy';

test('while individuals everywhere pay Spanish VAT, the copy says so with the rate from the config', () => {
  expect(vatFaqAnswer('spanish-vat', 21)).toContain('Businesses in Spain and individuals pay 21%.');
  expect(vatLlmsClause('spanish-vat', 21)).toBe('individuals pay 21% Spanish VAT on top.');
});
test('with the rule flipped, individuals in the EU pay and individuals outside the EU pay none', () => {
  const faq = vatFaqAnswer('not-subject', 21);
  expect(faq).toContain('individuals in the EU pay 21%');
  expect(faq).toContain('Individuals outside the EU pay no Spanish VAT.');
  expect(faq).not.toContain('and individuals pay');
  expect(vatLlmsClause('not-subject', 21)).toBe('individuals in the EU pay 21% Spanish VAT on top, individuals outside the EU pay none.');
});
test('both rule states say EU businesses without a valid VAT number pay Spanish VAT', () => {
  for (const rule of ['spanish-vat', 'not-subject'] as const) expect(vatFaqAnswer(rule, 21)).toContain('EU businesses without a valid VAT number pay it too.');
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
