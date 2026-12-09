# Datonum site v2, plan 1 of 4: marketing site and free scan — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace datonum.com with the new homepage, the in-browser n8n cost scan, the custom-size request page and the legal pages, hosted on Cloudflare, so the site collects scans and contacts before accounts and payments exist.

**Architecture:** Astro static site with three client-side islands (scan, pricing quote, theme switch). The scanner is a pure TypeScript library that runs in the browser; nothing about a workflow leaves the browser except an email and a short scan summary sent to HubSpot. One small Cloudflare Worker route answers `/api/geo` for the default currency. Everything else is static assets.

**Tech Stack:** Astro 5, TypeScript, Vitest, Playwright, Cloudflare Workers static assets (wrangler), HubSpot Forms Submission API, self-hosted Umami.

**Spec:**
- `PRODUCT.md` (project doc) — product truth, offer, voice
- `claude/datonum-design-system-DESIGN-2026-12.md` — tokens and components
- Design canvas, boards Concept-6-Combined, Concept-6-Light, Concept-6-Mobile, Scan-States, Custom-Request — https://claude.ai/artifact/2ku4AWNUJCyJyco54NAMje
- `claude/scanner-rules-v0.1.md` and `claude/scanner-prototype-v0.1.js.md` — scanner rules and code
- Legal drafts — https://claude.ai/artifact/MvgUNXiCE7CkKjw5GUGyf8

**Later plans (not here):** 2 accounts and portal (email code, Google, Microsoft; D1); 3 orders, Stripe, Holded, emails; 4 back-office.

## Global Constraints

- Repo: `ros-datonum/datonum_website`, local `~/Projects/Datonum/datonum-website`. Work on branch `site-v2`. Ros merges; nothing merges without his say-so.
- No secrets in Git. HubSpot portal ID and form GUIDs are public by design but still come from env (`PUBLIC_HUBSPOT_PORTAL_ID`, `PUBLIC_HUBSPOT_SCAN_FORM`, `PUBLIC_HUBSPOT_CUSTOM_FORM`).
- Copy is US English, company voice "we", from the design boards verbatim. Never: end-to-end, AI-powered, transform, seamless, trusted partner. No savings percentages, logos or testimonials. Example data is labelled "Example".
- Prices: S $199 (0–2 AI size points), M $690 (3–6), L $1,690 (7–15), custom above 15. One-time, ex. VAT. EUR and GBP amounts are unset: the currency switch shows only USD until they are filled in.
- Design: navy/teal/brass tokens from DESIGN.md, DM Sans + DM Mono self-hosted as subsetted woff2, light and dark themes with a switch, no pills, no eyebrows, no glow, radii 6/10/14/16 px.
- Accessibility: WCAG AA contrast in both themes, keyboard-reachable drop zone, `prefers-reduced-motion` respected.
- The scan never uploads the workflow file. Only `{ email, size, hotspot rule ids, AI node count, workflow count }` may leave the browser.

## Review Focus

1. A file exported from the n8n CLI is an **array** of workflows, not one object: the scan must treat it as several workflows, not reject it.
2. A workflow with an API key or token pasted into a node (HTTP header, `apiKey` field, URL query `?key=`) must never appear in anything sent to HubSpot or kept in `localStorage`.
3. The same file dropped twice must not count twice in the totals or the volume discount.
4. A workflow whose AI runs inside a sub-workflow (Execute Workflow node) shows "AI runs in a sub-workflow: scan that file too", not "No AI nodes".
5. A 390 px wide phone must show the page without horizontal scroll, and the file picker must still work (no drag-and-drop on touch).

---

## File structure

