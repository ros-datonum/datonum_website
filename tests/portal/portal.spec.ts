import { expect, test, type Page } from '@playwright/test';

// The portal shell and the Workflows page against wrangler dev (playwright.portal.config.ts): real Worker, local D1 and R2.
let counter = 0;
const unique = () => {
  counter += 1;
  return { email: `portal${counter}-${Date.now()}@acme.io`, ip: `192.0.2.${(counter % 250) + 1}` };
};
const digit = (page: Page, n: number) => page.getByLabel(`Digit ${n}`);

/** A fresh account, signed in on `page` (code flow), landing on /account. */
async function signedIn(page: Page): Promise<string> {
  const { email, ip } = unique();
  await page.route('**/api/auth/code', (route) => route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': ip } }));
  await page.goto('/sign-in');
  await page.getByLabel('Work email').fill(email);
  await page.getByRole('button', { name: 'Email me a code' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  const res = await page.request.get(`/api/test/last-code?email=${encodeURIComponent(email)}`);
  const { code } = await res.json();
  for (let i = 0; i < 6; i++) await digit(page, i + 1).fill(code[i]!);
  await expect(page).toHaveURL(/\/account$/);
  return email;
}

const files = (...names: string[]) => names.map((n) => `tests/fixtures/${n}`);
/** Waits for the page script to have loaded the list, then chooses the files. */
async function upload(page: Page, ...names: string[]) {
  await expect(page.locator('[data-list] .loading')).toHaveCount(0);
  await page.setInputFiles('input[data-file]', files(...names));
}
const noSideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test('an empty account shows the three empty states and no n8n or order buttons', async ({ page }) => {
  await signedIn(page);
  await expect(page.getByRole('heading', { name: 'Workflows', level: 1 })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'No workflows yet' })).toBeVisible();
  await expect(page.getByText('Upload a workflow export, or connect n8n and we pull them in. Each one gets a free scan.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Upload files' })).toHaveCount(1);
  await expect(page.getByRole('link', { name: /Connect n8n|Sync n8n|n8n connection/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Order \d+ fix/ })).toHaveCount(0);
  await expect(page.getByRole('link', { name: /Order \d+ fix/ })).toHaveCount(0);

  await page.getByRole('link', { name: 'Orders' }).click();
  await expect(page).toHaveURL(/\/account\/orders$/);
  await expect(page.getByRole('heading', { name: 'No orders yet' })).toBeVisible();
  await expect(page.getByText('When you order a fix, you follow it here: from payment to the saving on your invoice.')).toBeVisible();
  await page.getByRole('link', { name: 'Go to workflows' }).click();
  await expect(page).toHaveURL(/\/account$/);

  await page.getByRole('link', { name: 'Invoices and billing' }).click();
  await expect(page).toHaveURL(/\/account\/billing$/);
  await expect(page.getByRole('heading', { name: 'No invoices yet' })).toBeVisible();
  await expect(page.getByText('Invoices appear here after your first payment. Add your company details now so they come out right.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Add billing details' })).toHaveCount(0);
});

test('the portal pages need a session and stay noindex', async ({ page }) => {
  for (const path of ['/account/orders', '/account/billing']) {
    await page.goto(path);
    await expect(page).toHaveURL(new RegExp(`/sign-in\\?return=${encodeURIComponent(path)}$`));
  }
  await signedIn(page);
  for (const path of ['/account', '/account/orders', '/account/billing']) {
    await page.goto(path);
    await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', 'noindex');
  }
});

