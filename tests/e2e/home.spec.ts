import { test, expect } from '@playwright/test';

test('hero and primary action', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Your AI bill went up. Which n8n workflow did it?');
  await expect(page.getByRole('button', { name: 'Choose files' })).toBeVisible();
});

test('quote switches size', async ({ page }) => {
  await page.goto('/#pricing');
  await page.getByRole('button', { name: /^L/ }).click();
  await expect(page.getByTestId('quote-total')).toHaveText('$1,690');
});

test('no horizontal scroll at 390px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test('the steps sequence plays three times and rests lit; reduced motion turns it off', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/');
  const anim = (sel: string) => page.locator(sel).first().evaluate((el) => {
    const s = getComputedStyle(el);
    return { name: s.animationName, count: s.animationIterationCount, fill: s.animationFillMode };
  });
  for (const sel of ['.f1', '.f2', '.r2', '.n3']) {
    const a = await anim(sel);
    expect(a.name).not.toBe('none');
    expect(Number(a.count)).toBeLessThanOrEqual(3);
    expect(a.fill).toBe('forwards');
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect((await anim('.f1')).name).toBe('none');
});
