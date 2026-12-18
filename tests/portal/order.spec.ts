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

/** The stub server's stand-in for the Stripe-hosted checkout page (tests/portal/stubs.mjs). */
const STRIPE_PAGE = /\/stripe\/pay\/cs_test_/;

/** Task 8 (P15, QA28): an order with an S or M line that carries the guarantee gets the optional spend-proof step; go on. */
async function pastProof(dialog: ReturnType<Page['getByRole']>): Promise<void> {
  await expect(dialog.getByTestId('proof-step')).toBeVisible();
  await dialog.getByRole('button', { name: 'Continue to payment' }).click();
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
  expect(Object.keys(sent).sort()).toEqual(['acceptTerms', 'currency', 'statedMonthlySpend', 'termsVersion', 'workflowIds']);
  // F-r2: the Terms version of the build (no terms-changing Save in this run).
  expect(sent.termsVersion).toBe(0);
  await pastProof(dialog);
  // Task 6: then one checkout request (no body fields, no price) and off to the Stripe page (the stub's stand-in).
  await expect(page).toHaveURL(STRIPE_PAGE);
  const pay = seen.filter((s) => s.path.endsWith('/checkout'));
  expect(pay).toHaveLength(1);
  expect(pay[0]).toMatchObject({ method: 'POST', body: {} });
  expect(pay[0]!.path).toMatch(/^\/api\/orders\/[A-Za-z0-9_-]+\/checkout$/);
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

test('the Terms changed since the page was built (409 terms_changed): the dialog says to reload, no checkout', async ({ page }) => {
  await signedIn(page);
  await saveBilling(page, 'US');
  const id = await seed(page, 'demo-1-before.json', 'lead-qualifier.json', 'wf-terms');
  const seen = watch(page);
  // The server's answer when a Save changed the Terms after this build (worker tests cover the server side).
  await page.route('**/api/orders', (route) => (route.request().method() === 'POST'
    ? route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'terms_changed' }) })
    : route.continue()));
  await page.goto(`/account/report?id=${id}`);
  await page.getByRole('button', { name: /^Order fix/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Order fix' });
  await expect(dialog.getByTestId('order-line')).toBeVisible();
  await dialog.getByRole('checkbox', { name: /I agree to the Terms/ }).check();
  await dialog.getByRole('button', { name: 'Continue to payment' }).click();
  await expect(dialog.getByRole('alert')).toContainText('Our terms changed a moment ago. Reload the page to see them, then place your order again.');
  expect(seen.filter((s) => /\/checkout$/.test(s.path))).toHaveLength(0);
  await expect(page).not.toHaveURL(STRIPE_PAGE);
});

