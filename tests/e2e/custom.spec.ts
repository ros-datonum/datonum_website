import { test, expect } from '@playwright/test';
import { stubApi } from './api-stub';

const HS = /^https:\/\/api(-eu1)?\.hsforms\.com\//;

test('request sends fields and summary, not files', async ({ page }) => {
  let body = ''; await page.route(HS, r => { body = r.request().postData() || ''; r.fulfill({ status: 200, body: '{}' }); });
  await page.goto('/custom');
  await page.getByLabel('Name').fill('Ros'); await page.getByLabel('Work email').fill('ros@example.com');
  await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await expect(page.getByTestId('custom-file')).toHaveCount(1);
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect(page.getByRole('status')).toContainText('We reply with a fixed quote');
  expect(body).toContain('scan_ai_nodes'); expect(body).not.toContain('Northwind');
});

test('the file line counts AI nodes the way the size does', async ({ page }) => {
  // demo-1-before: one agent with a chat model and tools is 3 AI nodes (size M).
  await page.goto('/custom');
  await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await expect(page.getByTestId('custom-file')).toContainText('3 AI nodes');
});

test('missing name shows an alert and sends nothing', async ({ page }) => {
  let calls = 0; await page.route(HS, r => { calls++; r.fulfill({ status: 200, body: '{}' }); });
  await page.goto('/custom');
  await page.getByLabel('Work email').fill('ros@example.com');
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect(page.getByRole('alert')).toContainText('name');
  await page.waitForTimeout(300);
  expect(calls).toBe(0);
});

test('HubSpot error shows an alert and keeps the form filled', async ({ page }) => {
  await page.route(HS, r => r.fulfill({ status: 500, body: '{}' }));
  await page.goto('/custom');
  await page.getByLabel('Name').fill('Ros'); await page.getByLabel('Work email').fill('ros@example.com');
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByLabel('Name')).toHaveValue('Ros');
  await expect(page.getByLabel('Work email')).toHaveValue('ros@example.com');
});

test('no horizontal scroll at 390 px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto('/custom');
  await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await expect(page.getByTestId('custom-file')).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

// R20: custom_quote_requested is a funnel event for signed-in visitors only; an anonymous request is counted in HubSpot.
async function send(page: import('@playwright/test').Page) {
  await page.route(HS, (r) => r.fulfill({ status: 200, body: '{}' }));
  await page.goto('/custom');
  await page.getByLabel('Name').fill('Ros');
  await page.getByLabel('Work email').fill('ros@example.com');
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect(page.getByRole('status')).toContainText('We reply with a fixed quote');
}

test('signed in: the request also records custom_quote_requested, with no body', async ({ page }) => {
  const calls = await stubApi(page, { signedIn: true });
  await page.route('**/api/events', (r) => { calls.all.push(`POST /api/events ${r.request().postData()}`); return r.fulfill({ status: 204 }); });
  await send(page);
  await expect.poll(() => calls.all.filter((c) => c.startsWith('POST /api/events'))).toEqual(['POST /api/events {"kind":"custom_quote_requested"}']);
});

test('signed out: no event is sent', async ({ page }) => {
  const calls = await stubApi(page, { signedIn: false });
  await send(page);
  await expect.poll(() => calls.all.some((c) => c.includes('/api/auth/me'))).toBe(true);
  await page.waitForTimeout(300);
  expect(calls.all.filter((c) => c.includes('/api/events'))).toEqual([]);
});