```
src/
  lib/scanner/prices.ts        price table, priceOf()             (from prototype)
  lib/scanner/scan.ts          scanWorkflow()                     (from prototype)
  lib/scanner/estimate.ts      estimateCosts()                    (from prototype; used in plan 2)
  lib/scanner/parse.ts         parseWorkflowFiles(), sanitizeWorkflow()
  lib/scanner/summary.ts       summarize(), quote()
  lib/hubspot.ts               submitScanLead(), submitCustomRequest()
  config/pricing.ts            sizes, prices per currency, discounts
  styles/tokens.css            theme tokens
  styles/base.css              type, buttons, cards, layout helpers
  components/                  Header, Hero, Steps, Patterns, Pricing, Safety, Faq, Close, Footer (.astro)
  islands/ScanBlock.ts         scan UI (vanilla TS custom element)
  islands/PricingQuote.ts      size + currency quote
  islands/ThemeSwitch.ts
  content/legal/*.md           terms, privacy, dpa, data-terms, cookies, legal
  pages/index.astro, custom.astro, [legal].astro, 404.astro
worker/index.ts                /api/geo, everything else → static assets
tests/unit/*.test.ts           Vitest
tests/e2e/*.spec.ts            Playwright
tests/fixtures/                demo workflows + edge-case files
wrangler.jsonc
```

---

### Task 1: Branch, Cloudflare deploy skeleton, test tooling

**Files:**
- Create: `wrangler.jsonc`, `worker/index.ts`, `vitest.config.ts`, `playwright.config.ts`, `tests/unit/geo.test.ts`
- Modify: `package.json` (scripts `test`, `test:e2e`, `deploy:preview`), `astro.config.mjs` (`output: 'static'`)

**Interfaces:**
- Produces: `GET /api/geo` → `{ "country": "US" }` (two-letter code from `request.cf.country`, `"XX"` when absent); `currencyFor(country: string): 'USD' | 'EUR' | 'GBP'` exported from `worker/index.ts`.

- [ ] **Step 1: Write the failing test** `tests/unit/geo.test.ts`

```ts
import { currencyFor } from '../../worker/index';
test('GB gets GBP', () => expect(currencyFor('GB')).toBe('GBP'));
test('ES and DE get EUR', () => { expect(currencyFor('ES')).toBe('EUR'); expect(currencyFor('DE')).toBe('EUR'); });
test('US and unknown get USD', () => { expect(currencyFor('US')).toBe('USD'); expect(currencyFor('XX')).toBe('USD'); });
```

- [ ] **Step 2:** `npx vitest run tests/unit/geo.test.ts` → FAIL, module not found.
- [ ] **Step 3: Implement `worker/index.ts`.** `currencyFor` uses the EU-27 country list for EUR, `GB` for GBP, else USD. The fetch handler answers `/api/geo`, otherwise `env.ASSETS.fetch(request)`. `wrangler.jsonc`: `"main": "worker/index.ts"`, `"assets": { "directory": "./dist", "binding": "ASSETS", "run_worker_first": ["/api/*"] }`.
- [ ] **Step 4:** `npx vitest run tests/unit/geo.test.ts` → PASS; `npm run build && npx wrangler deploy --dry-run` → exits 0.
- [ ] **Step 5: Commit** `chore: cloudflare worker skeleton and test tooling`

---

### Task 2: Scanner library with fixtures

**Files:**
- Create: `src/lib/scanner/{prices,scan,estimate,parse}.ts`, `tests/unit/scan.test.ts`, `tests/unit/parse.test.ts`, `tests/fixtures/demo-{1,2,3}-{before,after}.json` (Ros exports these from lab.datonum.com, ⋯ › Download), `tests/fixtures/cli-export-array.json`, `tests/fixtures/credentials.json`, `tests/fixtures/broken.json`, `tests/fixtures/with-secrets.json`, `tests/fixtures/sub-workflow.json`

