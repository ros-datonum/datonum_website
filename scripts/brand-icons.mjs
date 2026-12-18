// Favicons from the app tile (batch 4, item 7): one icon everywhere. Run from the repo root: `node scripts/brand-icons.mjs`.
//   public/favicon.svg          a copy of public/brand/logo/datonum-app-tile.svg (the rounded navy tile)
//   public/favicon.ico          the tile at 16, 32 and 48 px (PNG entries), corners transparent as in the SVG
//   public/apple-touch-icon.png the tile at 180 px, full-bleed (no corner radius: iOS rounds it, and fills transparency black)
// The tile is rendered by Chrome (Playwright) from the SVG itself, so the rasters can never drift from it.
import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { chromium } from '@playwright/test';

const TILE = 'public/brand/logo/datonum-app-tile.svg';
const svg = readFileSync(TILE, 'utf8').replace(/<\?xml[^>]*>/, '');
if (!/<rect width="64" height="64" rx="14"/.test(svg)) throw new Error(`${TILE}: expected the 64-unit tile with rx="14"`);

const browser = await chromium.launch({ channel: 'chrome' });
const page = await browser.newPage({ deviceScaleFactor: 1 });
/** The tile drawn at `px` square, on a transparent page; `square` drops the corner radius. */
async function render(px, square = false) {
  const art = (square ? svg.replace('rx="14"', 'rx="0"') : svg).replace(/width="64" height="64"/, `width="${px}" height="${px}"`);
  await page.setViewportSize({ width: px, height: px });
  await page.setContent(`<!doctype html><html><body style="margin:0;background:transparent">${art}</body></html>`);
  return page.screenshot({ clip: { x: 0, y: 0, width: px, height: px }, omitBackground: true });
}

const pngs = [];
for (const px of [16, 32, 48]) pngs.push({ px, data: await render(px) });
// ICO: a 6-byte header, one 16-byte directory entry per image, then the PNG payloads.
const head = Buffer.alloc(6 + 16 * pngs.length);
head.writeUInt16LE(0, 0);
head.writeUInt16LE(1, 2);
head.writeUInt16LE(pngs.length, 4);
let offset = head.length;
pngs.forEach(({ px, data }, i) => {
  const e = 6 + 16 * i;
  head.writeUInt8(px, e);
  head.writeUInt8(px, e + 1);
  head.writeUInt8(0, e + 2);
  head.writeUInt8(0, e + 3);
  head.writeUInt16LE(1, e + 4);
  head.writeUInt16LE(32, e + 6);
  head.writeUInt32LE(data.length, e + 8);
  head.writeUInt32LE(offset, e + 12);
  offset += data.length;
});
writeFileSync('public/favicon.ico', Buffer.concat([head, ...pngs.map((p) => p.data)]));
writeFileSync('public/apple-touch-icon.png', await render(180, true));
copyFileSync(TILE, 'public/favicon.svg');
await browser.close();
console.log('favicon.svg, favicon.ico (16, 32, 48) and apple-touch-icon.png (180) written from', TILE);
