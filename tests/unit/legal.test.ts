import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatLegalDate, withLegalDate } from '../../src/config/legal';

test('formats the publication day like "9 December 2026"', () => {
  expect(formatLegalDate('2026-12-09')).toBe('9 December 2026');
  expect(formatLegalDate('2027-01-15')).toBe('15 January 2027');
});
test('rejects a date that is not ISO or does not exist', () => {
  expect(() => formatLegalDate('09/12/2026')).toThrow();
  expect(() => formatLegalDate('2026-02-30')).toThrow();
});
test('replaces every [date] once LEGAL_PUBLISHED is set', () => {
  const html = '<p>Last updated: [date]. Text.</p><p>[date]</p>';
  expect(withLegalDate(html, '2026-12-09')).toBe('<p>Last updated: 9 December 2026. Text.</p><p>9 December 2026</p>');
});
test('leaves [date] visible while it is unset', () => {
  expect(withLegalDate('<p>Last updated: [date].</p>', null)).toBe('<p>Last updated: [date].</p>');
});

const LEGAL = join(__dirname, '..', '..', 'src', 'content', 'legal');
const legal = (name: string) => readFileSync(join(LEGAL, name), 'utf8');

test('terms sell to individuals, offer the withdraw control and close an unconfirmed order automatically', () => {
  const t = legal('terms.md');
  expect(t).toContain('We sell to businesses and to individuals');
  expect(t).toContain('Withdraw from contract');
  expect(t).toContain('we close the order');
});
test('no legal file says businesses only or that we may close the order', () => {
  for (const f of readdirSync(LEGAL)) {
    const t = legal(f);
    expect(t, f).not.toContain('businesses only');
    expect(t, f).not.toContain('we may close the order');
  }
});
test('the DPA applies only to business clients', () => {
  expect(legal('dpa.md')).toContain('only to business clients');
});
test('no legal file counts the go-live deadline as "within 14 days of delivery"', () => {
  for (const f of readdirSync(LEGAL)) expect(legal(f), f).not.toMatch(/live\s+within 14 days/);
});
test('the model withdrawal form is a "form" fence that Shiki leaves unhighlighted, and §12 limits the DPA to businesses', () => {
  expect(legal('terms.md')).toContain('```form\nTo Datonum');
  expect(readFileSync(join(__dirname, '..', '..', 'astro.config.mjs'), 'utf8')).toMatch(/excludeLangs: \[[^\]]*'form'/);
  expect(legal('terms.md')).toContain('Data Processing Agreement, which is part of these terms if you buy as a business. If you buy as an individual, the Privacy Policy covers it.');
});
