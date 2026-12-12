import { expect, test, type Page } from '@playwright/test';

// The Profile page against the Node API bundle (playwright.portal.config.ts): real server, local Postgres, in-memory mailer.
let counter = 0;
const unique = () => {
  counter += 1;
  return { email: `profile${counter}-${Date.now()}@acme.io`, ip: `198.18.${counter % 250}.${(counter * 7) % 250 + 1}` };
};
const digit = (page: Page, n: number) => page.getByLabel(`Digit ${n}`);
const noSideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

/** A fresh account signed in on `page`, then the Profile page open. */
async function onProfile(page: Page): Promise<{ email: string; ip: string }> {
  const { email, ip } = unique();
  const pin = (route: import('@playwright/test').Route) => route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': ip } });
  await page.route('**/api/auth/code', pin);
  await page.route('**/api/me/email', pin);
  await page.goto('/sign-in');
  await page.getByLabel('Work email').fill(email);
  await page.getByRole('button', { name: 'Email me a code' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  const { code } = await (await page.request.get(`/api/test/last-code?email=${encodeURIComponent(email)}`)).json();
  for (let i = 0; i < 6; i++) await digit(page, i + 1).fill(code[i]!);
  await expect(page).toHaveURL(/\/account$/);
  await page.getByRole('link', { name: 'Profile' }).first().click();
  await expect(page).toHaveURL(/\/account\/profile$/);
  await expect(page.getByRole('heading', { name: 'Your details' })).toBeVisible();
  return { email, ip };
}

test('shows the board copy, noindex, and Order updates as always on', async ({ page }) => {
  const { email } = await onProfile(page);
  await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', 'noindex');
  await expect(page.getByRole('heading', { name: 'Profile', level: 1 })).toBeVisible();
  await expect(page.getByText('Your details, how you sign in, and which emails you get.')).toBeVisible();
  for (const h of ['Your details', 'Emails we send you', 'Sign-in methods', 'Where you’re signed in', 'Delete account']) {
    await expect(page.getByRole('heading', { name: h })).toBeVisible();
  }
  await expect(page.getByLabel('Email', { exact: true })).toHaveValue(email);
  await expect(page.getByText('To change it, we send a code to the new address.')).toBeVisible();
  await expect(page.getByText('When an order changes status or needs something from you. Always on.')).toBeVisible();
  const order = page.getByLabel(/Order updates/);
  await expect(order).toBeChecked();
  await expect(order).toBeDisabled();
  await expect(page.getByLabel(/Measurement results/)).toBeChecked();
  await expect(page.getByLabel(/Product updates/)).not.toBeChecked();
  await expect(page.getByText('A code sent to your email always works. Add Google or Microsoft for one-click sign-in.')).toBeVisible();
  await expect(page.getByText('Not connected')).toHaveCount(2);
  await expect(page.getByRole('link', { name: 'Connect Google' })).toHaveAttribute('href', '/api/auth/google/start?link=1&return=%2Faccount%2Fprofile');
  await expect(page.getByText('A sign-in lasts 30 days on each device.')).toBeVisible();
  await expect(page.getByText('this device')).toBeVisible();
  // n8n is on in this build (the off text is a unit test, P12).
  await expect(page.getByText('Removes your scans, reports and n8n connection. Invoices stay on file, as tax law requires.')).toBeVisible();
});

test('details save, discard, persist and update the shell chip; the switches save at once', async ({ page }) => {
  await onProfile(page);
  const save = page.getByRole('button', { name: 'Save' });
  const discard = page.getByRole('button', { name: 'Discard' });
  await expect(save).toBeDisabled();
  await page.getByLabel('Name').fill('Ros Example');
  await expect(save).toBeEnabled();
  await page.getByLabel('Name').fill('');
  await expect(save).toBeDisabled();
  await page.getByLabel('Company').fill('Throwaway');
  await discard.click();
  await expect(page.getByLabel('Company')).toHaveValue('');
  await page.getByLabel('Name').fill('Ros Example');
  await page.getByLabel('Company').fill('Acme Automation');
  await save.click();
  await expect(page.getByRole('status')).toHaveText('Saved.');
  await expect(page.locator('[data-company]')).toHaveText('Acme Automation');
  await expect(save).toBeDisabled();
  await page.getByLabel(/Product updates/).check();
  await page.getByLabel(/Measurement results/).uncheck();
  await expect(page.getByRole('status')).toHaveText('Saved.');
  await page.reload();
  await expect(page.getByLabel('Name')).toHaveValue('Ros Example');
  await expect(page.getByLabel('Company')).toHaveValue('Acme Automation');
  await expect(page.getByLabel(/Product updates/)).toBeChecked();
  await expect(page.getByLabel(/Measurement results/)).not.toBeChecked();
});

test('changing the email: code to the new address, wrong code, then confirmed', async ({ page }) => {
  const { email } = await onProfile(page);
  const next = `new-${email}`;
  await page.getByRole('button', { name: 'Change' }).click();
  await expect(page.getByLabel('New email')).toBeFocused();
  await page.getByLabel('New email').fill('nope');
  await page.getByRole('button', { name: 'Send code' }).click();
  await expect(page.getByRole('alert')).toHaveText('Enter a valid email address.');
  await page.getByLabel('New email').fill(next);
  await page.keyboard.press('Enter');
  await expect(page.getByText(`We sent a code to ${next}.`)).toBeVisible();
  await expect(digit(page, 1)).toBeFocused();
  for (let i = 0; i < 6; i++) await digit(page, i + 1).fill('0');
  await expect(page.getByRole('alert')).toHaveText('That code doesn’t match. Check the last email we sent.');
  const { code } = await (await page.request.get(`/api/test/last-code?email=${encodeURIComponent(next)}`)).json();
  for (let i = 0; i < 6; i++) await digit(page, i + 1).fill(code[i]!);
  await expect(page.getByRole('status')).toHaveText(`Email changed to ${next}.`);
  await expect(page.getByLabel('Email', { exact: true })).toHaveValue(next);
  await expect(page.locator('[data-who]')).toHaveText(next);
  await page.reload();
  await expect(page.getByLabel('Email', { exact: true })).toHaveValue(next);
});

test('an address that already has an account is refused, and Escape closes the change box', async ({ page, browser }) => {
  const other = await browser.newPage();
  const taken = await onProfile(other);
  await other.close();
  await onProfile(page);
  // The lookup shares the code rate limits (the other account signed in seconds ago), so answer 409 here; the API tests cover the real route.
  await page.route('**/api/me/email', (route) => route.fulfill({ status: 409, json: { error: 'email_in_use' } }));
  await page.getByRole('button', { name: 'Change' }).click();
  await page.getByLabel('New email').fill(taken.email);
  await page.getByRole('button', { name: 'Send code' }).click();
  await expect(page.getByRole('alert')).toHaveText('That email already has a Datonum account.');
  await page.keyboard.press('Escape');
  await expect(page.getByLabel('New email')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Change' })).toBeFocused();
});

test('a provider link error from the callback is shown once', async ({ page }) => {
  await onProfile(page);
  await page.goto('/account/profile?error=identity_in_use');
  await expect(page.getByRole('status')).toHaveText('That account is already linked to another Datonum account.');
  await expect(page).toHaveURL(/\/account\/profile$/);
});

test('Where you’re signed in lists this device; Sign out of all devices ends the session', async ({ page }) => {
  await onProfile(page);
  await expect(page.locator('li.line', { hasText: 'this device' })).toHaveCount(1);
  await expect(page.locator('li.line', { hasText: 'Chrome' })).toBeVisible();
  const html = await page.content();
  expect(html).not.toMatch(/dn_session/);
  await page.getByRole('button', { name: 'Sign out of all devices' }).click();
  await expect(page).toHaveURL(/\/$/);
  await page.goto('/account/profile');
  await expect(page).toHaveURL(/\/sign-in\?return=%2Faccount%2Fprofile$/);
});

test('Delete account asks first, says what goes, and deletes after confirming', async ({ page }) => {
  const { email } = await onProfile(page);
  const del = page.getByRole('button', { name: 'Delete account' });
  await del.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Delete your account?' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('This can’t be undone.');
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(del).toBeFocused();
  await page.reload();
  await expect(page.getByLabel('Email', { exact: true })).toHaveValue(email);

  await page.getByRole('button', { name: 'Delete account' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Delete account' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete account' }).click();
  await expect(page).toHaveURL(/\/$/);
  await page.goto('/account');
  await expect(page).toHaveURL(/\/sign-in\?return=%2Faccount$/);
});

test('Delete account: an order in progress says so; a claim window shows the warning and the next click confirms it (R17)', async ({ page }) => {
  await onProfile(page);
  const bodies: (string | null)[] = [];
  let answer: 'active_order' | 'claim_window_open' | 'pass' = 'active_order';
  await page.route('**/api/me', async (route) => {
    if (route.request().method() !== 'DELETE') return route.continue();
    bodies.push(route.request().postData());
    if (answer === 'pass') return route.continue();
    return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: answer }) });
  });
  await page.getByRole('button', { name: 'Delete account' }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete your account?' });
  await dialog.getByRole('button', { name: 'Delete account' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('You have an order in progress, so we can’t delete your account yet. You can delete it once the order is done.');
  await expect(dialog.getByText('You can still claim the payback guarantee')).toBeHidden();

  answer = 'claim_window_open';
  await dialog.getByRole('button', { name: 'Delete account' }).click();
  await expect(dialog.getByText('You can still claim the payback guarantee on an order. If you delete your account now, you give up that right.')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await expect(page).toHaveURL(/\/account\/profile/);
  answer = 'pass';
  await dialog.getByRole('button', { name: 'Delete account' }).click();
  await expect(page).toHaveURL(/\/$/);
  expect(bodies).toEqual([null, null, JSON.stringify({ forfeitClaim: true })]);
});

const variants = [
  { name: 'light desktop', theme: 'light', viewport: { width: 1280, height: 900 } },
  { name: 'dark desktop', theme: 'dark', viewport: { width: 1280, height: 900 } },
  { name: 'light 390px', theme: 'light', viewport: { width: 390, height: 844 } },
  { name: 'dark 390px', theme: 'dark', viewport: { width: 390, height: 844 } },
] as const;

for (const v of variants) {
  test.describe(v.name, () => {
    test.use({ viewport: v.viewport });
    test('profile, email change and delete dialog fit the screen', async ({ page }) => {
      await page.addInitScript((t) => localStorage.setItem('theme', t), v.theme);
      await onProfile(page);
      await expect(page.locator('html')).toHaveClass(new RegExp(`t-${v.theme}`));
      await expect(page.getByRole('link', { name: 'Profile' }).first()).toHaveAttribute('aria-current', 'page');
      expect(await noSideways(page)).toBe(true);
      const slug = v.name.replace(/ /g, '-');
      await page.screenshot({ path: `test-results/profile-${slug}.png`, fullPage: true });
      await page.getByRole('button', { name: 'Change' }).click();
      await page.getByLabel('New email').fill(`to-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`);
      await page.getByRole('button', { name: 'Send code' }).click();
      await expect(digit(page, 1)).toBeVisible();
      expect(await noSideways(page)).toBe(true);
      await page.screenshot({ path: `test-results/profile-code-${slug}.png`, fullPage: true });
      await page.getByRole('button', { name: 'Delete account' }).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      expect(await noSideways(page)).toBe(true);
      await page.screenshot({ path: `test-results/profile-dialog-${slug}.png` });
    });
  });
}

test('keyboard: every control on the page is reachable by Tab', async ({ page }) => {
  await onProfile(page);
  const names: string[] = [];
  await page.locator('[data-prof]').focus();
  for (let i = 0; i < 16; i++) {
    await page.keyboard.press('Tab');
    names.push(await page.evaluate(() => { const e = document.activeElement as HTMLElement; return (e.getAttribute('aria-label') || e.textContent || e.getAttribute('name') || e.id || '').trim().slice(0, 40); }));
  }
  for (const n of ['Change', 'Disconnect', 'Connect Google', 'Connect Microsoft', 'Sign out of all devices', 'Delete account']) {
    if (n === 'Disconnect') continue;
    expect(names.join('|')).toContain(n);
  }
});

test('disconnecting a provider that was already disconnected elsewhere refreshes the list without an error', async ({ page }) => {
  await onProfile(page);
  let calls = 0;
  await page.route('**/api/me', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    calls += 1;
    // The first load still shows Google as linked; after the refresh the server says it is gone.
    if (calls === 1) body.identities = [{ provider: 'google', email: 'ros@acme.io' }];
    await route.fulfill({ response: res, json: body });
  });
  await page.route('**/api/me/identities/google', (route) => route.fulfill({ status: 404, json: { error: 'not_linked' } }));
  await page.reload();
  await expect(page.getByText('Connected as ros@acme.io')).toBeVisible();
  await page.getByRole('button', { name: 'Disconnect Google' }).click();
  await expect(page.getByRole('link', { name: 'Connect Google' })).toBeVisible();
  await expect(page.getByText('Connected as ros@acme.io')).toHaveCount(0);
  await expect(page.getByRole('status')).toBeHidden();
  await expect(page.getByText(/couldn’t disconnect/)).toHaveCount(0);
});