**Interfaces:**
- Consumes: prototype code from `claude/scanner-prototype-v0.1.js.md`, typed.
- Produces:
  - `scanWorkflow(wf: N8nWorkflow): ScanResult` where `ScanResult = { aiRootNodes: number; sizePoints: number; size: 'S'|'M'|'L'|'custom'|null; roots: RootInfo[]; hotspots: Hotspot[]; notes: Note[] }`, `Hotspot = { rule: RuleId; node: string; target?: string; effect: 'high'|'medium'; found: string; fix: string }`, `RuleId = 'large-model'|'tool-push'|'many-tools'|'long-memory'|'fast-schedule'|'reprocess'`.
  - `parseWorkflowFiles(files: { name: string; text: string; bytes: number }[]): ParsedFile[]` where `ParsedFile = { name: string; ok: true; workflows: N8nWorkflow[]; key: string } | { name: string; ok: false; error: 'too-large'|'not-json'|'not-workflow' }`. `key` = workflow `id`, else a hash of node names and types, used to drop duplicates.
  - `sanitizeWorkflow(wf: N8nWorkflow): N8nWorkflow` — removes `pinData`, `credentials`, webhook paths and URLs, and any parameter whose name matches `/key|token|secret|password|authorization/i`.
  - `MAX_FILE_BYTES = 5 * 1024 * 1024`.

- [ ] **Step 1: Write the failing tests** `tests/unit/scan.test.ts`

```ts
const rules = (f: string) => scanWorkflow(load(f)).hotspots.map(h => h.rule).sort();
test('demo 1 before', () => expect(rules('demo-1-before')).toEqual(['large-model', 'many-tools', 'tool-push']));
test('demo 2 before', () => expect(rules('demo-2-before')).toEqual(['large-model', 'long-memory']));
test('demo 3 before', () => expect(rules('demo-3-before')).toEqual(['fast-schedule']));
test.each(['demo-1-after', 'demo-2-after', 'demo-3-after'])('%s is clean', f => expect(rules(f)).toEqual([]));
test('sizes', () => {
  expect(scanWorkflow(load('demo-1-before')).size).toBe('M');
  expect(scanWorkflow(load('demo-3-before')).size).toBe('S');
});
test('sub-workflow note', () => expect(scanWorkflow(load('sub-workflow')).notes.map(n => n.rule)).toContain('sub-workflow'));
```

`tests/unit/parse.test.ts`

```ts
test('CLI array export gives several workflows', () => expect(parse('cli-export-array').workflows.length).toBe(3));
test('credentials export is rejected', () => expect(parse('credentials').error).toBe('not-workflow'));
test('broken JSON', () => expect(parse('broken').error).toBe('not-json'));
test('too large', () => expect(parseWorkflowFiles([{ name: 'x.json', text: '{}', bytes: MAX_FILE_BYTES + 1 }])[0].error).toBe('too-large'));
test('same workflow twice has the same key', () => { const [a, b] = parseWorkflowFiles([file('demo-1-before'), file('demo-1-before')]); expect(a.key).toBe(b.key); });
test('sanitize strips secrets', () => {
  const s = JSON.stringify(sanitizeWorkflow(parse('with-secrets').workflows[0]));
  expect(s).not.toMatch(/sk-test-123|Bearer abc|hook-path-xyz/);
});
```

- [ ] **Step 2:** `npx vitest run tests/unit` → FAIL.
- [ ] **Step 3: Implement.** Port the prototype to TypeScript unchanged in logic. Add one rule to `scan.ts`: if a root AI node is absent but an `n8n-nodes-base.executeWorkflow` node exists, push note `{ rule: 'sub-workflow', node, found: 'AI may run in a sub-workflow', fix: 'Scan that workflow file too.' }`. Hand-write the five edge fixtures (array of 3 small workflows; a credentials export `[{ "name": ..., "type": "openAiApi", "data": ... }]`; truncated JSON; an HTTP Request node with `headerParameters` `Authorization: Bearer abc`, an `apiKey: "sk-test-123"` param and a Webhook node with `path: "hook-path-xyz"`; a workflow with only an Execute Workflow node).
- [ ] **Step 4:** `npx vitest run tests/unit` → all PASS.
- [ ] **Step 5: Commit** `feat: scanner library with demo and edge-case fixtures`

