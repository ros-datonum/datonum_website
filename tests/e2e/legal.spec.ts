import { test, expect } from '@playwright/test';

const pages = [
  ['/legal', 'Legal notice'],
  ['/terms', 'Terms of Service'],
  ['/privacy', 'Privacy Policy'],
  ['/dpa', 'Data Processing Agreement'],
  ['/data-terms', 'Data terms for inputs'],
  ['/cookies', 'Cookies'],
] as const;

for (const [path, h1] of pages) {
  test(`${path} returns 200 with H1 "${h1}"`, async ({ page }) => {
    const res = await page.goto(path);
    expect(res?.status()).toBe(200);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(h1);
  });
}

test('footer links open the legal pages from the homepage', async ({ page }) => {
  for (const [path, h1] of pages) {
    await page.goto('/');
    await page.getByRole('navigation', { name: 'Legal' }).locator(`a[href="${path}"]`).click();
    await expect(page).toHaveURL(new RegExp(`${path}$`));
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(h1);
  }
});

test('cookies page lists only the browser storage row', async ({ page }) => {
  await page.goto('/cookies');
  await expect(page.getByRole('row')).toHaveCount(2);
  await expect(page.getByText('Session recording')).toHaveCount(0);
});
