import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';

// Review C-1: base.css draws checkboxes and radios with box-shadow, backgrounds and a masked ::before, all of which forced
// colours (Windows High Contrast) drop or override. A forced-colors block must hand them back to the browser.
// tests/e2e/forced-colors.spec.ts checks the result in Chrome with forced colours emulated.
const css = readFileSync(resolve(process.cwd(), 'src/styles/base.css'), 'utf8');

test('base.css hands checkboxes and radios back to the browser under forced colours', () => {
  const block = /@media\s*\(forced-colors:\s*active\)\s*\{([\s\S]*?)\n\}/.exec(css);
  expect(block, 'a @media (forced-colors:active) block').not.toBeNull();
  const body = block![1]!;
  expect(body).toMatch(/input\[type=checkbox\][^{]*input\[type=radio\][^{]*\{[^}]*appearance:\s*auto/);
  expect(body).toMatch(/::before\s*\{\s*content:\s*none/);
});

