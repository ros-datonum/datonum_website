import { test, expect, type Page } from '@playwright/test';

// vanilla-cookieconsent hides itself from automated browsers (navigator.webdriver), so these
// tests clear the flag to see what a visitor sees. Every request off localhost is blocked and
// recorded: no third-party script is ever loaded, the tests only see that it was asked for.
const HS = /^https:\/\/api(-eu1)?\.hsforms\.com\//;

async function visitor(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false });
  });
  const thirdParty: string[] = [];
  await page.route(/^https?:\/\/(?!localhost[:/])/, (r) => {
    if (HS.test(r.request().url())) return r.fallback();
    thirdParty.push(r.request().url());
    return r.abort('blockedbyclient');
  });
  return thirdParty;
}

const banner = (page: Page) => page.locator('#cc-main .cm');
const prefs = (page: Page) => page.locator('#cc-main .pm');
const trackerType = (page: Page, name: string) =>
  page.locator(`script[data-tracker="${name}"]`).evaluate((s) => s.getAttribute('type'));
const consentCookie = async (page: Page) => {
  const c = (await page.context().cookies()).find((x) => x.name === 'cc_cookie');
  return c ? JSON.parse(decodeURIComponent(c.value)) : null;
};

test('the banner shows on the first visit, with the trackers inert', async ({ page }) => {
  const thirdParty = await visitor(page);
  await page.goto('/');
  await expect(banner(page)).toBeVisible();
  await expect(banner(page).getByRole('button', { name: 'Accept all' })).toBeVisible();
  await expect(banner(page).getByRole('button', { name: 'Reject all' })).toBeVisible();
  await expect(page.locator('script[data-tracker]')).toHaveCount(3);
  for (const name of ['umami-recorder', 'hubspot', 'linkedin']) expect(await trackerType(page, name)).toBe('text/plain');
  expect(thirdParty).toEqual([]);
});

test('reject keeps every tracker inert, and the choice persists', async ({ page }) => {
  const thirdParty = await visitor(page);
  await page.goto('/');
  await banner(page).getByRole('button', { name: 'Reject all' }).click();
  await expect(banner(page)).toBeHidden();
  expect((await consentCookie(page)).categories).toEqual(['necessary']);
  await page.reload();
  await expect(page.locator('#cc-main .cm')).toBeHidden();
  for (const name of ['umami-recorder', 'hubspot', 'linkedin']) expect(await trackerType(page, name)).toBe('text/plain');
  expect(thirdParty).toEqual([]);
});

test('accepting marketing runs HubSpot and LinkedIn only, and persists', async ({ page }) => {
  const thirdParty = await visitor(page);
  await page.goto('/');
  await banner(page).getByRole('button', { name: 'Choose cookies' }).click();
  await expect(prefs(page)).toBeVisible();
  await prefs(page).locator('input.section__toggle[value="marketing"]').check({ force: true });
  await prefs(page).getByRole('button', { name: 'Save choices' }).click();
  await expect(prefs(page)).toBeHidden();
  await expect.poll(() => trackerType(page, 'hubspot')).toBeNull();
  expect(await trackerType(page, 'linkedin')).toBeNull();
  expect(await trackerType(page, 'umami-recorder')).toBe('text/plain');
  await expect.poll(() => thirdParty.some((u) => u.startsWith('https://js-eu1.hs-scripts.com/e2e-portal.js'))).toBe(true);
  await expect.poll(() => thirdParty.some((u) => u.startsWith('https://snap.licdn.com/'))).toBe(true);
  expect(thirdParty.some((u) => u.includes('umami.e2e.invalid'))).toBe(false);
  expect((await consentCookie(page)).categories.sort()).toEqual(['marketing', 'necessary']);

  await page.reload();
  await expect(banner(page)).toBeHidden();
  await expect.poll(() => trackerType(page, 'hubspot')).toBeNull();
  expect(await trackerType(page, 'umami-recorder')).toBe('text/plain');
});

test('accept all also runs the session recorder', async ({ page }) => {
  const thirdParty = await visitor(page);
  await page.goto('/');
  await banner(page).getByRole('button', { name: 'Accept all' }).click();
  await expect.poll(() => trackerType(page, 'umami-recorder')).toBeNull();
  await expect.poll(() => thirdParty.some((u) => u.startsWith('https://umami.e2e.invalid/recorder.js'))).toBe(true);
});

test('"Cookie settings" in the footer reopens the preferences', async ({ page }) => {
  await visitor(page);
  await page.goto('/cookies');
  await banner(page).getByRole('button', { name: 'Reject all' }).click();
  await page.getByRole('navigation', { name: 'Legal' }).getByRole('button', { name: 'Cookie settings' }).click();
  await expect(prefs(page)).toBeVisible();
  await expect(prefs(page).locator('input.section__toggle[value="marketing"]')).not.toBeChecked();
  await expect(prefs(page).locator('input.section__toggle[value="necessary"]')).toBeDisabled();
});

test('the banner is the first Tab stop and works from the keyboard', async ({ page }) => {
  await visitor(page);
  await page.goto('/');
  await expect(banner(page)).toBeVisible();
  await page.keyboard.press('Tab');
  const inBanner = () => page.evaluate(() => !!document.activeElement?.closest('#cc-main'));
  expect(await inBanner()).toBe(true);
  // Reach "Reject all" by Tab and press it; Tab can also leave the bar (it is not a modal).
  for (let i = 0; i < 6 && (await page.evaluate(() => document.activeElement?.textContent?.trim())) !== 'Reject all'; i++)
    await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(banner(page)).toBeHidden();
  expect((await consentCookie(page)).categories).toEqual(['necessary']);
});

test('the HubSpot form gets hutk only with marketing consent', async ({ page }) => {
  await visitor(page);
  const bodies: string[] = [];
  await page.route(HS, (r) => { bodies.push(r.request().postData() || ''); r.fulfill({ status: 200, body: '{}' }); });
  await page.context().addCookies([{ name: 'hubspotutk', value: '0123456789abcdef0123456789abcdef', url: 'http://localhost:4321' }]);

  const send = async () => {
    await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
    await page.getByLabel('Work email').fill('ros@example.com');
    await page.getByRole('button', { name: 'Send me the full report' }).click();
    await expect(page.getByTestId('hotspot-card')).toHaveCount(3);
  };

  await page.goto('/');
  await banner(page).getByRole('button', { name: 'Reject all' }).click();
  await send();
  expect(JSON.parse(bodies[0]).context.hutk).toBeUndefined();
  expect(bodies[0]).not.toContain('0123456789abcdef');

  await page.getByRole('navigation', { name: 'Legal' }).getByRole('button', { name: 'Cookie settings' }).click();
  await prefs(page).getByRole('button', { name: 'Accept all' }).click();
  // Rejecting clears HubSpot's cookies (autoClear), so the visit token is set again here.
  await page.context().addCookies([{ name: 'hubspotutk', value: '0123456789abcdef0123456789abcdef', url: 'http://localhost:4321' }]);
  await page.goto('/');
  await send();
  expect(JSON.parse(bodies[1]).context.hutk).toBe('0123456789abcdef0123456789abcdef');
});
