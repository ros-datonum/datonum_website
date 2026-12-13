import { test, expect, type Page } from '@playwright/test';

// The currency switch sits on the price card; the step prices and the scan follow it.
// `astro preview` has no /api/geo (404), so the default is USD unless a test answers it.
const card = (page: Page) => page.locator('pricing-quote');
const pick = (page: Page, c: 'USD' | 'EUR' | 'GBP') => card(page).getByRole('button', { name: c, exact: true }).click();

test('USD by default, with all three currencies on the price card', async ({ page }) => {
  await page.goto('/');
  const group = card(page).getByRole('group', { name: 'Currency' });
  for (const c of ['USD', 'EUR', 'GBP']) await expect(group.getByRole('button', { name: c, exact: true })).toBeVisible();
  await expect(group.getByRole('button', { name: 'USD', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('quote-total')).toHaveText('$690');
  await expect(page.locator('pricing-quote [data-q="private"]')).toHaveText('Individuals: $834.90 incl. 21% VAT');
  await expect(page.getByTestId('step-price-m')).toHaveText('$690');
  await expect(page.getByTestId('step-price-s')).toHaveText('$199');
  await expect(page.getByTestId('scan-free')).toHaveText('$0');
  await expect(page.locator('.ticks li', { hasText: '90-day payback guarantee' })).toHaveText('90-day payback guarantee on S and M, from $300 / $1,000 a month on models');
});

test('switching the currency changes the quote, the step prices and the scan totals', async ({ page }) => {
  await page.goto('/');
  await page.setInputFiles('input[type=file]', ['tests/fixtures/demo-1-before.json', 'tests/fixtures/demo-3-before.json']);
  await expect(page.getByTestId('scan-total')).toHaveText('$889');
  await expect(page.getByTestId('scan-private')).toHaveText('Individuals: $1,075.69 incl. 21% VAT');

  await pick(page, 'EUR');
  await expect(page.getByTestId('quote-total')).toHaveText('€639');
  await expect(page.locator('pricing-quote [data-q="private"]')).toHaveText('Individuals: €773.19 incl. 21% VAT');
  await expect(page.getByTestId('step-price-m')).toHaveText('€639');
  await expect(page.getByTestId('step-price-s')).toHaveText('€179');
  await expect(page.getByTestId('scan-free')).toHaveText('€0');
  await expect(page.locator('.ticks li', { hasText: '90-day payback guarantee' })).toHaveText('90-day payback guarantee on S and M, from €300 / €1,000 a month on models');
  await expect(page.getByTestId('workflow-row').nth(0)).toContainText('€639');
  await expect(page.getByTestId('workflow-row').nth(1)).toContainText('€179');
  await expect(page.getByTestId('scan-total')).toHaveText('€818');

  await pick(page, 'GBP');
  await card(page).getByRole('button', { name: 'L', exact: true }).click();
  await expect(page.getByTestId('quote-total')).toHaveText('£1,299');
  await expect(page.getByTestId('scan-total')).toHaveText('£678');
});

test('a typed email survives a currency switch', async ({ page }) => {
  await page.goto('/');
  await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await page.getByLabel('Work email').fill('ros@example.com');
  await pick(page, 'GBP');
  await expect(page.getByTestId('scan-total')).toHaveText('£529');
  await expect(page.getByLabel('Work email')).toHaveValue('ros@example.com');
});

test('the choice persists across a reload and applies to a new scan', async ({ page }) => {
  await page.goto('/');
  await pick(page, 'GBP');
  await page.reload();
  await expect(card(page).getByRole('button', { name: 'GBP', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('quote-total')).toHaveText('£529');
  await expect(page.getByTestId('step-price-s')).toHaveText('£149');
  await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-3-before.json');
  await expect(page.getByTestId('scan-total')).toHaveText('£149');
});

test('the country from /api/geo sets the default, and a stored choice wins over it', async ({ page }) => {
  await page.route('**/api/geo', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"country":"DE"}' }));
  await page.goto('/');
  await expect(page.getByTestId('quote-total')).toHaveText('€639');
  await expect(page.getByTestId('step-price-m')).toHaveText('€639');
  expect(await page.evaluate(() => localStorage.getItem('currency'))).toBeNull();
  await pick(page, 'USD');
  await page.reload();
  await expect(page.getByTestId('quote-total')).toHaveText('$690');
});

test('the guarantee shows for S and M; L shows "No payback guarantee on L."', async ({ page }) => {
  await page.goto('/#pricing');
  const yes = page.getByTestId('quote-guarantee');
  const no = page.getByTestId('quote-no-guarantee');
  await expect(yes).toBeVisible();
  await expect(yes).toContainText('90-day payback guarantee on S and M.');
  await expect(no).toBeHidden();
  await card(page).getByRole('button', { name: 'L', exact: true }).click();
  await expect(yes).toBeHidden();
  await expect(no).toHaveText('No payback guarantee on L.');
  await card(page).getByRole('button', { name: 'S', exact: true }).click();
  await expect(yes).toBeVisible();
  await expect(no).toBeHidden();
});

test('delivery follows the size on the price card', async ({ page }) => {
  await page.goto('/#pricing');
  const line = card(page).locator('[data-q="delivery"]');
  await expect(line).toHaveText('10 working days');
  await card(page).getByRole('button', { name: 'S', exact: true }).click();
  await expect(line).toHaveText('5 working days');
  await card(page).getByRole('button', { name: 'L', exact: true }).click();
  await expect(line).toHaveText('14–21 working days');
});

test('the scan marks the guarantee only on S and M rows', async ({ page }) => {
  await page.goto('/');
  // M, S and L (three-agents-l.json: three agents, 9 AI nodes): 3 workflows.
  await page.setInputFiles('input[type=file]', ['tests/fixtures/demo-1-before.json', 'tests/fixtures/demo-3-before.json', 'tests/fixtures/three-agents-l.json']);
  const rows = page.getByTestId('workflow-row');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(2)).toContainText('Size L');
  await expect(rows.nth(0).getByTestId('row-guarantee')).toHaveCount(1);
  await expect(rows.nth(1).getByTestId('row-guarantee')).toHaveCount(1);
  await expect(rows.nth(2).getByTestId('row-guarantee')).toHaveCount(0);
  await expect(rows.nth(0).getByTestId('row-guarantee')).toHaveText('90-day guarantee from $1,000/mo');
  await expect(rows.nth(1).getByTestId('row-guarantee')).toHaveText('90-day guarantee from $300/mo');
  await expect(page.getByTestId('scan-guarantee')).toContainText('The 90-day payback guarantee covers the S and M fixes.');
  await expect(page.getByTestId('scan-total')).toHaveText('$2,579');
  await pick(page, 'EUR');
  // 639 + 179 + 1549 = 2367
  await expect(page.getByTestId('scan-total')).toHaveText('€2,367');
  await expect(rows.nth(0).getByTestId('row-guarantee')).toHaveText('90-day guarantee from €1,000/mo');
});

test('an L-only scan has no guarantee note', async ({ page }) => {
  await page.goto('/');
  await page.setInputFiles('input[type=file]', 'tests/fixtures/three-agents-l.json');
  await expect(page.getByTestId('scan-total')).toHaveText('$1,690');
  await expect(page.getByTestId('row-guarantee')).toHaveCount(0);
  await expect(page.getByTestId('scan-guarantee')).toHaveCount(0);
});

test('a stored EUR is on <html> before the page scripts run, and no price shows USD', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('currency', 'EUR'));
  // Read the state the inline head script leaves, before any module script has run.
  await page.goto('/', { waitUntil: 'commit' });
  await page.waitForFunction(() => document.querySelector('[data-testid="quote-total"]'));
  expect(await page.evaluate(() => document.documentElement.dataset.currency)).toBe('EUR');
  await page.waitForLoadState('load');
  for (const id of ['quote-total', 'step-price-m', 'step-price-s', 'scan-free']) {
    await expect(page.getByTestId(id)).not.toHaveAttribute('data-price-pending');
  }
  await expect(page.getByTestId('quote-total')).toHaveText('€639');
  await expect(page.getByTestId('step-price-m')).toHaveText('€639');
  await expect(page.getByTestId('scan-free')).toHaveText('€0');
  const usd = await page.evaluate(() => [...document.querySelectorAll('[data-price-size], [data-q="price"], [data-q="zero"], [data-price-zero]')].map((e) => e.textContent).filter((t) => t?.includes('$')));
  expect(usd).toEqual([]);
});

test('server-rendered USD prices stay hidden while a stored EUR is applied', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('currency', 'GBP'));
  // Block the page scripts: the head script still sets the currency, so the USD amounts stay hidden.
  await page.route(/\/_astro\/.*\.js$/, (r) => r.abort());
  await page.goto('/');
  expect(await page.evaluate(() => document.documentElement.dataset.currency)).toBe('GBP');
  await expect(page.getByTestId('quote-total')).toHaveCSS('visibility', 'hidden');
});
