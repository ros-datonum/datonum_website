// The launch guard's own mechanics, on fixtures: always run (the guard itself runs only in `npm run prelaunch`).
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { GLOBAL, GUARD_DIRS, ROOT, copyOf, files, legalOpenItems } from './support/launchGuard';

function writeFixture(name: string, text: string): string {
  const p = join(mkdtempSync(join(tmpdir(), 'guard-')), name);
  writeFileSync(p, text);
  return p;
}

test('finds [Gestor: x] in a string literal of a .ts file, not array indexing', () => {
  const fixture = "export const NOTE = 'No sujeta — [Gestor: article]';\nconst a = words[n];\n";
  const found = copyOf(writeFixture('gestor.ts', fixture)).flatMap((t) => [...t.matchAll(GLOBAL)].map((m) => m[0]));
  expect(found).toEqual(['[Gestor: article]']);
});
test('the guard scans worker/lib and src/config, and those directories hold files', () => {
  expect(GUARD_DIRS).toContain('worker/lib');
  expect(GUARD_DIRS).toContain('src/config');
  expect(files('worker/lib').map((f) => relative(ROOT, f))).toContain('worker/lib/orderEmails.ts');
});
test('a bracket outside a fenced block in legal text is an open item, one inside is not', () => {
  const text = 'Intro [Open item].\n\n```form\nOrder [order number], name [your name].\n```\n\nSee [terms](/terms).\n';
  expect(legalOpenItems(text)).toEqual(['[Open item]']);
  expect(legalOpenItems('```form\n[a]\n```\n')).toEqual([]);
});
test('a placeholder after a fenced block is still caught', () => {
  expect(legalOpenItems('```form\n[a]\n```\n\nLater [open].\n')).toEqual(['[open]']);
});

test('the legal value tokens are not open items; an unknown token is', () => {
  expect(legalOpenItems('Within {{guaranteeDays}} days, {{spendCondition}}, {{deliveryL}} and {{inputsRange}}.')).toEqual([]);
  expect(legalOpenItems('Within {{guaranteeDay}} days.')).toEqual(['{{guaranteeDay}}']);
  expect(legalOpenItems('Over {{ guaranteeDays }}.')).toEqual(['{{ guaranteeDays }}']);
});