---

### Task 3: Summary and quote

**Files:**
- Create: `src/config/pricing.ts`, `src/lib/scanner/summary.ts`, `tests/unit/summary.test.ts`

**Interfaces:**
- Consumes: `ScanResult`, `ParsedFile` (Task 2).
- Produces:
  - `PRICES: Record<'S'|'M'|'L', { USD: number; EUR: number|null; GBP: number|null }>` = `{ S: { USD: 199 }, M: { USD: 690 }, L: { USD: 1690 } }` (EUR/GBP `null`).
  - `DISCOUNTS = [{ from: 3, pct: 10 }, { from: 5, pct: 15 }]` marked `// not confirmed`.
  - `quote(results: { name: string; result: ScanResult }[], currency: 'USD'|'EUR'|'GBP'): Quote` where `Quote = { lines: { name: string; size: 'S'|'M'|'L'|'custom'|null; hotspots: number; price: number|null }[]; subtotal: number; discountPct: number; total: number; custom: boolean }`.
  - `leadSummary(results): { workflows: number; aiNodes: number; sizes: string; rules: string }` — the only scan data sent off the page.

- [ ] **Step 1: Write the failing test**

```ts
test('three workflows get 10% off', () => {
  const q = quote([r('M', 4), r('M', 4), r('S', 1)], 'USD');
  expect(q.subtotal).toBe(1579); expect(q.discountPct).toBe(10); expect(q.total).toBe(1421);
});
test('no AI nodes is free and not priced', () => expect(quote([r(null, 0)], 'USD').lines[0].price).toBeNull());
test('custom size flips the quote to custom', () => expect(quote([r('custom', 3)], 'USD').custom).toBe(true));
test('EUR without prices returns null totals', () => expect(quote([r('S', 1)], 'EUR').lines[0].price).toBeNull());
test('lead summary carries no node names or prompts', () => {
  const s = JSON.stringify(leadSummary([{ name: 'support-inbox.json', result: scanWorkflow(load('demo-1-before')) }]));
  expect(s).not.toMatch(/Triage agent|Northwind|lookup_customer/);
});
```

- [ ] **Step 2:** run → FAIL. **Step 3:** implement; round totals to whole currency units. **Step 4:** run → PASS.
- [ ] **Step 5: Commit** `feat: quote and lead summary`

---

### Task 4: Tokens, base styles, theme switch

**Files:**
- Create: `src/styles/tokens.css`, `src/styles/base.css`, `src/islands/ThemeSwitch.ts`, `public/fonts/` (DM Sans 300/400/500/600, DM Mono 400/500, latin subset), `tests/unit/contrast.test.ts`
- Modify: `src/layouts/Base.astro`

**Interfaces:**
- Produces: CSS classes `.t-dark` / `.t-light` on `<html>` with the variables in DESIGN.md (`--bg --bg2 --sf --sf2 --line --line2 --tx --tx2 --tx3 --ac --acT --acx --am --amF --amT --amBg --wn --scan --e1 --e2 --e3`); `.btn`, `.bp`, `.btnq`, `.card`, `.mono`, `.disp`, `.wrap` helpers; `localStorage['theme']`.

- [ ] **Step 1: Write the failing test** — parse `tokens.css`, and for each theme assert contrast ≥ 4.5 for `--tx`, `--tx2`, `--tx3` on `--bg`, `--bg2` and `--sf`, and for `--acT` on `--ac`:

```ts
test.each(['t-dark', 't-light'])('%s text passes AA', theme => {
  for (const fg of ['--tx', '--tx2', '--tx3']) for (const bg of ['--bg', '--bg2', '--sf'])
    expect(contrast(vars(theme)[fg], vars(theme)[bg])).toBeGreaterThanOrEqual(4.5);
});
```