test('a billing country we do not sell to (400 country_not_served): the message, and no Try again', async ({ page }) => {
  await signedIn(page);
  await saveBilling(page, 'US');
  const id = await seed(page, 'demo-1-before.json', 'lead-qualifier.json', 'wf-blocked');
  const seen = watch(page);
  // The server's answer for a row saved with a blocked country before the change (worker tests cover the server side).
  await page.route('**/api/orders/quote', (route) => route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'country_not_served' }) }));
  await page.goto(`/account/report?id=${id}`);
  await page.getByRole('button', { name: /^Order fix/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Order fix' });
  await expect(dialog.getByRole('alert')).toHaveText(/^We can.t take orders from this country\.$/);
  await expect(dialog.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Continue to payment' })).toHaveCount(0);
  expect(quotes(seen)).toHaveLength(1);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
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

/** Opens the dialog for one M workflow on a US account and returns it. */
async function openOne(page: Page): Promise<ReturnType<Page['getByRole']>> {
  await signedIn(page);
  await saveBilling(page, 'US');
  await seed(page, 'demo-2-before.json', 'support-inbox.json', 'wf-one');
  await page.goto('/account');
  await page.getByRole('checkbox', { name: 'Select support-inbox.json' }).check();
  await page.getByRole('button', { name: 'Order 1 fix · $690' }).click();
  const dialog = page.getByRole('dialog', { name: 'Order fix' });
  await expect(dialog.getByTestId('order-total')).toHaveText('$690');
  return dialog;
}

test('type a spend, then click Continue directly: the order is created once the new quote is shown, with that spend (QA22)', async ({ page }) => {
  const log: string[] = [];
  page.on('request', (r) => {
    if (new URL(r.url()).pathname === '/api/orders' && r.method() === 'POST') log.push(`create ${r.postData()}`);
  });
  // Logged when the response arrives (in order); the bodies are read afterwards.
  const bodies: Promise<{ lines: { guarantee: { offered: boolean; basis: string | null } }[] }>[] = [];
  page.on('response', (r) => {
    if (new URL(r.url()).pathname !== '/api/orders/quote') return;
    log.push(`quote ${bodies.length}`);
    bodies.push(r.json());
  });
  const dialog = await openOne(page);
  await dialog.getByRole('checkbox', { name: /I agree to the Terms/ }).check();
  await dialog.getByLabel('Your monthly model spend').fill('1,200');
  const created = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/orders' && r.request().method() === 'POST');
  // No Tab: the press on Continue itself commits the field.
  await dialog.getByRole('button', { name: 'Continue to payment' }).click();
  expect((await created).status()).toBe(201);
  await pastProof(dialog);
  await expect(page).toHaveURL(STRIPE_PAGE);
  // The new quote (guarantee offered on the stated spend) arrived, and was shown, before the order was created with that spend.
  expect(log).toHaveLength(3);
  expect(log[0]).toBe('quote 0');
  expect(log[1]).toBe('quote 1');
  expect(log[2]).toMatch(/^create /);
  const [first, second] = await Promise.all(bodies);
  expect(first!.lines[0]!.guarantee).toMatchObject({ offered: false, basis: null });
  expect(second!.lines[0]!.guarantee).toMatchObject({ offered: true, basis: 'stated' });
  expect(JSON.parse(log[2]!.slice(7))).toMatchObject({ statedMonthlySpend: 1200, acceptTerms: true });
});

test('Tab out of the spend field: focus moves to the next control, not ×; the field stays editable; over the cap is a field error (QA22)', async ({ page }) => {
  const dialog = await openOne(page);
  const seen = watch(page);
  const field = dialog.getByLabel('Your monthly model spend');
  await field.fill('1,200');
  await field.press('Tab');
  const agree = dialog.getByRole('checkbox', { name: /I agree to the Terms/ });
  await expect(agree).toBeFocused();
  await expect(dialog.getByTestId('order-guarantee')).toHaveText('90-day payback guarantee');
  // Still focused after the new quote is drawn, and the field is still there to correct a typo.
  await expect(agree).toBeFocused();
  await expect(dialog.getByRole('button', { name: 'Close' })).not.toBeFocused();
  await expect(field).toBeVisible();
  await expect(field).toHaveValue('1,200');
  expect(quotes(seen)).toHaveLength(1);

  await field.fill('10,000,001');
  await field.press('Tab');
  await expect(dialog.getByText('Enter an amount, like 1,200.')).toBeVisible();
  await expect(field).toHaveAttribute('aria-invalid', 'true');
  await expect(agree).toBeFocused();
  expect(quotes(seen)).toHaveLength(1);
  await agree.check();
  await expect(dialog.getByRole('button', { name: 'Continue to payment' })).toBeDisabled();
});

/** Holds the n-th quote request from now on until the returned function is called. */
async function holdQuote(page: Page, n: number): Promise<() => void> {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let count = 0;
  await page.route('**/api/orders/quote', async (route) => {
    count += 1;
    if (count === n) await gate;
    await route.continue();
  });
  return release;
}

test('Escape while a remembered Continue press waits for its quote: no order is created (Task 5 review, carried into Task 6)', async ({ page }) => {
  const dialog = await openOne(page);
  // The dialog has already sent its first quote: the next one (the new figure) is held.
  const release = await holdQuote(page, 1);
  const creates: string[] = [];
  page.on('request', (r) => {
    if (new URL(r.url()).pathname === '/api/orders' && r.method() === 'POST') creates.push(r.url());
  });
  await dialog.getByRole('checkbox', { name: /I agree to the Terms/ }).check();
  await dialog.getByLabel('Your monthly model spend').fill('1,200');
  // The press commits the field (a new quote, held here) and is remembered.
  await dialog.getByRole('button', { name: 'Continue to payment' }).click();
  // The refresh requote is announced in the status region.
  await expect(dialog.locator('[data-o-status]')).toHaveText('Pricing your order.');
  await expect(dialog.getByRole('button', { name: 'Continue to payment' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  const answered = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/orders/quote');
  release();
  await answered;
  // Give a late create every chance to happen: none does, and the page stays.
  await page.waitForTimeout(500);
  expect(creates).toEqual([]);
  await expect(page).toHaveURL(/\/account$/);
});

test('Enter in the spend field after a new figure: the order is created once that quote is shown, then Stripe opens', async ({ page }) => {
  const dialog = await openOne(page);
  const seen = watch(page);
  await dialog.getByRole('checkbox', { name: /I agree to the Terms/ }).check();
  const field = dialog.getByLabel('Your monthly model spend');
  await field.fill('1,200');
  await field.press('Enter');
  await pastProof(dialog);
  await expect(page).toHaveURL(STRIPE_PAGE);
  const order = seen.filter((s) => s.path === '/api/orders' || s.path === '/api/orders/quote' || s.path.endsWith('/checkout'));
  expect(order.map((s) => s.path.replace(/\/api\/orders\/[^/]+\/checkout/, 'checkout'))).toEqual(['/api/orders/quote', '/api/orders', 'checkout']);
  expect(order[0]!.body).toMatchObject({ statedMonthlySpend: 1200 });
  expect(order[1]!.body).toMatchObject({ statedMonthlySpend: 1200, acceptTerms: true });
});

test('the payment page cannot be opened: the order is kept and Try again asks only for the payment page', async ({ page }) => {
  const dialog = await openOne(page);
  const seen = watch(page);
  let failed = false;
  await page.route('**/api/orders/*/checkout', async (route) => {
    if (!failed) {
      failed = true;
      return route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'stripe_unavailable' }) });
    }
    await route.continue();
  });
  await dialog.getByRole('checkbox', { name: /I agree to the Terms/ }).check();
  await dialog.getByRole('button', { name: 'Continue to payment' }).click();
  await expect(dialog.getByRole('alert')).toContainText('We couldn’t open the payment page just now. Try again in a minute.');
  await dialog.getByRole('button', { name: 'Try again' }).click();
  await expect(page).toHaveURL(STRIPE_PAGE);
  expect(seen.filter((s) => s.path === '/api/orders')).toHaveLength(1);
  expect(seen.filter((s) => s.path.endsWith('/checkout'))).toHaveLength(2);
});

test('already paid when the dialog asks for the payment page: it says so and links to the order, no "Try again"', async ({ page }) => {
  const dialog = await openOne(page);
  await page.route('**/api/orders/*/checkout', (route) => route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'already_paid' }) }));
  await dialog.getByRole('checkbox', { name: /I agree to the Terms/ }).check();
  await dialog.getByRole('button', { name: 'Continue to payment' }).click();
  await expect(dialog.getByText('This order is already paid.')).toBeVisible();
  await expect(dialog.getByRole('link', { name: 'See the order' })).toHaveAttribute('href', /^\/account\/orders#order-[A-Za-z0-9_-]+$/);
  await expect(dialog.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  await expect(dialog.locator('.bp')).toHaveCount(1);
});
