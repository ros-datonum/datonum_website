// Plan 3, Task 8: working days (R5: Mon–Fri, no holiday calendar, on Europe/Madrid calendar dates) and the due date's length
// per order (P25: the longest line wins; S 5, M 10, L 21 = the upper bound of DELIVERY_DAYS; a custom line its quote's days).
import { describe, expect, test } from 'vitest';
import { addWorkdays, dueDays, madridDate } from '../../worker/lib/workdays';
import { DEFAULT_SETTINGS } from '../../src/lib/settings';

const DEL = DEFAULT_SETTINGS.delivery;

describe('addWorkdays', () => {
  test("addWorkdays('2026-12-11', 5) → '2026-12-18' (a Friday plus five working days)", () => {
    expect(addWorkdays('2026-12-11', 5)).toBe('2026-12-18');
  });
  test('weekends are skipped, whatever day it starts on', () => {
    expect(addWorkdays('2026-12-11', 1)).toBe('2026-12-14'); // Fri → Mon
    expect(addWorkdays('2026-12-12', 1)).toBe('2026-12-14'); // Sat → Mon
    expect(addWorkdays('2026-12-13', 1)).toBe('2026-12-14'); // Sun → Mon
    expect(addWorkdays('2026-12-13', 5)).toBe('2026-12-18');
    expect(addWorkdays('2026-12-14', 10)).toBe('2026-12-28');
  });
  test('across a month and a year end, and 21 working days', () => {
    expect(addWorkdays('2026-12-30', 3)).toBe('2027-01-04');
    expect(addWorkdays('2026-12-14', 21)).toBe('2027-01-12');
  });
  test('zero days is the same date; a bad date or count throws', () => {
    expect(addWorkdays('2026-12-14', 0)).toBe('2026-12-14');
    expect(() => addWorkdays('14/12/2026', 1)).toThrow(RangeError);
    expect(() => addWorkdays('2026-02-30', 1)).toThrow(RangeError);
    expect(() => addWorkdays('2026-12-14', -1)).toThrow(RangeError);
    expect(() => addWorkdays('2026-12-14', 1.5)).toThrow(RangeError);
  });
});

describe('madridDate', () => {
  test('23:30 UTC on 31 Dec is already the next day in Madrid', () => {
    expect(madridDate(Date.UTC(2026, 11, 31, 23, 30))).toBe('2027-01-01');
  });
  test('summer time: 22:30 UTC on 30 Jun is 00:30 on 1 Jul in Madrid; 21:59 UTC is still 30 Jun', () => {
    expect(madridDate(Date.UTC(2026, 5, 30, 22, 30))).toBe('2026-07-01');
    expect(madridDate(Date.UTC(2026, 5, 30, 21, 59))).toBe('2026-06-30');
  });
});

describe('dueDays (P25)', () => {
  const l = (size: 'S' | 'M' | 'L' | 'custom') => ({ size });
  test('the upper bound of the delivery settings per size', () => {
    expect(DEL.L.max).toBe(21);
    expect(dueDays({ lines: [l('S')] }, DEL)).toBe(5);
    expect(dueDays({ lines: [l('M')] }, DEL)).toBe(10);
    expect(dueDays({ lines: [l('L')] }, DEL)).toBe(21);
  });
  test('the longest line wins: S + L is 21 working days; S + M is 10', () => {
    expect(dueDays({ lines: [l('S'), l('L')] }, DEL)).toBe(21);
    expect(dueDays({ lines: [l('S'), l('M'), l('S')] }, DEL)).toBe(10);
  });
  test("a custom line takes its quote's delivery_days", () => {
    expect(dueDays({ lines: [l('custom')], quoteDeliveryDays: 30 }, DEL)).toBe(30);
    expect(dueDays({ lines: [l('S'), l('custom')], quoteDeliveryDays: 3 }, DEL)).toBe(5);
  });
  test('the delivery passed in: S 7–7 is 7, L 20–30 is 30 (plan 4, Task 2)', () => {
    const d = { ...DEL, S: { min: 7, max: 7 }, L: { min: 20, max: 30 } };
    expect(dueDays({ lines: [l('S')] }, d)).toBe(7);
    expect(dueDays({ lines: [l('custom')] }, d)).toBe(30);
  });
  test('a custom line without a quote figure falls back to the longest size (L)', () => {
    expect(dueDays({ lines: [l('custom')] }, DEL)).toBe(21);
    expect(dueDays({ lines: [l('custom')], quoteDeliveryDays: null }, DEL)).toBe(21);
  });
});