- [ ] **Step 2:** run → FAIL. **Step 3:** copy values from the design boards' compiled tokens (the `.t-dark` / `.t-light` blocks in Concept-6-Combined); default theme follows `prefers-color-scheme`, the switch stores the choice. Fonts self-hosted, `font-display: swap`. **Step 4:** run → PASS; if a pair fails, darken or lighten that text token, never the background.
- [ ] **Step 5: Commit** `feat: design tokens, base styles, theme switch`

---

### Task 5: Homepage sections

**Files:**
- Create: `src/components/{Header,Hero,Steps,Patterns,Pricing,Safety,Faq,Close,Footer}.astro`, `src/islands/PricingQuote.ts`, `src/pages/index.astro`, `tests/e2e/home.spec.ts`

**Interfaces:**
- Consumes: tokens (Task 4), `PRICES` (Task 3), `/api/geo` (Task 1).
- Produces: anchors `#scan`, `#how`, `#pricing`, `#faq` for the header menu.

Copy and layout: board Concept-6-Combined (desktop) and Concept-6-Mobile (390 px), sections in this order: hero, scan (Task 6 mounts here), steps 1-2-3, six patterns, pricing quote, how we handle your workflows, questions, close, footer. FAQ uses `<details>`; first item open. Placeholders `[n]` and `[10]%` render as-is until Ros fills them (Task 9 blocks launch on them).

- [ ] **Step 1: Write the failing test** `tests/e2e/home.spec.ts`

```ts
test('hero and primary action', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Your AI bill went up. Which n8n workflow did it?');
  await expect(page.getByRole('button', { name: 'Choose files' })).toBeVisible();
});
test('quote switches size', async ({ page }) => {
  await page.goto('/#pricing');
  await page.getByRole('button', { name: /^L/ }).click();
  await expect(page.getByTestId('quote-total')).toHaveText('$1,690');
});
test('no horizontal scroll at 390px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); await page.goto('/');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
```

- [ ] **Step 2:** `npx playwright test tests/e2e/home.spec.ts` → FAIL. **Step 3:** build the components. **Step 4:** run → PASS; also compare against the boards by eye at 1440 and 390 in both themes.
- [ ] **Step 5: Commit** `feat: homepage sections`

---

### Task 6: Scan block (island)

**Files:**
- Create: `src/islands/ScanBlock.ts`, `tests/e2e/scan.spec.ts`
- Modify: `src/components/Hero.astro` (mount point)

**Interfaces:**
- Consumes: `parseWorkflowFiles`, `sanitizeWorkflow`, `scanWorkflow` (Task 2), `quote`, `leadSummary` (Task 3), `submitScanLead` (Task 7).
- Produces: custom element `<scan-block>`; states `idle | dragging | scanning | result | error` as `data-state`.

Behaviour, from board Scan-States: drag-over highlight; progress per file; three error messages (`not-workflow`, `not-json`, `too-large`) with "Choose another file"; partial results list "2 of 3 files scanned"; "No AI nodes" and "No cost hotspots" calm results; result list of workflows with size, hotspot count and price, clickable to switch the node list; totals with discount; email field "Send me the full report". After a valid email, the full hotspot cards (node, why, what to change) open on the page. Duplicate files are dropped by `key`. Nothing is stored in `localStorage` except the theme and currency. On touch devices (`(pointer: coarse)`) the block also shows "Not at your computer? Email me the link", which calls `submitScanLead(email, null, page)` so Ros can send the link by hand until plan 3 adds emails. `leadSummary` fields map to HubSpot properties as `workflows → scan_workflows`, `aiNodes → scan_ai_nodes`, `sizes → scan_sizes`, `rules → scan_rules`.

- [ ] **Step 1: Write the failing tests** `tests/e2e/scan.spec.ts`