test('Upload files in the portal scans in the browser and saves through /api/workflows', async ({ page }) => {
  await signedIn(page);
  const bodies: string[] = [];
  page.on('request', (r) => {
    if (r.url().endsWith('/api/workflows') && r.method() === 'POST') bodies.push(r.postData() ?? '');
  });
  await upload(page, 'ai-with-secrets.json', 'broken.json');
  await expect(page.getByRole('status')).toContainText('Saved 1 workflow.');
  await expect(page.getByRole('status')).toContainText('broken.json: We couldn’t read this file. Skipped.');
  const row = page.locator('tr[data-row]', { hasText: 'ai-with-secrets.json' });
  await expect(row).toBeVisible();
  await expect(row.getByText('Uploaded')).toBeVisible();
  await expect(row.getByRole('link', { name: 'Open report' })).toHaveAttribute('href', /\/account\/report\?id=[a-z2-7]+$/);
  // Only the sanitized workflow was sent.
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).not.toMatch(/sk-test-123|Bearer abc|hook-path-xyz|pinData/);
  // The Workflows count in the nav, and a reload keeps the row.
  await expect(page.locator('[data-count]')).toHaveText('1');
  await page.reload();
  await expect(page.locator('tr[data-row]', { hasText: 'ai-with-secrets.json' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'No workflows yet' })).toHaveCount(0);
});

test('while ordering is off there are no checkboxes, no selection bar and no "select several" line', async ({ page }) => {
  await signedIn(page);
  await upload(page, 'demo-1-before.json', 'demo-2-before.json', 'demo-3-before.json');
  await expect(page.locator('tr[data-row]')).toHaveCount(3);
  await expect(page.getByRole('checkbox')).toHaveCount(0);
  await expect(page.locator('[data-selection]')).toHaveCount(0);
  await expect(page.getByText('Select several')).toHaveCount(0);
  await expect(page.getByText('The workflows you uploaded.', { exact: true })).toBeVisible();
  await expect(page.getByText(/from your n8n/i)).toHaveCount(0);
  await expect(page.getByRole('link', { name: /Order \d+ fix/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Order \d+ fix/ })).toHaveCount(0);
});

test('prices follow the visitor currency', async ({ page }) => {
  await signedIn(page);
  await page.evaluate(() => localStorage.setItem('currency', 'EUR'));
  await page.reload();
  await upload(page, 'demo-1-before.json');
  await expect(page.locator('tr[data-row] td.c-price')).toHaveText('€639');
});

test('a second row with the same content warns, and its upload can be removed from the keyboard', async ({ page }) => {
  await signedIn(page);
  const origin = new URL(page.url()).origin;
  const demo = JSON.parse(await (await import('node:fs/promises')).readFile('tests/fixtures/demo-1-before.json', 'utf8'));
  const post = (fileName: string, workflow: unknown) =>
    page.request.post('/api/workflows', { headers: { Origin: origin }, data: { items: [{ fileName, workflow }], source: 'upload' } });
  expect((await post('support-inbox', { ...demo, id: 'n8n-support' })).status()).toBe(200);
  expect((await post('support-inbox.json', demo)).status()).toBe(200);
  await page.reload();
  const dup = page.locator('tr[data-row]', { hasText: 'support-inbox.json' });
  await expect(dup).toContainText('Same workflow as support-inbox. Remove this upload');
  await dup.getByRole('button', { name: 'Remove this upload' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('tr[data-row]')).toHaveCount(1);
  await expect(page.getByText('Same workflow as')).toHaveCount(0);
  await expect(page.getByRole('status')).toContainText('Upload removed.');
  // Focus moved to the named list region, not the page body.
  await expect(page.getByRole('region', { name: 'Workflows' })).toBeFocused();
});

test('more than 50 files are saved in chunks and all of them show up', async ({ page }) => {
  await signedIn(page);
  const demo = await (await import('node:fs/promises')).readFile('tests/fixtures/demo-1-before.json', 'utf8');
  const many = Array.from({ length: 60 }, (_, i) => ({
    name: `bulk-${i}.json`, mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ ...JSON.parse(demo), id: `bulk-${i}`, name: `Bulk ${i}` })),
  }));
  const saves: number[] = [];
  page.on('request', (r) => { if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/workflows') saves.push(JSON.parse(r.postData() ?? '{}').items.length); });
  await expect(page.locator('[data-list] .loading')).toHaveCount(0);
  await page.setInputFiles('input[data-file]', many);
  await expect(page.getByRole('status')).toContainText('Saved 60 workflows.');
  expect(saves).toEqual([50, 10]);
  await expect(page.locator('tr[data-row]')).toHaveCount(60);
});

