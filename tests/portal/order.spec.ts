import { expect, test, type Page, type Request } from '@playwright/test';
import { readFile } from 'node:fs/promises';

// The order dialog (board Portal-Dialogs #2) against the Node API bundle (playwright.portal.config.ts): real server, local
// Postgres, every feature on. The dialog shows the server's quote and sends ids, the currency and the stated spend, never a price.
let counter = 0;
async function signedIn(page: Page): Promise<void> {
  counter += 1;
  const email = `order${counter}-${Date.now()}@acme.io`;
  const ip = `198.20.${counter % 250}.${(counter * 7) % 250 + 1}`;
  await page.route('**/api/auth/code', (route) => route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': ip } }));
  await page.goto('/sign-in');
  await page.getByLabel('Work email').fill(email);
  await page.getByRole('button', { name: 'Email me a code' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  const { code } = await (await page.request.get(`/api/test/last-code?email=${encodeURIComponent(email)}`)).json();
  for (let i = 0; i < 6; i++) await page.getByLabel(`Digit ${i + 1}`).fill(code[i]!);
  await expect(page).toHaveURL(/\/account$/);
}

const origin = (page: Page) => new URL(page.url()).origin;

async function saveBilling(page: Page, country: string, company = 'Acme Automation Ltd'): Promise<void> {
  const res = await page.request.put('/api/billing', {
    headers: { Origin: origin(page) },
    data: { companyName: company, billingEmail: 'ap@acme.example', country, addressLine1: '1 High Street', city: 'Town', postcode: '1000' },
  });
  expect(res.status()).toBe(200);
}

/** Saves a fixture under its own workflow id (distinct key) and file name; returns the row id. */
async function seed(page: Page, fixture: string, fileName: string, wfId: string): Promise<string> {
  const workflow = JSON.parse(await readFile(`tests/fixtures/${fixture}`, 'utf8'));
  workflow.id = wfId;
  const res = await page.request.post('/api/workflows', { headers: { Origin: origin(page) }, data: { items: [{ fileName, workflow }], source: 'upload' } });
  expect(res.status()).toBe(200);
  return ((await res.json()) as { saved: { id: string }[] }).saved[0]!.id;
}

/** Every request the page sends to the order and event APIs, with its body. */
function watch(page: Page): { method: string; path: string; body: Record<string, unknown> | null }[] {
  const seen: { method: string; path: string; body: Record<string, unknown> | null }[] = [];
  page.on('request', (r: Request) => {
    const path = new URL(r.url()).pathname;
    if (!path.startsWith('/api/orders') && path !== '/api/events') return;
    let body: Record<string, unknown> | null = null;
    try { body = r.postDataJSON(); } catch { body = null; }
    seen.push({ method: r.method(), path, body });
  });
  return seen;
}

const quotes = (seen: ReturnType<typeof watch>) => seen.filter((s) => s.path === '/api/orders/quote');

test('Order 2 fixes: board copy, server amounts, the box gates the button, one quote per change, the order is created', async ({ page }) => {
  await signedIn(page);
  await saveBilling(page, 'US');
  await seed(page, 'demo-1-before.json', 'lead-qualifier.json', 'wf-a');
  await seed(page, 'demo-2-before.json', 'support-inbox.json', 'wf-b');
  const seen = watch(page);
  await page.goto('/account');
  await page.getByRole('checkbox', { name: 'Select lead-qualifier.json' }).check();
  await page.getByRole('checkbox', { name: 'Select support-inbox.json' }).check();
  await page.getByRole('button', { name: 'Order 2 fixes · $1,380' }).click();

  const dialog = page.getByRole('dialog', { name: 'Order 2 fixes' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('We fix a copy of each workflow, test it on your past inputs, and check the saving on your invoice.')).toBeVisible();
  const lines = dialog.getByTestId('order-line');
  await expect(lines).toHaveCount(2);
  await expect(lines.nth(0)).toContainText('lead-qualifier.json · Size M');
  await expect(lines.nth(0)).toContainText('$690');
  await expect(lines.nth(0)).toContainText(/\d+ nodes · 3 cost hotspots/);
  await expect(dialog.getByText('Volume discount starts at 3 workflows')).toBeVisible();
  await expect(dialog.getByText('Total, one-time')).toBeVisible();
  await expect(dialog.getByText('ex. VAT · USD')).toBeVisible();
  await expect(dialog.getByTestId('order-total')).toHaveText('$1,380');
  await expect(dialog.getByText('What happens next')).toBeVisible();
  await expect(dialog.getByText('You pay on the next screen. Card, Apple Pay or Google Pay.')).toBeVisible();
  await expect(dialog.getByText('We ask for 10–20 past inputs for each workflow.')).toBeVisible();
  await expect(dialog.getByText('You get each fixed copy in 10 working days, then we measure the saving.')).toBeVisible();
  // No spend known: no guarantee line on either fix, the condition instead; the treatment note in small print.
  await expect(dialog.getByTestId('order-guarantee')).toHaveCount(0);
  await expect(dialog.getByTestId('order-guarantee-condition')).toHaveText([
    '90-day payback guarantee if you spend $1,000+ a month on models',
    '90-day payback guarantee if you spend $1,000+ a month on models',
  ]);
  await expect(dialog.getByTestId('order-vat')).toHaveCount(0);
  await expect(dialog.getByTestId('order-tax-note')).toHaveText('Operación no sujeta al IVA — Art. 69.Uno.1.° Ley 37/1992');
  await expect(dialog.getByText('Invoice to Acme Automation Ltd ·')).toBeVisible();
  await expect(dialog.getByRole('link', { name: 'Edit' })).toHaveAttribute('href', '/account/billing');
  await expect(dialog.getByRole('link', { name: 'Terms' })).toHaveAttribute('href', '/terms');
  await expect(dialog.getByRole('link', { name: 'Data Processing Agreement' })).toHaveAttribute('href', '/dpa');
  // One primary button, inactive until the box is ticked.
  await expect(dialog.locator('.bp')).toHaveCount(1);
  const go = dialog.getByRole('button', { name: 'Continue to payment' });
  await expect(go).toBeDisabled();

  // Opening sent one funnel event and one quote, with no price in it.
  await expect.poll(() => seen.filter((s) => s.path === '/api/events').length).toBe(1);
  expect(seen.find((s) => s.path === '/api/events')!.body).toEqual({ kind: 'order_dialog_opened' });
  expect(quotes(seen)).toHaveLength(1);
  expect(Object.keys(quotes(seen)[0]!.body!).sort()).toEqual(['currency', 'workflowIds']);

  // A stated spend is one more quote; the guarantee then shows on each M line. The same number again sends nothing.
  await dialog.getByLabel('Your monthly model spend').fill('1,200');
  await dialog.getByLabel('Your monthly model spend').press('Tab');
  await expect(dialog.getByTestId('order-guarantee')).toHaveText(['90-day payback guarantee', '90-day payback guarantee']);
  await expect(dialog.getByText('If the fix doesn’t save its price in 90 days, we refund it.')).toBeVisible();
  expect(quotes(seen)).toHaveLength(2);
  expect(quotes(seen)[1]!.body).toMatchObject({ statedMonthlySpend: 1200 });

  await dialog.getByRole('checkbox', { name: /I agree to the Terms/ }).check();
  await expect(go).toBeEnabled();
  await dialog.getByRole('checkbox', { name: /I agree to the Terms/ }).uncheck();
  await expect(go).toBeDisabled();
  await dialog.getByRole('checkbox', { name: /I agree to the Terms/ }).check();

  const created = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/orders' && r.request().method() === 'POST');
  await go.click();
  const res = await created;
  expect(res.status()).toBe(201);
  const sent = seen.find((s) => s.path === '/api/orders')!.body!;
  expect(Object.keys(sent).sort()).toEqual(['acceptTerms', 'currency', 'statedMonthlySpend', 'workflowIds']);
  await expect(page).toHaveURL(/\/account\/orders$/);
  expect(quotes(seen)).toHaveLength(2);
});

test('Spanish VAT, priced in the billing currency (EUR) while the site shows USD; Cancel closes the dialog', async ({ page }) => {
  await signedIn(page);
  await saveBilling(page, 'ES', 'Acme SL');
  const id = await seed(page, 'demo-1-before.json', 'lead-qualifier.json', 'wf-es');
  await page.goto(`/account/report?id=${id}`);
  await page.getByRole('button', { name: 'Order fix · $690' }).click();
  const dialog = page.getByRole('dialog', { name: 'Order fix' });
  await expect(dialog.getByTestId('order-line')).toContainText('€639');
  await expect(dialog.getByTestId('order-vat')).toHaveText(/VAT 21%\s*€134\.19/);
  await expect(dialog.getByText('incl. VAT · EUR')).toBeVisible();
  await expect(dialog.getByTestId('order-total')).toHaveText('€773.19');
  await expect(dialog.getByTestId('order-tax-note')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Order fix · $690' })).toBeFocused();
});

test('without billing details the dialog asks for them first', async ({ page }) => {
  await signedIn(page);
  await seed(page, 'demo-3-before.json', 'small.json', 'wf-s');
  const seen = watch(page);
  await page.goto('/account');
  await page.getByRole('checkbox', { name: 'Select small.json' }).check();
  await page.getByRole('button', { name: /^Order 1 fix/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Order fix' });
  await expect(dialog.getByText('Add your billing details first. We need them for the invoice.')).toBeVisible();
  await expect(dialog.getByRole('link', { name: 'Add billing details' })).toHaveAttribute('href', '/account/billing');
  await expect(dialog.getByRole('button', { name: 'Continue to payment' })).toHaveCount(0);
  expect(quotes(seen)).toHaveLength(0);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('the dialog prices in the billing currency (GBP) when the site switch is USD (QA19)', async ({ page }) => {
  await signedIn(page);
  await saveBilling(page, 'GB');
  await seed(page, 'demo-1-before.json', 'lead-qualifier.json', 'wf-gb');
  const seen = watch(page);
  await page.goto('/account');
  await page.getByRole('checkbox', { name: 'Select lead-qualifier.json' }).check();
  // The selection bar follows the site switch (USD); the order follows the billing details.
  await page.getByRole('button', { name: 'Order 1 fix · $690' }).click();
  const dialog = page.getByRole('dialog', { name: 'Order fix' });
  await expect(dialog.getByTestId('order-line')).toContainText('£529');
  await expect(dialog.getByText('ex. VAT · GBP')).toBeVisible();
  await expect(dialog.getByTestId('order-total')).toHaveText('£529');
  await expect(dialog.getByTestId('order-guarantee-condition')).toHaveText('90-day payback guarantee if you spend £1,000+ a month on models');
  expect(quotes(seen)).toHaveLength(1);
  expect(quotes(seen)[0]!.body).toMatchObject({ currency: 'GBP' });
});
