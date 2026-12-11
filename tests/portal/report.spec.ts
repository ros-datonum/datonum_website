import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';

// The full report page and the dollar estimate against the Node API bundle (playwright.portal.config.ts).
let counter = 0;
const unique = () => {
  counter += 1;
  return { email: `report${counter}-${Date.now()}@acme.io`, ip: `198.18.0.${(counter % 250) + 1}` };
};
const digit = (page: Page, n: number) => page.getByLabel(`Digit ${n}`);

async function codeFor(page: Page, email: string): Promise<string> {
  const res = await page.request.get(`/api/test/last-code?email=${encodeURIComponent(email)}`);
  return (await res.json()).code;
}

/** A fresh account, signed in on `page` (code flow), landing on /account. */
async function signedIn(page: Page): Promise<void> {
  const { email, ip } = unique();
  await page.route('**/api/auth/code', (route) => route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': ip } }));
  await page.goto('/sign-in');
  await page.getByLabel('Work email').fill(email);
  await page.getByRole('button', { name: 'Email me a code' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  const code = await codeFor(page, email);
  for (let i = 0; i < 6; i++) await digit(page, i + 1).fill(code[i]!);
  await expect(page).toHaveURL(/\/account$/);
}

/** Saves one fixture to the signed-in account and returns its id. */
async function seed(page: Page, fixture: string): Promise<string> {
  const origin = new URL(page.url()).origin;
  const workflow = JSON.parse(await readFile(`tests/fixtures/${fixture}`, 'utf8'));
  const res = await page.request.post('/api/workflows', { headers: { Origin: origin }, data: { items: [{ fileName: fixture, workflow }], source: 'upload' } });
  expect(res.status()).toBe(200);
  return ((await res.json()) as { saved: { id: string }[] }).saved[0]!.id;
}

const open = async (page: Page, id: string) => {
  await page.goto(`/account/report?id=${id}`);
  await expect(page.getByRole('heading', { name: 'Full report', level: 1 })).toBeVisible();
};
const noSideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const CAVEAT = 'This is an estimate from token counts in the workflow, your run count and list prices. Your provider’s invoice is the real number, and that is what we measure after the fix.';

test('the report shows the map, numbered hotspot cards and the fix card for size M', async ({ page }) => {
  await signedIn(page);
  const id = await seed(page, 'demo-1-before.json');
  await open(page, id);
  await expect(page.locator('[data-sub]')).toContainText(/^demo-1-before\.json · \d+ nodes · scanned \d{1,2} [A-Z][a-z]{2} \d{4}$/);
  await expect(page.getByRole('region', { name: 'Workflow map' })).toBeVisible();
  await expect(page.locator('.m-tile').first()).toBeVisible();
  const cards = page.getByTestId('hotspot-card');
  await expect(cards).toHaveCount(3);
  await expect(cards.first().locator('.h-title')).toHaveText(/^1\. /);
  await expect(cards.first().getByText('Why it adds to your bill')).toBeVisible();
  await expect(cards.first().getByText('What to change')).toBeVisible();
  const fix = page.getByTestId('fix-card');
  await expect(fix).toContainText('Fix this workflow');
  await expect(fix).toContainText('Size M · 3–6 AI nodes');
  await expect(page.getByTestId('fix-price')).toHaveText('$690');
  await expect(fix).toContainText('All 3 hotspots fixed in a copy');
  await expect(fix).toContainText('Tested on 10–20 of your past inputs');
  await expect(fix).toContainText('Cost before and after, on your invoice');
  // No estimate yet: the guarantee is not listed as covered; its condition is.
  await expect(fix.locator('.fix-list')).not.toContainText('guarantee');
  await expect(page.getByTestId('fix-guarantee-condition')).toHaveText('90-day payback guarantee if you spend $1,000+ a month on models');
  await expect(fix).toContainText('One-time, ex. VAT. Delivery in 10 working days.');
  await expect(page.getByText('[n]')).toHaveCount(0);
  await expect(page.getByText('Want numbers in dollars?')).toBeVisible();
  await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', 'noindex');
});

test('hidden while their features are off: Order fix and Connect n8n', async ({ page }) => {
  await signedIn(page);
  await open(page, await seed(page, 'demo-1-before.json'));
  await expect(page.getByTestId('fix-card')).toBeVisible();
  await expect(page.getByRole('link', { name: /Order fix/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Order fix/ })).toHaveCount(0);
  await expect(page.getByText('Connect n8n')).toHaveCount(0);
});

test('the guarantee line is for S and M only; the price follows the currency', async ({ page }) => {
  await signedIn(page);
  await page.evaluate(() => localStorage.setItem('currency', 'EUR'));
  await open(page, await seed(page, 'ai-with-secrets.json'));
  const fix = page.getByTestId('fix-card');
  await expect(fix).toContainText('Size S');
  await expect(page.getByTestId('fix-price')).toHaveText('€179');
  await expect(fix).toContainText('One-time, ex. VAT. Delivery in 5 working days.');
  await expect(page.getByTestId('fix-guarantee-condition')).toHaveText('90-day payback guarantee if you spend €300+ a month on models');
  await open(page, await seed(page, 'three-agents-l.json'));
  await expect(page.getByTestId('fix-card')).toContainText('Size L');
  await expect(page.getByTestId('fix-card')).toContainText('Delivery in 14–21 working days.');
  await expect(page.getByTestId('fix-card')).not.toContainText('90-day payback guarantee');
  await expect(page.getByTestId('fix-guarantee-condition')).toHaveCount(0);
});

test('the guarantee is a covered item only when the estimate reaches the threshold', async ({ page }) => {
  await signedIn(page);
  await open(page, await seed(page, 'demo-1-before.json'));
  const fix = page.getByTestId('fix-card');
  // Below $1,000 a month (these hotspots cost about $37 at 6,000 runs): the condition, not a checkmark.
  await page.getByLabel('Runs per month').fill('6000');
  await page.getByRole('button', { name: 'Show dollars' }).click();
  await expect(page.getByTestId('dollar-totals')).toBeVisible();
  await expect(fix.locator('.fix-list')).not.toContainText('guarantee');
  await expect(page.getByTestId('fix-guarantee-condition')).toHaveText('90-day payback guarantee if you spend $1,000+ a month on models');
  // Above it (about $1,238 at 200,000 runs): a covered item, no condition line.
  await page.getByLabel('Runs per month').fill('200000');
  await page.getByRole('button', { name: 'Update estimate' }).click();
  await expect(fix.locator('.fix-list')).toContainText('90-day payback guarantee');
  await expect(page.getByTestId('fix-guarantee-condition')).toHaveCount(0);
});

test('switching currency redraws the guarantee condition in the fix card', async ({ page }) => {
  await signedIn(page);
  await open(page, await seed(page, 'demo-1-before.json'));
  const cond = page.getByTestId('fix-guarantee-condition');
  await expect(cond).toHaveText('90-day payback guarantee if you spend $1,000+ a month on models');
  for (const [cur, text] of [['EUR', '€1,000+'], ['GBP', '£1,000+']] as const) {
    await page.evaluate((c) => { document.documentElement.dataset.currency = c; window.dispatchEvent(new CustomEvent('datonum:currency', { detail: c })); }, cur);
    await expect(cond).toHaveText(`90-day payback guarantee if you spend ${text} a month on models`);
  }
});

test('numbers in dollars: runs and model are saved, the dollar view and payback sentence appear, and they survive a reload', async ({ page }) => {
  await signedIn(page);
  const id = await seed(page, 'demo-1-before.json');
  await open(page, id);
  await page.getByLabel('Runs per month').fill('43,200');
  await page.getByLabel('Agent model').fill('gpt-4.1');
  await page.getByRole('button', { name: 'Show dollars' }).click();
  await expect(page.getByTestId('dollar-totals')).toBeVisible();
  await expect(page.getByRole('status')).toContainText('Saved.');
  await expect(page.getByTestId('estimate-caveat')).toHaveText(CAVEAT);
  await expect(page.getByTestId('dollar-card').first()).toContainText('Per month, estimate');
  await expect(page.getByTestId('dollar-card').first()).toContainText(/\$\d/);
  await expect(page.getByTestId('payback')).toHaveText(/^The fix costs \$690, so it would pay back in about \d+ (weeks|months) at this volume\.$/);
  await expect(page.getByTestId('dollar-totals')).toContainText(/These \d hotspots?, per month/);
  await page.reload();
  await expect(page.getByLabel('Runs per month')).toHaveValue('43,200');
  await expect(page.getByLabel('Agent model')).toHaveValue('gpt-4.1');
  await expect(page.getByTestId('estimate-caveat')).toBeVisible();
});

test('a small volume pays back in months, a volume with no saving omits the sentence', async ({ page }) => {
  await signedIn(page);
  await open(page, await seed(page, 'demo-1-before.json'));
  await page.getByLabel('Runs per month').fill('6000');
  await page.getByRole('button', { name: 'Show dollars' }).click();
  await expect(page.getByTestId('payback')).toHaveText(/pay back in about \d+ months at this volume\.$/);

  const s = await seed(page, 'ai-with-secrets.json');
  await open(page, s);
  await page.getByLabel('Runs per month').fill('100');
  await page.getByRole('button', { name: 'Show dollars' }).click();
  await expect(page.getByTestId('no-saving')).toHaveText('At this run count the fixes save nothing, so there is no payback.');
  await expect(page.getByTestId('no-figure')).toHaveCount(0);
  await expect(page.getByTestId('payback')).toHaveCount(0);
  await expect(page.getByText(/pay back in/)).toHaveCount(0);
});

test('a payback longer than 24 months is left out', async ({ page }) => {
  await signedIn(page);
  await open(page, await seed(page, 'demo-1-before.json'));
  await page.getByLabel('Runs per month').fill('50');
  await page.getByRole('button', { name: 'Show dollars' }).click();
  await expect(page.getByTestId('dollar-totals')).toBeVisible();
  await expect(page.getByTestId('payback')).toHaveCount(0);
});

test('hotspots with no price for the model say there is no dollar figure yet, not that the fix saves nothing', async ({ page }) => {
  await signedIn(page);
  const origin = new URL(page.url()).origin;
  const text = (await readFile('tests/fixtures/gemini-classifier.json', 'utf8')).replace('models/gemini-2.5-pro', 'mistral-large-2999');
  const res = await page.request.post('/api/workflows', { headers: { Origin: origin }, data: { items: [{ fileName: 'unpriced.json', workflow: JSON.parse(text) }], source: 'upload' } });
  const id = ((await res.json()) as { saved: { id: string }[] }).saved[0]!.id;
  await open(page, id);
  await expect(page.getByTestId('hotspot-card').first()).toBeVisible();
  await page.getByLabel('Runs per month').fill('5000');
  await page.getByRole('button', { name: 'Show dollars' }).click();
  await expect(page.getByTestId('no-figure')).toHaveText('We have no dollar figure for these hotspots yet.');
  await expect(page.getByTestId('no-saving')).toHaveCount(0);
  await expect(page.getByTestId('payback')).toHaveCount(0);
});

test('bad inputs are named and nothing is saved', async ({ page }) => {
  await signedIn(page);
  await open(page, await seed(page, 'demo-1-before.json'));
  await page.getByLabel('Runs per month').fill('lots');
  await page.getByRole('button', { name: 'Show dollars' }).click();
  await expect(page.getByRole('alert')).toContainText('Enter a whole number of runs, from 1 to 10,000,000.');
  await page.getByLabel('Runs per month').fill('500');
  await page.getByLabel('Agent model').fill('made-up-model');
  await page.getByRole('button', { name: 'Show dollars' }).click();
  await expect(page.getByRole('alert')).toContainText('We don’t have a list price for that model.');
  await page.reload();
  await expect(page.getByTestId('dollar-totals')).toHaveCount(0);
});

test('print hides the navigation and the buttons and keeps the report readable in black on white', async ({ page }) => {
  await signedIn(page);
  await open(page, await seed(page, 'demo-1-before.json'));
  await expect(page.getByTestId('hotspot-card').first()).toBeVisible();
  await page.emulateMedia({ media: 'print' });
  await expect(page.getByRole('navigation', { name: 'Account' })).toBeHidden();
  await expect(page.getByRole('button', { name: 'Download PDF' })).toBeHidden();
  await expect(page.getByRole('button', { name: 'Rescan' })).toBeHidden();
  for (const b of await page.locator('[data-sign-out]').all()) await expect(b).toBeHidden();
  await expect(page.getByTestId('hotspot-card').first()).toBeVisible();
  const colors = await page.evaluate(() => ({
    title: getComputedStyle(document.querySelector('.h-title')!).color,
    bg: getComputedStyle(document.querySelector('.shell')!).backgroundColor,
  }));
  expect(colors).toEqual({ title: 'rgb(0, 0, 0)', bg: 'rgb(255, 255, 255)' });
});

test('Rescan scans the stored copy again', async ({ page }) => {
  await signedIn(page);
  await open(page, await seed(page, 'demo-1-before.json'));
  await page.getByRole('button', { name: 'Rescan' }).click();
  await expect(page.getByRole('status')).toContainText('Scanned again');
  await expect(page.getByTestId('hotspot-card')).toHaveCount(3);
});

test('another account\'s report and a missing id say so', async ({ page, browser }) => {
  await signedIn(page);
  const id = await seed(page, 'demo-1-before.json');
  const other = await browser.newContext({ baseURL: new URL(page.url()).origin });
  const p2 = await other.newPage();
  await signedIn(p2);
  await p2.goto(`/account/report?id=${id}`);
  await expect(p2.getByRole('alert')).toContainText('We couldn’t find this report.');
  await p2.goto('/account/report');
  await expect(p2.getByRole('alert')).toContainText('We couldn’t find this report.');
  await other.close();
});

test('signed out: the report sends you to sign in and back to the same report', async ({ page }) => {
  await page.goto('/account/report?id=abc123');
  await expect(page).toHaveURL(/\/sign-in\?return=%2Faccount%2Freport%3Fid%3Dabc123$/);
  const { email, ip } = unique();
  await page.route('**/api/auth/code', (route) => route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': ip } }));
  await page.getByLabel('Work email').fill(email);
  await page.getByRole('button', { name: 'Email me a code' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  const code = await codeFor(page, email);
  for (let i = 0; i < 6; i++) await digit(page, i + 1).fill(code[i]!);
  await expect(page).toHaveURL(/\/account\/report\?id=abc123$/);
});

for (const theme of ['light', 'dark'] as const) {
  for (const [label, size] of [['desktop', { width: 1280, height: 900 }], ['390 px', { width: 390, height: 844 }]] as const) {
    test(`${theme} theme at ${label}: both views fit the screen`, async ({ page }) => {
      await page.setViewportSize(size);
      await signedIn(page);
      await page.evaluate((t) => localStorage.setItem('theme', t), theme);
      const id = await seed(page, 'demo-1-before.json');
      await open(page, id);
      await expect(page.locator('html')).toHaveClass(new RegExp(`t-${theme}`));
      await expect(page.getByTestId('hotspot-card').first()).toBeVisible();
      expect(await noSideways(page)).toBe(true);
      await page.getByLabel('Runs per month').fill('43200');
      await page.getByRole('button', { name: 'Show dollars' }).click();
      await expect(page.getByTestId('dollar-totals')).toBeVisible();
      expect(await noSideways(page)).toBe(true);
    });
  }
}

const USE_CASES = ['Support inbox', 'Lead qualification', 'Sales outreach', 'Content generation', 'Research and summaries', 'Data extraction and enrichment', 'Internal assistant or chat', 'Document processing', 'Monitoring and alerts', 'Other'];

test('"What does this workflow do?": exact copy, one native select, saves on change, survives a reload', async ({ page }) => {
  await signedIn(page);
  const id = await seed(page, 'demo-1-before.json');
  await open(page, id);
  const select = page.getByLabel('What does this workflow do?');
  await expect(select).toBeVisible();
  expect(await select.evaluate((el) => el.tagName)).toBe('SELECT');
  await expect(page.getByText('Optional. It helps us compare your workflow with similar ones.')).toBeVisible();
  await expect(select).toHaveAccessibleDescription(/Optional\. It helps us compare your workflow with similar ones\./);
  expect(await select.locator('option').allTextContents()).toEqual(['Choose one', ...USE_CASES]);
  expect(await select.locator('option').first().getAttribute('value')).toBe('');
  await expect(select).toHaveValue('');
  // Keyboard: focus, then choose with the keys.
  await select.focus();
  await expect(select).toBeFocused();
  await select.selectOption({ label: 'Lead qualification' });
  await expect(page.locator('[data-r-uc-status]')).toHaveText('Saved');
  await page.reload();
  await expect(page.getByLabel('What does this workflow do?')).toHaveValue('lead_qualification');
  // Clearing goes back to "Choose one".
  await page.getByLabel('What does this workflow do?').selectOption('');
  await expect(page.locator('[data-r-uc-status]')).toHaveText('Saved');
  await page.reload();
  await expect(page.getByLabel('What does this workflow do?')).toHaveValue('');
  expect(await page.getByLabel('What does this workflow do?').evaluate((el) => !el.closest('.btn') && getComputedStyle(el).borderRadius !== '999px')).toBe(true);
});

test('use case: a failed save says so and puts the old choice back; the page sends report_opened once', async ({ page }) => {
  await signedIn(page);
  const id = await seed(page, 'demo-1-before.json');
  const events: string[] = [];
  page.on('request', (r) => { if (r.url().includes('/api/events')) events.push(r.postData() ?? ''); });
  await open(page, id);
  await expect(page.getByLabel('What does this workflow do?')).toBeVisible();
  await expect.poll(() => events.length).toBe(1);
  expect(JSON.parse(events[0]!)).toEqual({ kind: 'report_opened', workflowId: id });
  await page.route(`**/api/workflows/${id}`, (route) => (route.request().method() === 'PATCH' ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"server_error"}' }) : route.continue()));
  await page.getByLabel('What does this workflow do?').selectOption('other');
  await expect(page.locator('[data-r-uc-status]')).toHaveText('We couldn’t save that. Try again.');
  await expect(page.getByLabel('What does this workflow do?')).toHaveValue('');
});

test('use case: no horizontal scroll on a phone and readable in the dark theme', async ({ page }) => {
  await signedIn(page);
  const id = await seed(page, 'demo-1-before.json');
  await page.setViewportSize({ width: 360, height: 800 });
  await open(page, id);
  await expect(page.getByLabel('What does this workflow do?')).toBeVisible();
  expect(await noSideways(page)).toBe(true);
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  const sel = page.getByLabel('What does this workflow do?');
  const [fg, bg] = await sel.evaluate((el) => [getComputedStyle(el).color, getComputedStyle(el).backgroundColor]);
  expect(fg).not.toBe(bg);
});

test('dollar view use sends dollars_used', async ({ page }) => {
  await signedIn(page);
  const id = await seed(page, 'demo-1-before.json');
  const kinds: string[] = [];
  page.on('request', (r) => { if (r.url().includes('/api/events')) kinds.push(JSON.parse(r.postData() ?? '{}').kind); });
  await open(page, id);
  await page.getByLabel('Runs per month').fill('43200');
  await page.getByRole('button', { name: 'Show dollars' }).click();
  await expect(page.getByTestId('dollar-totals')).toBeVisible();
  await expect.poll(() => kinds).toEqual(['report_opened', 'dollars_used']);
});
