import { expect, test } from '@playwright/test';

// Review C-1: under forced colours (Windows High Contrast) the hand-drawn checkboxes of base.css would lose their box, tick and
// dot (box-shadow is dropped, backgrounds are forced). There the browser draws them again: the box shows, and ticking it
// changes what is drawn. Outside forced colours they stay hand-drawn. Sign-in's marketing box stands for them all (one rule
// in base.css styles every checkbox and radio).
test.describe('forced colours', () => {
  test.use({ forcedColors: 'active' });
  test('checkboxes are drawn by the browser, visible, and show their ticked state', async ({ page }) => {
    await page.goto('/sign-in');
    const box = page.locator('input[type=checkbox][data-marketing]');
    await expect(box).toBeVisible();
    expect(await box.evaluate((el) => getComputedStyle(el).appearance)).toBe('auto');
    const blank = await page.screenshot({ clip: { ...(await box.boundingBox())!, x: 2, y: 2 } }); // same size, an empty corner
    const off = await box.screenshot();
    await box.check();
    expect(await box.evaluate((el) => getComputedStyle(el, '::before').content)).toMatch(/^(none|normal)$/);
    const on = await box.screenshot();
    expect(off.equals(blank), 'the unticked box is drawn').toBe(false);
    expect(on.equals(off), 'ticking it changes what is drawn').toBe(false);
  });
});

test('outside forced colours the checkboxes stay hand-drawn', async ({ page }) => {
  await page.goto('/sign-in');
  const box = page.locator('input[type=checkbox][data-marketing]');
  expect(await box.evaluate((el) => getComputedStyle(el).appearance)).toBe('none');
  await box.check();
  expect(await box.evaluate((el) => getComputedStyle(el, '::before').content)).toBe('""');
});
