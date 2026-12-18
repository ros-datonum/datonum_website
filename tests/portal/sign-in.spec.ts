import { expect, test, type Page } from '@playwright/test';

// Runs against the Node API bundle (playwright.portal.config.ts): the real server, local Postgres and the in-memory mailer.

let counter = 0;
const unique = () => {
  counter += 1;
  return { email: `person${counter}-${Date.now()}@acme.io`, ip: `203.0.113.${(counter % 250) + 1}` };
};

/** Each test is its own "visitor": a distinct network address, so the per-network rate limit never couples tests. */
async function asVisitor(page: Page, ip: string) {
  await page.route('**/api/auth/code', (route) => route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': ip } }));
}

async function lastCode(page: Page, email: string): Promise<string> {
  const res = await page.request.get(`/api/test/last-code?email=${encodeURIComponent(email)}`);
  expect(res.status()).toBe(200);
  return (await res.json()).code;
}

const emailInput = (page: Page) => page.getByLabel('Work email');
const digit = (page: Page, n: number) => page.getByLabel(`Digit ${n}`);

async function requestCodeFor(page: Page, email: string) {
  await emailInput(page).fill(email);
  await page.getByRole('button', { name: 'Email me a code' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
}

const variants = [
  { name: 'light desktop', theme: 'light', viewport: { width: 1280, height: 800 } },
  { name: 'dark desktop', theme: 'dark', viewport: { width: 1280, height: 800 } },
  { name: 'light 390px', theme: 'light', viewport: { width: 390, height: 844 } },
  { name: 'dark 390px', theme: 'dark', viewport: { width: 390, height: 844 } },
] as const;

for (const v of variants) {
  test.describe(v.name, () => {
    test.use({ viewport: v.viewport });
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((t) => localStorage.setItem('theme', t), v.theme);
    });

    test('sign in by code lands on /account, then the header shows the account link', async ({ page }) => {
      const { email, ip } = unique();
      await asVisitor(page, ip);
      await page.goto('/sign-in');
      await expect(page.getByRole('heading', { name: 'Sign in to Datonum' })).toBeVisible();
      await expect(page.getByText('Your scans, reports and orders.')).toBeVisible();
      await requestCodeFor(page, email);
      await expect(page.getByText(`We sent a 6-digit code to ${email}. It works for 10 minutes.`)).toBeVisible();
      await expect(page.getByText(/resend in 0:(2\d|30)/)).toBeVisible();

      const code = await lastCode(page, email);
      for (let i = 0; i < 6; i++) await digit(page, i + 1).fill(code[i]!);
      // The sixth digit submits by itself.
      await expect(page).toHaveURL(/\/account$/);
      await expect(page.getByText(email)).toBeVisible();
      // No sideways scroll at this width.
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      // The portal has its own shell; the site header on the home page shows the account link.
      await page.goto('/');
      if (v.viewport.width < 900) await page.getByRole('button', { name: 'Menu' }).click();
      await expect(page.locator('[data-auth-link]:visible')).toHaveText('Account');
      await expect(page.locator('[data-auth-link]:visible')).toHaveAttribute('href', '/account');

      await page.goto('/account');
      await page.getByRole('button', { name: 'Sign out' }).click();
      await expect(page).toHaveURL(/\/$/);
      await page.goto('/sign-in');
      await expect(emailInput(page)).toBeVisible();
    });

    test('a wrong code shows the board message; a new code works', async ({ page }) => {
      const { email, ip } = unique();
      await asVisitor(page, ip);
      await page.goto('/sign-in');
      await requestCodeFor(page, email);
      const code = await lastCode(page, email);
      const wrong = code === '000000' ? '111111' : '000000';
      await digit(page, 1).click();
      await page.keyboard.type(wrong);
      await expect(page.getByRole('alert')).toHaveText('That code doesn’t match. Check the last email we sent, or get a new code.');
      await expect(digit(page, 1)).toHaveAttribute('aria-invalid', 'true');
      await expect(page.getByText(`We sent a 6-digit code to ${email}.`, { exact: true })).toBeVisible();
      await expect(page).toHaveURL(/\/sign-in/);

      // The 30 second window may still be open: the API then answers 429 and the page shows a countdown, not a crash.
      await page.getByRole('button', { name: 'Send a new code' }).click();
      // The alert says the sentence once; the countdown ticks beside it, outside the live region (review M-3).
      await expect(page.getByRole('alert')).toHaveText('Too many codes requested.');
      await expect(page.locator('[data-code-err]')).toContainText(/Too many codes requested\. Try again in 0:\d\d\./);
    });
  });
}

test('after a wrong code the row is empty: the right code typed digit by digit costs one more verify request', async ({ page }) => {
  const { email, ip } = unique();
  await asVisitor(page, ip);
  let verifies = 0;
  page.on('request', (r) => { if (r.url().endsWith('/api/auth/verify')) verifies += 1; });
  await page.goto('/sign-in');
  await requestCodeFor(page, email);
  const code = await lastCode(page, email);
  const wrong = code === '000000' ? '111111' : '000000';
  await digit(page, 1).click();
  await page.keyboard.type(wrong);
  await expect(page.getByRole('alert')).toContainText('That code doesn’t match');
  for (let i = 1; i <= 6; i++) await expect(digit(page, i)).toHaveValue('');
  await expect(digit(page, 1)).toBeFocused();
  // "Send a new code" is a clickable link in this state, with the board's link font (token family, 600).
  const font = await page.getByRole('button', { name: 'Send a new code' }).evaluate((el) => {
    const c = getComputedStyle(el);
    return { family: c.fontFamily, weight: c.fontWeight, rootFamily: getComputedStyle(document.body).fontFamily };
  });
  expect(font.family).toBe(font.rootFamily);
  expect(font.weight).toBe('600');
  for (const ch of code) await page.keyboard.type(ch);
  await expect(page).toHaveURL(/\/account$/);
  expect(verifies).toBe(2);
});

test('digits typed before "Use a different email" are gone when the next code is requested', async ({ page }) => {
  const a = unique();
  const b = unique();
  await asVisitor(page, a.ip);
  await page.goto('/sign-in');
  await requestCodeFor(page, a.email);
  await digit(page, 1).click();
  await page.keyboard.type('12345');
  await page.getByRole('button', { name: 'Use a different email' }).click();
  await requestCodeFor(page, b.email);
  for (let i = 1; i <= 6; i++) await expect(digit(page, i)).toHaveValue('');
  await expect(digit(page, 1)).toBeFocused();
  // One more digit must not submit anything.
  let verifies = 0;
  page.on('request', (r) => { if (r.url().endsWith('/api/auth/verify')) verifies += 1; });
  await page.keyboard.type('9');
  await page.waitForTimeout(300);
  expect(verifies).toBe(0);
});

test('a resend empties the row too', async ({ page }) => {
  const { email, ip } = unique();
  await asVisitor(page, ip);
  let calls = 0;
  // The first request is real but reports a 1 second wait; the resend is answered locally (the server's real 30 s window would refuse it).
  await page.route('**/api/auth/code', async (route) => {
    calls += 1;
    if (calls === 1) {
      const real = await route.fetch({ headers: { ...route.request().headers(), 'cf-connecting-ip': ip } });
      await route.fulfill({ response: real, json: { resendAfter: 1 } });
    } else {
      await route.fulfill({ status: 202, json: { resendAfter: 30 } });
    }
  });
  await page.goto('/sign-in');
  await requestCodeFor(page, email);
  await digit(page, 1).click();
  await page.keyboard.type('123');
  await page.getByRole('button', { name: 'send a new code' }).click();
  await expect(page.getByText(/resend in 0:/)).toBeVisible();
  for (let i = 1; i <= 6; i++) await expect(digit(page, i)).toHaveValue('');
  await expect(digit(page, 1)).toBeFocused();
});

test('return to where you were: /account?probe=1 signed out -> /sign-in?return=… -> back after the code', async ({ page }) => {
  const { email, ip } = unique();
  await asVisitor(page, ip);
  await page.goto('/account?probe=1');
  await expect(page).toHaveURL(/\/sign-in\?return=%2Faccount%3Fprobe%3D1$/);
  await requestCodeFor(page, email);
  await page.keyboard.type(await lastCode(page, email));
  await expect(page).toHaveURL(/\/account\?probe=1$/);
  await expect(page.getByText(email)).toBeVisible();
});

test('an off-site return is ignored', async ({ page }) => {
  const { email, ip } = unique();
  await asVisitor(page, ip);
  for (const bad of ['//evil.example/x', 'https://evil.example', '/\\evil.example']) {
    await page.goto(`/sign-in?return=${encodeURIComponent(bad)}`);
    await expect(page.locator('[data-provider=google]')).toHaveAttribute('href', '/api/auth/google/start?return=%2Faccount');
  }
  await page.goto(`/sign-in?return=${encodeURIComponent('//evil.example/x')}`);
  await requestCodeFor(page, email);
  await digit(page, 1).click();
  await page.keyboard.type(await lastCode(page, email));
  await expect(page).toHaveURL(/\/account$/);
});

test('"Use a different email" goes back to the first state', async ({ page }) => {
  const { email, ip } = unique();
  await asVisitor(page, ip);
  await page.goto('/sign-in');
  await requestCodeFor(page, email);
  await page.getByRole('button', { name: 'Use a different email' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in to Datonum' })).toBeVisible();
  await expect(emailInput(page)).toBeFocused();
  await expect(emailInput(page)).toHaveValue(email);
});

test('the code boxes take a pasted "482 913" and submit at 6 digits', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { email, ip } = unique();
  await asVisitor(page, ip);
  await page.goto('/sign-in');
  await requestCodeFor(page, email);
  const code = await lastCode(page, email);
  // A real paste event into a box in the middle: the whole code still starts at the first box.
  await digit(page, 3).evaluate((el, text) => {
    const data = new DataTransfer();
    data.setData('text', text);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, `${code.slice(0, 3)} ${code.slice(3)}`);
  await expect(page).toHaveURL(/\/account$/);
});

test('keyboard only: tab to the email, Enter sends, digits advance, the 6th submits', async ({ page }) => {
  const { email, ip } = unique();
  await asVisitor(page, ip);
  await page.goto('/sign-in');
  for (let i = 0; i < 30 && !(await emailInput(page).evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press('Tab');
  await expect(emailInput(page)).toBeFocused();
  await page.keyboard.type(email);
  await page.keyboard.press('Enter');
  await expect(digit(page, 1)).toBeFocused();
  await page.keyboard.type(await lastCode(page, email));
  await expect(page).toHaveURL(/\/account$/);
});

test('an email that is not an email is refused before any request', async ({ page }) => {
  let sent = 0;
  await page.route('**/api/auth/code', (route) => { sent += 1; return route.abort(); });
  await page.goto('/sign-in');
  await emailInput(page).fill('not-an-email');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('alert').filter({ hasText: 'Enter an email like name@company.com.' })).toBeVisible();
  expect(sent).toBe(0);
});

test('provider email not verified (OAuth redirect): the page requests the code itself and opens the code step', async ({ page }) => {
  const { email, ip } = unique();
  await asVisitor(page, ip);
  await page.goto(`/sign-in?email=${encodeURIComponent(email)}&verify=1&return=${encodeURIComponent('/account?probe=1')}`);
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  await expect(page.getByText(`We sent a 6-digit code to ${email}. It works for 10 minutes.`)).toBeVisible();
  await digit(page, 1).click();
  await page.keyboard.type(await lastCode(page, email));
  await expect(page).toHaveURL(/\/account\?probe=1$/);
});

test('header: "Sign in" when signed out, "Account" when signed in, same footprint', async ({ page }) => {
  const { email, ip } = unique();
  await asVisitor(page, ip);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  const link = page.locator('.nav [data-auth-link]');
  await expect(link).toHaveText('Sign in');
  await expect(link).toHaveAttribute('href', '/sign-in');
  const out = await link.boundingBox();

  await page.goto('/sign-in');
  await requestCodeFor(page, email);
  await page.keyboard.type(await lastCode(page, email));
  await expect(page).toHaveURL(/\/account$/);
  await page.goto('/');
  await expect(link).toHaveText('Account');
  const inn = await link.boundingBox();
  expect(inn!.width).toBe(out!.width);
  expect(inn!.x + inn!.width).toBeCloseTo(out!.x + out!.width, 0);
});

test('the sign-in and account pages are noindex', async ({ page }) => {
  for (const path of ['/sign-in', '/account']) {
    await page.goto(path);
    await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', 'noindex');
  }
  const sitemap = await (await page.request.get('/sitemap-0.xml')).text();
  expect(sitemap).not.toContain('/sign-in');
  expect(sitemap).not.toContain('/account');
});
