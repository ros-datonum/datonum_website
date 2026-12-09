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
