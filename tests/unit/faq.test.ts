import { readFileSync } from 'node:fs';

const faq = readFileSync('src/components/v2/Faq.astro', 'utf8');

test('the several-workflows answer is the final copy and promises no price cut', () => {
  expect(faq).toContain(
    "a: 'Upload them together. Each workflow gets its own size and price, even when workflows call each other. For more than 10 at once, send a custom-size request.'",
  );
  expect(faq).not.toMatch(/% off/);
});
