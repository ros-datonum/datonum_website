import { readFileSync } from 'node:fs';

const faq = readFileSync('src/components/v2/Faq.astro', 'utf8');

test('the several-workflows answer is the final copy and promises no price cut', () => {
  expect(faq).toContain(
    'a: `Upload them together. Each workflow gets its own size and price, even when workflows call each other. For more than ${SITE_SETTINGS.sizeLimits.workflows} at once, send a custom-size request.`',
  );
  expect(faq).not.toMatch(/% off/);
});

test('the pricing section makes no volume claim', () => {
  const pricing = readFileSync('src/components/v2/Pricing.astro', 'utf8');
  expect(pricing).toContain('Upload them together. Each one gets its own size and price.</p>');
  expect(pricing).not.toMatch(/drops|% from|from 3 workflows|% off/i);
});