test('workflows with no AI nodes sit behind a toggle', async ({ page }) => {
  await signedIn(page);
  await upload(page, 'demo-1-before.json', 'calm-with-note.json', 'sub-workflow.json');
  await expect(page.locator('tr[data-row]').first()).toBeVisible();
  const toggle = page.getByRole('button', { name: /^Show \d+ workflows? with no AI nodes$/ });
  const before = await page.locator('tr[data-row]').count();
  await toggle.focus();
  await page.keyboard.press('Enter');
  expect(await page.locator('tr[data-row]').count()).toBeGreaterThan(before);
  const hide = page.getByRole('button', { name: /^Hide \d+ workflows? with no AI nodes$/ });
  await expect(hide).toHaveAttribute('aria-expanded', 'true');
  await expect(hide).toBeFocused();
  await page.keyboard.press('Space');
  await expect(page.getByRole('button', { name: /^Show \d+ workflows? with no AI nodes$/ })).toBeFocused();
});

test('Try again keeps keyboard focus when the list fails to load again', async ({ page }) => {
  await signedIn(page);
  let calls = 0;
  await page.route('**/api/workflows', (route) => (route.request().method() === 'GET' && calls++ < 2 ? route.abort() : route.continue()));
  await page.reload();
  const retry = page.getByRole('button', { name: 'Try again' });
  await expect(retry).toBeVisible();
  await retry.focus();
  await page.keyboard.press('Enter');
  await expect(retry).toBeVisible();
  await expect(retry).toBeFocused();
  expect(calls).toBe(2);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'No workflows yet' })).toBeVisible();
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(false);
});

const variants = [
  { name: 'light desktop', theme: 'light', viewport: { width: 1280, height: 800 } },
  { name: 'dark desktop', theme: 'dark', viewport: { width: 1280, height: 800 } },
  { name: 'light 390px', theme: 'light', viewport: { width: 390, height: 844 } },
  { name: 'dark 390px', theme: 'dark', viewport: { width: 390, height: 844 } },
] as const;

for (const v of variants) {
  test.describe(v.name, () => {
    test.use({ viewport: v.viewport });
    test('shell, empty state and a filled list fit the screen', async ({ page }) => {
      await page.addInitScript((t) => localStorage.setItem('theme', t), v.theme);
      const email = await signedIn(page);
      await expect(page.locator('html')).toHaveClass(new RegExp(`t-${v.theme}`));
      await expect(page.getByText(email)).toBeVisible();
      await expect(page.getByRole('link', { name: 'Workflows' }).first()).toHaveAttribute('aria-current', 'page');
      await expect(page.getByRole('button', { name: 'Upload files' })).toBeVisible();
      expect(await noSideways(page)).toBe(true);
      await page.screenshot({ path: `test-results/portal-empty-${v.name.replace(/ /g, '-')}.png` });

      await upload(page, 'demo-1-before.json', 'demo-3-before.json', 'calm-with-note.json');
      await expect(page.locator('tr[data-row]').first()).toBeVisible();
      expect(await noSideways(page)).toBe(true);
      await page.screenshot({ path: `test-results/portal-list-${v.name.replace(/ /g, '-')}.png`, fullPage: true });

      await page.getByRole('link', { name: 'Orders' }).click();
      await expect(page.getByRole('heading', { name: 'No orders yet' })).toBeVisible();
      expect(await noSideways(page)).toBe(true);
      await page.screenshot({ path: `test-results/portal-orders-${v.name.replace(/ /g, '-')}.png` });
    });
  });
}
