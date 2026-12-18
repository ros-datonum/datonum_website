import { expect, test, type Page } from '@playwright/test';

// The billing details form against the Node API bundle (playwright.portal.config.ts): real server, local Postgres, VIES answered by
// the stub (tests/portal/stubs.mjs: a number ending 000 is invalid, ending 999 makes VIES unavailable, anything else is valid).
// The billing-off state is a unit and worker test (P37): this build has every feature on.
let counter = 0;
async function signedIn(page: Page): Promise<void> {
  counter += 1;
  const email = `billing${counter}-${Date.now()}@acme.io`;
  const ip = `198.19.${counter % 250}.${(counter * 11) % 250 + 1}`;
  await page.route('**/api/auth/code', (route) => route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': ip } }));
  await page.goto('/sign-in');
  await page.getByLabel('Work email').fill(email);
  await page.getByRole('button', { name: 'Email me a code' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  const { code } = await (await page.request.get(`/api/test/last-code?email=${encodeURIComponent(email)}`)).json();
  for (let i = 0; i < 6; i++) await page.getByLabel(`Digit ${i + 1}`).fill(code[i]!);
  await expect(page).toHaveURL(/\/account$/);
}

async function fill(page: Page, v: { company?: string; vat?: string; email?: string; country: string; line1?: string; city?: string; postcode?: string }) {
  await page.getByLabel('Company name').fill(v.company ?? 'Acme Ltd');
  if (v.vat !== undefined) await page.getByLabel('VAT or tax ID').fill(v.vat);
  await page.getByLabel('Billing email').fill(v.email ?? 'ap@acme.example');
  await page.getByLabel('Country').selectOption(v.country);
  await page.getByLabel('Address', { exact: true }).fill(v.line1 ?? '1 High Street');
  await page.getByLabel('City').fill(v.city ?? 'London');
  await page.getByLabel('Postcode').fill(v.postcode ?? 'N1 1AA');
}

test('billing page: form with the board currency line, saved details, tax line, and a live update', async ({ page, playwright }) => {
  await signedIn(page);
  await page.goto('/account/billing');
  await expect(page.getByRole('heading', { name: 'Invoices and billing', level: 1 })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'No invoices yet' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Billing details' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Add billing details' })).toHaveAttribute('href', '#billing-details');

  await expect(page.getByRole('button', { name: 'Save details' })).toBeDisabled();
  // Countries we do not sell to are not offered.
  for (const c of ['RU', 'BY', 'IR', 'KP', 'SY', 'CU']) await expect(page.locator(`#f-country option[value="${c}"]`)).toHaveCount(0);
  await expect(page.locator('#f-country option[value="UA"]')).toHaveCount(1);
  await fill(page, { country: 'GB' });
  await expect(page.getByText('Currency: GBP, set from your country')).toBeVisible();
  await page.getByLabel('Country').selectOption('DE');
  await expect(page.getByText('Currency: EUR, set from your country')).toBeVisible();
  await page.getByLabel('Country').selectOption('GB');
  await page.getByRole('button', { name: 'Save details' }).click();
  await expect(page.getByText('Saved.')).toBeVisible();
  await expect(page.getByText('No Spanish VAT on your invoices.', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Company name')).toHaveValue('Acme Ltd');
  await expect(page.getByRole('button', { name: 'Save details' })).toBeDisabled();

  // A reload shows the saved details.
  await page.reload();
  await expect(page.getByLabel('Company name')).toHaveValue('Acme Ltd');
  await expect(page.getByLabel('Country')).toHaveValue('GB');
  await expect(page.getByText('Currency: GBP, set from your country')).toBeVisible();

  // A save from a second request context reaches the open page through the stream, without a reload.
  const origin = new URL(page.url()).origin;
  const other = await playwright.request.newContext({ baseURL: origin, storageState: await page.context().storageState(), extraHTTPHeaders: { Origin: origin } });
  const res = await other.put('/api/billing', { data: { companyName: 'Renamed Ltd', billingEmail: 'ap@acme.example', country: 'GB', addressLine1: '1 High Street', city: 'London', postcode: 'N1 1AA' } });
  expect(res.status()).toBe(200);
  await other.dispose();
  await expect(page.getByLabel('Company name')).toHaveValue('Renamed Ltd');
});

test('VAT: a valid EU number is reverse charge, an invalid one is 21%, an unreachable VIES says so', async ({ page }) => {
  await signedIn(page);
  await page.goto('/account/billing');
  await fill(page, { country: 'DE', vat: 'DE 123.456-789', city: 'Berlin', postcode: '10115' });
  await page.getByRole('button', { name: 'Save details' }).click();
  await expect(page.getByText('No Spanish VAT on your invoices. Your VAT number is valid in VIES.')).toBeVisible();
  await expect(page.getByLabel('VAT or tax ID')).toHaveValue('DE123456789');

  await page.getByLabel('VAT or tax ID').fill('DE123456000');
  await page.getByRole('button', { name: 'Save details' }).click();
  await expect(page.getByText(/doesn’t list that VAT number, so 21% Spanish VAT applies/)).toBeVisible();

  await page.getByLabel('VAT or tax ID').fill('DE123456999');
  await page.getByRole('button', { name: 'Save details' }).click();
  await expect(page.getByText('We couldn’t check your VAT number just now. We’ll try again over the next day, or you can save again to check now.')).toBeVisible();
});

test('a missing company name is refused with a message and focus on the field', async ({ page }) => {
  await signedIn(page);
  await page.goto('/account/billing');
  await fill(page, { country: 'US', company: 'x' });
  await page.getByLabel('Company name').fill('   ');
  await page.getByRole('button', { name: 'Save details' }).click();
  await expect(page.getByText('Add your company name.')).toBeVisible();
  await expect(page.getByLabel('Company name')).toBeFocused();
  await expect(page.getByLabel('Company name')).toHaveAttribute('aria-invalid', 'true');
});

test('a row saved with a country we no longer sell to shows the placeholder, never the first country, and needs a real pick', async ({ page }) => {
  await signedIn(page);
  await page.goto('/account/billing');
  await fill(page, { country: 'GB' });
  await page.getByRole('button', { name: 'Save details' }).click();
  await expect(page.getByText('Saved.')).toBeVisible();
  // A row from before the change: the API returns it with country RU (the API no longer accepts RU on a save).
  await page.route('**/api/billing', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    return route.fulfill({ response: res, json: { ...(await res.json()), country: 'RU' } });
  });
  const puts: string[] = [];
  page.on('request', (r) => { if (r.url().endsWith('/api/billing') && r.method() === 'PUT') puts.push(r.postData() ?? ''); });
  await page.reload();
  const country = page.getByLabel('Country');
  await expect(page.getByLabel('Company name')).toHaveValue('Acme Ltd');
  await expect(country).toHaveValue('');
  expect(await country.evaluate((el: HTMLSelectElement) => el.selectedIndex)).toBe(0);
  await expect(page.getByText('We can’t take orders from this country.')).toBeVisible();
  await expect(country).toHaveAttribute('aria-describedby', 'h-country h-currency');
  await expect(country).toHaveAccessibleDescription(/We can’t take orders from this country\./);
  await expect(page.getByText(/^Currency:/)).toHaveCount(0);
  // Nothing changed yet: Save stays off. Another edit enables it, but without a country the save is refused here.
  await expect(page.getByRole('button', { name: 'Save details' })).toBeDisabled();
  await page.getByLabel('City').fill('Leeds');
  await page.getByRole('button', { name: 'Save details' }).click();
  await expect(page.getByText('Pick your country from the list.')).toBeVisible();
  await expect(country).toBeFocused();
  expect(puts).toEqual([]);
  await country.selectOption('GB');
  await expect(page.getByText('We can’t take orders from this country.')).toBeHidden();
  // M-7: the hidden note leaves the select's description.
  await expect(country).toHaveAttribute('aria-describedby', 'h-currency');
  await expect(country).not.toHaveAccessibleDescription(/take orders/);
  await page.getByRole('button', { name: 'Save details' }).click();
  await expect(page.getByText('Saved.')).toBeVisible();
  expect(JSON.parse(puts[0]!)).toMatchObject({ country: 'GB', city: 'Leeds' });
});

test('the form fits a phone screen', async ({ page }) => {
  await signedIn(page);
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto('/account/billing');
  await expect(page.getByRole('heading', { name: 'Billing details' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
