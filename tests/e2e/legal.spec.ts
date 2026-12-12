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

test('cookies page lists the sign-in cookies, browser storage and the three consent-gated trackers', async ({ page }) => {
  await page.goto('/cookies');
  await expect(page.getByRole('row')).toHaveCount(8);
  for (const name of ['__Host-dn_session', '__Host-dn_oauth', '__Host-dn_pending', 'Theme, currency', 'Session recording', 'hubspotutk and related', 'li_ and related'])
    await expect(page.getByRole('cell', { name, exact: true })).toHaveCount(1);
});

test('session recordings are kept for 30 days; the terms state delivery and the guarantee per size', async ({ page }) => {
  await page.goto('/cookies');
  await expect(page.getByRole('row', { name: /Session recording/ })).toContainText('30 days');
  await page.goto('/terms');
  await expect(page.locator('main')).toContainText('Delivery takes 5 working days for S, 10 for M and 14–21 for L from that day.');
  await expect(page.locator('main')).toContainText('L fixes and fixes under a custom quote have no payback guarantee.');
});