```ts
test('demo 1 before shows 3 hotspots, size M, $690', async ({ page }) => {
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await expect(page.getByTestId('scan-summary')).toContainText('3 cost hotspots');
  await expect(page.getByTestId('scan-summary')).toContainText('Size M');
  await expect(page.getByTestId('scan-summary')).toContainText('$690');
});
test('same file twice counts once', async ({ page }) => {
  await page.goto('/'); await page.setInputFiles('input[type=file]', ['tests/fixtures/demo-1-before.json', 'tests/fixtures/demo-1-before.json']);
  await expect(page.getByTestId('workflow-row')).toHaveCount(1);
});
test('credentials file shows the right error', async ({ page }) => {
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/credentials.json');
  await expect(page.getByRole('alert')).toContainText('This isn’t an n8n workflow file');
});
test('details open only after email', async ({ page }) => {
  await page.route('**/api.hsforms.com/**', r => r.fulfill({ status: 200, body: '{}' }));
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await expect(page.getByTestId('hotspot-card')).toHaveCount(0);
  await page.getByLabel('Work email').fill('ros@example.com'); await page.getByRole('button', { name: 'Send me the full report' }).click();
  await expect(page.getByTestId('hotspot-card')).toHaveCount(3);
});
test('nothing secret leaves the page', async ({ page }) => {
  const bodies: string[] = []; await page.route('**/api.hsforms.com/**', r => { bodies.push(r.request().postData() || ''); r.fulfill({ status: 200, body: '{}' }); });
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/with-secrets.json');
  await page.getByLabel('Work email').fill('ros@example.com'); await page.getByRole('button', { name: 'Send me the full report' }).click();
  expect(bodies.join()).not.toMatch(/sk-test-123|Bearer abc|hook-path-xyz/);
});
```

- [ ] **Step 2:** run → FAIL. **Step 3:** implement as a vanilla TS custom element (no framework). **Step 4:** run → PASS; check the drop zone with keyboard only (Tab, Enter opens the picker).
- [ ] **Step 5: Commit** `feat: in-browser scan with states and email unlock`

---

### Task 7: HubSpot lead submission

**Files:**
- Create: `src/lib/hubspot.ts`, `tests/unit/hubspot.test.ts`

**Interfaces:**
- Produces:
  - `submitScanLead(email: string, summary: ReturnType<typeof leadSummary> | null, page: { uri: string; name: string }): Promise<'ok'|'error'>` (`null` = the mobile "email me the link" request)
  - `submitCustomRequest(fields: { name: string; email: string; company: string; workflows: string; largestAiNodes: string; message: string }, summary: ReturnType<typeof leadSummary> | null): Promise<'ok'|'error'>`
  - `buildPayload(fields: Record<string,string>, page): { fields: { name: string; value: string }[]; context: { pageUri: string; pageName: string } }` (exported for tests).

- [ ] **Step 1: Write the failing test**

```ts
test('payload has only the allowed fields', () => {
  const p = buildPayload({ email: 'a@b.co', scan_workflows: '1', scan_ai_nodes: '3', scan_sizes: 'M', scan_rules: 'large-model,many-tools' }, { uri: 'https://datonum.com/', name: 'Home' });
  expect(p.fields.map(f => f.name).sort()).toEqual(['email', 'scan_ai_nodes', 'scan_rules', 'scan_sizes', 'scan_workflows']);
});
test('rejects an invalid email before sending', async () => expect(await submitScanLead('nope', summary, page)).toBe('error'));
```

- [ ] **Step 2:** run → FAIL. **Step 3:** POST to `https://api.hsforms.com/submissions/v3/integration/submit/{portalId}/{formGuid}`; no `hutk` cookie unless marketing consent was given (plan 1 has no marketing cookies, so never). Ros creates the HubSpot properties `scan_workflows`, `scan_ai_nodes`, `scan_sizes`, `scan_rules` and two forms first. **Step 4:** run → PASS.
- [ ] **Step 5: Commit** `feat: hubspot lead submission`

---

### Task 8: Custom-size request page

**Files:**
- Create: `src/pages/custom.astro`, `tests/e2e/custom.spec.ts`

Copy and layout: board Custom-Request. Files dropped here run through the same scanner in the browser; only `leadSummary` is sent, never the files (the board's "We scan them first" line holds).

- [ ] **Step 1: Write the failing test**

```ts
test('request sends fields and summary, not files', async ({ page }) => {
  let body = ''; await page.route('**/api.hsforms.com/**', r => { body = r.request().postData() || ''; r.fulfill({ status: 200, body: '{}' }); });
  await page.goto('/custom');
  await page.getByLabel('Name').fill('Ros'); await page.getByLabel('Work email').fill('ros@example.com');
  await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect(page.getByRole('status')).toContainText('We reply with a fixed quote');
  expect(body).toContain('scan_ai_nodes'); expect(body).not.toContain('Northwind');
});
```

- [ ] **Step 2:** run → FAIL. **Step 3:** implement. **Step 4:** run → PASS.
- [ ] **Step 5: Commit** `feat: custom size request page`

---

### Task 9: Legal pages and the launch guard

**Files:**
- Create: `src/content/legal/{legal,terms,privacy,dpa,data-terms,cookies}.md`, `src/pages/[legal].astro`, `tests/unit/launch-guard.test.ts`
- Modify: `package.json` (`"prelaunch": "vitest run tests/unit/launch-guard.test.ts"`)

Content: export each section of the legal drafts doc to its own file. Plan 1 sets no marketing cookies, so the Cookies page lists only the theme/currency storage and Umami (cookieless); the HubSpot and LinkedIn rows stay out until a consent banner exists.

- [ ] **Step 1: Write the failing test**

```ts
const PLACEHOLDER = /\[(n|NIF|date|Email provider|region|10|15|5|1|Exact terms to confirm|Proposal: confirm\.|Confirm with your gestor\.|if kept|Terms to agree[^\]]*)\]/;
test.each(['src/content/legal', 'src/components', 'src/config'])('no open placeholders in %s', dir => {
  for (const f of files(dir)) expect(read(f)).not.toMatch(PLACEHOLDER);
});
test('EUR and GBP are either all set or all null', () => { const v = Object.values(PRICES); expect(v.every(p => p.EUR == null) || v.every(p => p.EUR != null)).toBe(true); });
```

- [ ] **Step 2:** run → FAIL: today it lists every open decision. That failure is the launch checklist for Ros; the test passes only when he has filled them in.
- [ ] **Step 3:** build the pages. **Step 4:** run the page e2e (`/terms` renders the H1 "Terms of Service"). The guard stays red until launch.
- [ ] **Step 5: Commit** `feat: legal pages and launch guard`

---

### Task 10: Analytics, SEO, 404, preview deploy

**Files:**
- Create: `src/pages/404.astro`, `public/og.png` (1200×630, navy, the H1), `public/robots.txt`, `src/lib/sitemap` via `@astrojs/sitemap`
- Modify: `src/layouts/Base.astro` (Umami script `https://umami.datonum.com/script.js` with the site ID from env, title, description, canonical, OG tags)

- [ ] **Step 1:** `npx playwright test` → all e2e PASS; `npx vitest run --exclude tests/unit/launch-guard.test.ts` → PASS.
- [ ] **Step 2:** `npm run deploy:preview` (wrangler deploy to a `*.workers.dev` preview) → prints the preview URL.
- [ ] **Step 3:** Run Lighthouse on the preview: performance ≥ 90 mobile, accessibility ≥ 95. Fix what fails.
- [ ] **Step 4: Commit** `feat: analytics, seo, 404, preview deploy`
- [ ] **Step 5:** Hand over to Ros: preview URL, the launch-guard output, and the DNS cutover steps (add the custom domain to the Worker; the Hetzner site stays up until he switches DNS). Ros does the cutover.
