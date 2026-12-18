// Contrast audit of every visible interactive control, in the light and the dark theme (WCAG 1.4.3 text, 1.4.11 boundary
// and focus indicator). Not part of `npm test`: run by hand when the design tokens or a control's styles change.
//
//   TEST_DATABASE_URL=postgres://… node tests/audit/contrast-audit.mjs --out before [--no-build]
//
// It builds the site and the API the way the portal e2e does (PUBLIC_FEATURES on, `build:api`), starts scripts/e2e-api.mjs
// (a throwaway database, STATIC_DIR=dist, TEST_HOOKS, every feature on, the Stripe/Holded/VIES stubs), signs in as an admin
// listed in that script's ADMIN_EMAILS, seeds billing, workflows, a paid and an unpaid order and a scan, and visits every
// page and state below. For each control it measures, from computed styles composited over the real ancestor backgrounds:
//   text     its text (or an input's value/placeholder) against its own background: 4.5:1, or 3:1 for large text
//            (24 px, or 18.66 px bold); an icon-only control's icon against its background: 3:1;
//   boundary the strongest visible edge (border, a ring = box-shadow with no offset and no blur, or its own fill when it
//            differs from what is behind) against the surface directly behind it: 3:1. Every button needs one, disabled
//            or not (batch 4, item 9: a button must read as a button); a text-only button fails, except an underlined
//            link-styled button inside running text or as the link of a table row, and a navigation item drawn like the
//            links beside it (in a nav, or the sidebar's items). An option of a framed group (aria-pressed: the
//            currency switch, a tab row) may take its edge from the group. Native
//            checkboxes and radios are drawn by the browser, so their edge is read from screenshot pixels;
//   focus    the focus indicator (outline, or a ring that appears on focus) against the surface it is drawn on: 3:1.
// Disabled controls are exempt on text and focus (WCAG 1.4.3/1.4.11 exempt inactive components); a disabled button still
// needs its edge.
// Every state with fields is measured a second time with each field marked aria-invalid="true" (rows "(invalid)"): the
// error ring as the boundary, and focus on top of it. A focus ring that replaces an unfocused ring is measured against that
// ring as well as against what is next to it. A wrong sign-in code and a wrong scan code are two real invalid states.
// A forced-colours pass (Windows High Contrast, emulated) checks that checkboxes and radios keep a visible box (3:1 from
// pixels) and, ticked, a visible state inside it (3:1): sign-in, billing, Workflows and the order dialog.
// Output: .superpowers/sdd/contrast-audit-<out>.md and screenshots in .superpowers/sdd/contrast-shots/<out>/<state>-<theme>.png.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { chromium } from '@playwright/test';

const args = process.argv.slice(2);
const out = args.includes('--out') ? args[args.indexOf('--out') + 1] : 'before';
if (!/^[a-z0-9-]+$/.test(out ?? '')) throw new Error('--out takes a name like before or after');
const build = !args.includes('--no-build');
const PORT = 8790;
const BASE = `http://localhost:${PORT}`;
const ADMIN = 'admin@acme-e2e.io';
const SHOTS = `.superpowers/sdd/contrast-shots/${out}`;
const REPORT = `.superpowers/sdd/contrast-audit-${out}.md`;

if (!process.env.TEST_DATABASE_URL) {
  console.error('contrast-audit: set TEST_DATABASE_URL (a Postgres server where the user can create databases).');
  process.exit(1);
}

function run(cmd, cmdArgs, env = {}) {
  const r = spawnSync(cmd, cmdArgs, { stdio: 'inherit', env: { ...process.env, ...env } });
  if (r.status !== 0) throw new Error(`${cmd} ${cmdArgs.join(' ')} failed`);
}

if (build) {
  run('npm', ['run', 'build'], { PUBLIC_FEATURES: 'orders,billing,n8n' });
  run('npm', ['run', 'build:api']);
}

const server = spawn('node', ['scripts/e2e-api.mjs'], { stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, E2E_PORT: String(PORT), E2E_STUB_PORT: '8791' } });
const stopServer = () => new Promise((res) => {
  if (server.exitCode !== null) return res();
  server.once('exit', res);
  server.kill('SIGTERM');
});
for (let i = 0; ; i++) {
  try {
    if ((await fetch(`${BASE}/api/health`)).ok) break;
  } catch {}
  if (i > 120 || server.exitCode !== null) {
    await stopServer();
    throw new Error('the API did not start');
  }
  await new Promise((r) => setTimeout(r, 500));
}

/* ---------------- PNG (for native checkbox and radio pixels) ---------------- */

/** Decodes an 8-bit RGB/RGBA, non-interlaced PNG (what Chrome's screenshots are). */
function decodePng(buf) {
  let pos = 8;
  let w = 0, h = 0, ct = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); ct = data[9]; }
    if (type === 'IDAT') idat.push(data);
    pos += 12 + len;
  }
  const bpp = ct === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * bpp;
  const px = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x];
      const a = x >= bpp ? px[y * stride + x - bpp] : 0;
      const b = y > 0 ? px[(y - 1) * stride + x] : 0;
      const c = x >= bpp && y > 0 ? px[(y - 1) * stride + x - bpp] : 0;
      let p = v;
      if (f === 1) p = v + a;
      else if (f === 2) p = v + b;
      else if (f === 3) p = v + ((a + b) >> 1);
      else if (f === 4) { const q = a + b - c; const pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); p = v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c); }
      px[y * stride + x] = p & 255;
    }
  }
  return { w, h, at: (x, y) => [px[y * stride + x * bpp], px[y * stride + x * bpp + 1], px[y * stride + x * bpp + 2]] };
}

const lum = ([r, g, b]) => {
  const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const hex = (c) => '#' + c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase();

/* ---------------- in-page measurement ---------------- */

// Runs in the page. Returns one record per visible control (`nativeTick`: a checkbox or radio the browser draws).
function measure(opts) {
  const { scope = null, only = null } = opts || {};
  const parse = (s) => {
    const m = /rgba?\(([^)]+)\)/.exec(s || '');
    if (!m) return null;
    const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
  };
  const over = (fg, bg) => [0, 1, 2].map((i) => fg[i] * fg[3] + bg[i] * (1 - fg[3]));
  const lum = ([r, g, b]) => {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const hex = (c) => '#' + c.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase();
  /** The colour painted at `el` (its own background over everything behind it), and whether a background image is in the chain. */
  const paint = (el) => {
    const chain = [];
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) chain.unshift(n);
    let c = [255, 255, 255];
    let img = false;
    for (const n of chain) {
      const cs = getComputedStyle(n);
      const bg = parse(cs.backgroundColor);
      if (bg && bg[3] > 0) c = over(bg, c);
      if (cs.backgroundImage && cs.backgroundImage !== 'none') img = true;
    }
    return { c, img };
  };
  const behindOf = (el) => (el.parentElement ? paint(el.parentElement) : { c: [255, 255, 255], img: false });
  const shadows = (s) => {
    if (!s || s === 'none') return [];
    const parts = [];
    let depth = 0, cur = '';
    for (const ch of s) {
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch;
    }
    parts.push(cur);
    return parts.map((p) => {
      const color = parse(p);
      const nums = p.replace(/rgba?\([^)]*\)/, '').match(/-?[\d.]+px|-?[\d.]+(?=\s|$)/g)?.map(parseFloat) ?? [];
      return { color, inset: /inset/.test(p), x: nums[0] ?? 0, y: nums[1] ?? 0, blur: nums[2] ?? 0, spread: nums[3] ?? 0 };
    });
  };
  /** Ring colour at the control's edge from a box-shadow list (rings only: no offset, no blur), painted bottom to top. */
  const ringAt = (list, base, inset) => {
    const rings = list.filter((s) => s.color && s.color[3] > 0 && s.inset === inset && s.x === 0 && s.y === 0 && s.blur === 0 && s.spread > 0);
    if (!rings.length) return null;
    let c = base;
    for (const r of [...rings].reverse()) c = over(r.color, c);
    return c;
  };
  // A modal dialog makes the rest of the page inert: only its controls can be used.
  const modal = document.querySelector('dialog:modal');
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    // Off the page (the skip link waits at top: -64px and has the focus outline as its edge when it shows).
    if (r.bottom + scrollY <= 0 || r.right + scrollX <= 0) return false;
    if (el.closest('[inert]') || (modal && !modal.contains(el))) return false;
    return el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  };
  const tiny = (el) => { const r = el.getBoundingClientRect(); return r.width <= 2 || r.height <= 2 || getComputedStyle(el).opacity === '0'; };
  const nameOf = (el) => (el.getAttribute('aria-label') || (el.labels && el.labels[0] && el.labels[0].innerText) || el.innerText || el.getAttribute('placeholder') || el.getAttribute('name') || el.getAttribute('type') || el.tagName).replace(/\s+/g, ' ').trim().slice(0, 48);
  const pathOf = (el) => {
    const bits = [];
    for (let n = el, i = 0; n && n.nodeType === 1 && i < 4; n = n.parentElement, i++) {
      let s = n.tagName.toLowerCase();
      if (n.id) { bits.unshift(`${s}#${n.id}`); break; }
      const cls = [...n.classList].filter((c) => !/^astro-/.test(c)).slice(0, 3);
      if (cls.length) s += '.' + cls.join('.');
      const tid = n.getAttribute('data-testid');
      if (tid) s += `[data-testid=${tid}]`;
      bits.unshift(s);
    }
    return bits.join(' > ');
  };
  const isLarge = (cs) => { const px = parseFloat(cs.fontSize); return px >= 24 || (px >= 18.66 && Number(cs.fontWeight) >= 700); };

  const SEL = 'button, a, input:not([type=hidden]), select, textarea, [role=button], [role=tab], [role=switch], [role=radio], [role=checkbox], summary';
  const FIELDS = 'input:not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button]):not([type=file]):not([type=hidden]), select, textarea';
  const seen = new Set();
  const out = [];
  const root = (scope && document.querySelector(scope)) || document;
  // Marks from an earlier pass on the same page would send focusRing() to the wrong element.
  for (const m of document.querySelectorAll('[data-audit-idx], [data-audit-focus]')) { m.removeAttribute('data-audit-idx'); m.removeAttribute('data-audit-focus'); }
  // Measured at rest: the focus a page puts somewhere (the first code box after a wrong code) is measured by focusRing().
  if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
  for (const raw of root.querySelectorAll(SEL)) {
    let el = raw;
    // A visually hidden input is shown by its label: measure the label.
    if (el.matches('input') && tiny(el)) el = el.closest('label') || (el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`)) || el;
    if (seen.has(el) || !visible(el)) continue;
    if (only === 'ticks' && !el.matches('input[type=checkbox], input[type=radio]')) continue;
    if (only === 'fields' && !el.matches(FIELDS)) continue;
    const cs = getComputedStyle(el);
    const behind = behindOf(el);
    const own = paint(el);
    const isField = el.matches('input:not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button]):not([type=file]), select, textarea');
    const isTick = el.matches('input[type=checkbox], input[type=radio]');
    // A plain text link (inside prose, the nav, the footer) is not a control in this audit: only links styled as buttons.
    if (el.tagName === 'A') {
      const filled = (parse(cs.backgroundColor) || [0, 0, 0, 0])[3] > 0;
      const ring = shadows(cs.boxShadow).some((s) => s.spread > 0 && s.blur === 0) || parseFloat(cs.borderTopWidth) > 0;
      if (!el.classList.contains('btn') && !filled && !ring) continue;
    }
    if (el.matches('input[type=file]') && tiny(raw)) continue;
    seen.add(el);
    const disabled = raw.disabled === true || el.getAttribute('aria-disabled') === 'true' || raw.getAttribute('aria-disabled') === 'true';

    // text
    let text = null;
    if (isField) {
      const empty = !(raw.value ?? '').length && raw.tagName !== 'SELECT';
      const tcs = empty && raw.getAttribute('placeholder') ? getComputedStyle(raw, '::placeholder') : cs;
      const fg = parse(tcs.color);
      if (fg && (!empty || raw.getAttribute('placeholder'))) {
        const c = over(fg, own.c);
        text = { what: empty ? 'placeholder' : 'value', fg: hex(c), bg: hex(own.c), ratio: ratio(c, own.c), need: isLarge(cs) ? 3 : 4.5 };
      }
    } else if (!isTick) {
      // The worst text run inside the control.
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let t = walker.nextNode(); t; t = walker.nextNode()) {
        if (!t.textContent.trim()) continue;
        const holder = t.parentElement;
        if (!holder || !visible(holder) || holder.closest('.sr')) continue;
        const hcs = getComputedStyle(holder);
        const bg = paint(holder).c;
        const fg = parse(hcs.color);
        if (!fg) continue;
        const c = over(fg, bg);
        const r = ratio(c, bg);
        const need = isLarge(hcs) ? 3 : 4.5;
        if (!text || r / need < text.ratio / text.need) text = { what: 'text', fg: hex(c), bg: hex(bg), ratio: r, need };
      }
      if (!text) {
        const icon = el.querySelector('svg');
        if (icon) {
          const ics = getComputedStyle(icon.querySelector('path,rect,circle,line,polyline') || icon);
          const col = parse(ics.stroke !== 'none' ? ics.stroke : ics.fill) || parse(getComputedStyle(icon).color);
          if (col) { const c = over(col, own.c); text = { what: 'icon', fg: hex(c), bg: hex(own.c), ratio: ratio(c, own.c), need: 3 }; }
        }
      }
    }

    // boundary
    const cands = [];
    const sh = shadows(cs.boxShadow);
    const outer = ringAt(sh, behind.c, false);
    if (outer) cands.push({ src: 'ring', c: outer });
    const inner = ringAt(sh, own.c, true);
    if (inner) cands.push({ src: 'inset ring', c: inner });
    for (const side of ['Top', 'Right', 'Bottom', 'Left']) {
      const w = parseFloat(cs[`border${side}Width`]);
      const st = cs[`border${side}Style`];
      const col = parse(cs[`border${side}Color`]);
      if (w > 0 && st !== 'none' && st !== 'hidden' && col && col[3] > 0) { cands.push({ src: `border-${side.toLowerCase()}`, c: over(col, own.c) }); }
    }
    if (ratio(own.c, behind.c) > 1.005) cands.push({ src: 'fill', c: own.c });
    // A transparent drawn-over input (the cookie banner's toggle: input over its .toggle__icon) shows its sibling.
    if (isTick && cs.appearance === 'none' && !cands.length && el.nextElementSibling) {
      const sib = el.nextElementSibling;
      const sp = paint(sib).c;
      if (ratio(sp, behind.c) > 1.005) cands.push({ src: 'fill (drawn sibling)', c: sp });
      const sr = ringAt(shadows(getComputedStyle(sib).boxShadow), behind.c, false);
      if (sr) cands.push({ src: 'ring (drawn sibling)', c: sr });
    }
    // `opacity` on the control or an ancestor (a dimmed disabled button) fades what it draws into what is behind.
    let op = 1;
    for (let a = el; a; a = a.parentElement) op *= parseFloat(getComputedStyle(a).opacity) || 1;
    if (op < 0.999) for (const k of cands) k.c = over([k.c[0], k.c[1], k.c[2], op], behind.c);
    // A drawn edge (border or ring) makes the control's edge a thing to measure even when its fill is stronger.
    const drawn = cands.some((k) => !k.src.startsWith('fill'));
    let boundary = null;
    for (const k of cands) {
      const r = ratio(k.c, behind.c);
      if (!boundary || r > boundary.ratio) boundary = { src: k.src, fg: hex(k.c), bg: hex(behind.c), ratio: r };
    }
    const nativeTick = isTick && cs.appearance !== 'none' && cs.appearance !== '';
    // Batch 4, item 9: every button must read as a button, so it needs a visible edge at 3:1 (a ring, a border, or a fill
    // that stands off what is behind), disabled or not. The one exception is a link-styled button inside running text:
    // underlined, with text of its own block around it ("We couldn't load it. Try again").
    const isButton = !isField && !isTick && !el.matches('[role=switch], [role=checkbox], [role=radio], [role=tab]') &&
      el.matches('button, [role=button], a.btn, input[type=submit], input[type=button], input[type=reset]');
    // Exactly an inline link (review M4): underlined, laid out in the line (inline or a button's default inline-block), and either a text node of its own parent next to it
    // (running text) or the only content of a table cell (the order number that opens its row's panel).
    let inlineLink = false;
    if (isButton && /underline/.test(cs.textDecorationLine) && (cs.display === 'inline' || cs.display === 'inline-block') && (el.textContent || '').trim()) {
      const parent = el.parentElement;
      const textSibling = !!parent && [...parent.childNodes].some((n) => n !== el && n.nodeType === Node.TEXT_NODE && n.textContent.trim());
      inlineLink = textSibling || (!!parent && parent.matches('td, th'));
    }
    // A navigation item drawn like the links beside it (the footer's "Cookie settings", the sidebar's "Sign out").
    const navItem = isButton && !el.classList.contains('btn') && (!!el.closest('nav') || el.matches('.side .nav, .ad-side .ad-nav:not(.ad-icon)'));
    // A pressed/unpressed option of a framed group (the currency switch, a tab row): the group carries the edge.
    if (isButton && el.hasAttribute('aria-pressed') && !cands.some((k) => !k.src.startsWith('fill')) && el.parentElement) {
      const g = el.parentElement;
      const gBehind = behindOf(g);
      const gr = ringAt(shadows(getComputedStyle(g).boxShadow), gBehind.c, false);
      if (gr) {
        const r = ratio(gr, gBehind.c);
        if (!boundary || r > boundary.ratio) boundary = { src: 'ring (its group)', fg: hex(gr), bg: hex(gBehind.c), ratio: r };
      }
    }
    const needsBoundary = isField || isTick || el.matches('[role=switch], [role=checkbox], [role=radio]') || (isButton && !inlineLink && !navItem);

    out.push({
      idx: out.length, tag: el.tagName.toLowerCase(), type: raw.getAttribute('type') || raw.getAttribute('role') || '', name: nameOf(raw), sel: pathOf(el),
      disabled, text, boundary, drawn, needsBoundary, isButton, inlineLink, navItem, nativeTick, tick: isTick, checked: raw.checked === true, behind: hex(behind.c), bgImage: behind.img || own.img,
      rect: (() => { const r = el.getBoundingClientRect(); return { x: r.x + scrollX, y: r.y + scrollY, w: r.width, h: r.height }; })(),
    });
    el.setAttribute('data-audit-idx', String(out.length - 1));
    if (el !== raw) raw.setAttribute('data-audit-focus', String(out.length - 1));
  }
  return out;
}

// Runs in the page: focuses control `i` the way a keyboard user would and reads its indicator.
function focusRing(i) {
  const parse = (s) => {
    const m = /rgba?\(([^)]+)\)/.exec(s || '');
    if (!m) return null;
    const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
  };
  const over = (fg, bg) => [0, 1, 2].map((k) => fg[k] * fg[3] + bg[k] * (1 - fg[3]));
  const lum = ([r, g, b]) => {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const hex = (c) => '#' + c.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase();
  const paint = (el) => {
    const chain = [];
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) chain.unshift(n);
    let c = [255, 255, 255];
    for (const n of chain) { const bg = parse(getComputedStyle(n).backgroundColor); if (bg && bg[3] > 0) c = over(bg, c); }
    return c;
  };
  const shadows = (s) => {
    if (!s || s === 'none') return [];
    const parts = [];
    let depth = 0, cur = '';
    for (const ch of s) {
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch;
    }
    parts.push(cur);
    return parts.map((p) => {
      const nums = p.replace(/rgba?\([^)]*\)/, '').match(/-?[\d.]+px|-?[\d.]+(?=\s|$)/g)?.map(parseFloat) ?? [];
      return { color: parse(p), inset: /inset/.test(p), x: nums[0] ?? 0, y: nums[1] ?? 0, blur: nums[2] ?? 0, spread: nums[3] ?? 0 };
    });
  };
  const ringAt = (list, base, inset) => {
    const rings = list.filter((s) => s.color && s.color[3] > 0 && s.inset === inset && s.x === 0 && s.y === 0 && s.blur === 0 && s.spread > 0);
    if (!rings.length) return null;
    let c = base;
    for (const r of [...rings].reverse()) c = over(r.color, c);
    return c;
  };
  const el = document.querySelector(`[data-audit-idx="${i}"]`);
  if (!el) return null;
  const target = document.querySelector(`[data-audit-focus="${i}"]`) || el;
  const before = getComputedStyle(el).boxShadow;
  // What the indicator's pixels showed before focus: a ring that changes colour on focus is measured against the ring it
  // replaces, as well as against what is next to it (review I-1: an invalid digit box whose focus ring was its error ring).
  const behindBefore = el.parentElement ? paint(el.parentElement) : [255, 255, 255];
  const ownBefore = paint(el);
  const preOuter = ringAt(shadows(before), behindBefore, false) ?? behindBefore;
  const preInner = ringAt(shadows(before), ownBefore, true) ?? ownBefore;
  target.focus({ preventScroll: true, focusVisible: true });
  if (document.activeElement !== target) return { none: 'not focusable' };
  const visibleFocus = target.matches(':focus-visible');
  const res = [];
  for (const n of new Set([target, el])) {
    const cs = getComputedStyle(n);
    const behind = n.parentElement ? paint(n.parentElement) : [255, 255, 255];
    const own = paint(n);
    if (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0) {
      const col = parse(cs.outlineColor);
      if (col && col[3] > 0) {
        const base = parseFloat(cs.outlineOffset) < 0 ? own : behind;
        const c = over(col, base);
        res.push({ src: 'outline', fg: hex(c), bg: hex(base), ratio: ratio(c, base) });
      }
    }
    if (cs.boxShadow !== before && n === el) {
      const sh = shadows(cs.boxShadow);
      const outer = ringAt(sh, behind, false);
      if (outer) {
        const [r, against] = ratio(outer, behind) <= ratio(outer, preOuter) ? [ratio(outer, behind), behind] : [ratio(outer, preOuter), preOuter];
        res.push({ src: 'ring', fg: hex(outer), bg: hex(against), ratio: r });
      }
      const inner = ringAt(sh, own, true);
      if (inner) {
        const [r, against] = ratio(inner, own) <= ratio(inner, preInner) ? [ratio(inner, own), own] : [ratio(inner, preInner), preInner];
        res.push({ src: 'inset ring (vs inside and vs the unfocused ring)', fg: hex(inner), bg: hex(against), ratio: r });
      }
    }
  }
  target.blur();
  if (!res.length) return { none: visibleFocus ? 'no indicator' : 'no :focus-visible' };
  return res.sort((a, b) => b.ratio - a.ratio)[0];
}

/* ---------------- one state ---------------- */

const rows = [];
/**
 * `opts.mode`: 'normal' (default); 'invalid' (every visible field given aria-invalid="true" by this script, so each page's
 * error ring is measured, and focused on top of it; only fields); or 'forced' (forced colours emulated: only checkboxes and radios, read from pixels, since
 * the system colours replace the computed ones; a ticked one must show its tick or fill inside the box at 3:1).
 */
async function audit(page, state, theme, opts = {}) {
  const mode = opts.mode ?? 'normal';
  const forced = mode === 'forced';
  if (forced) await page.emulateMedia({ forcedColors: 'active' });
  await page.waitForTimeout(400);
  await page.evaluate(() => document.fonts.ready);
  if (forced) {
    // Forced colours really applied: a probe painted with the action colour is drawn in a system colour instead.
    await page.evaluate(() => {
      const probe = document.createElement('div');
      probe.id = 'audit-probe';
      probe.style.cssText = 'position:fixed;left:0;top:0;width:8px;height:8px;z-index:2147483647;background:var(--ac)';
      document.body.append(probe);
    });
    const px = decodePng(await page.screenshot({ clip: { x: 2, y: 2, width: 2, height: 2 } })).at(0, 0);
    const ac = await page.evaluate(() => {
      document.getElementById('audit-probe').remove();
      const h = getComputedStyle(document.documentElement).getPropertyValue('--ac').trim().replace('#', '');
      return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
    });
    if (px.every((v, i) => Math.abs(v - ac[i]) <= 2)) throw new Error(`${state} ${theme}: forced colours are not applied`);
  }
  mkdirSync(SHOTS, { recursive: true });
  // A full-page capture drops Chrome's forced-colours emulation, so under forced colours the viewport is made as tall as the
  // page instead.
  const size = page.viewportSize();
  if (forced) await page.setViewportSize({ width: size.width, height: await page.evaluate(() => document.documentElement.scrollHeight) });
  await page.screenshot({ path: `${SHOTS}/${state}-${theme}${mode === 'normal' ? '' : `-${mode}`}.png`, fullPage: !forced });
  const found = await page.evaluate(measure, { scope: opts.scope ?? null, only: forced ? 'ticks' : mode === 'invalid' ? 'fields' : null });
  const full = decodePng(await page.screenshot({ fullPage: !forced }));
  if (forced) await page.setViewportSize(size);
  await page.keyboard.press('Shift');
  for (const r of found) {
    if (r.nativeTick || (forced && r.tick)) {
      // The UA draws the box (or forced colours replace what CSS drew): the strongest pixel on its outer 2 px frame against
      // the surface behind it. Under forced colours the surface is read from the pixels just left of the box.
      const x0 = Math.round(r.rect.x), y0 = Math.round(r.rect.y), x1 = Math.round(r.rect.x + r.rect.w) - 1, y1 = Math.round(r.rect.y + r.rect.h) - 1;
      const behind = forced
        ? full.at(Math.max(0, x0 - 4), Math.round((y0 + y1) / 2))
        : [parseInt(r.behind.slice(1, 3), 16), parseInt(r.behind.slice(3, 5), 16), parseInt(r.behind.slice(5, 7), 16)];
      let best = null;
      let inner = null;
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        if (x < 0 || y < 0 || x >= full.w || y >= full.h) continue;
        const c = full.at(x, y);
        const k = ratio(c, behind);
        const frame = !(x > x0 + 1 && x < x1 - 1 && y > y0 + 1 && y < y1 - 1);
        if (frame && (!best || k > best.ratio)) best = { src: forced ? 'pixels (forced colours)' : 'pixels (native)', fg: hex(c), bg: hex(behind), ratio: k };
        if (!frame && (!inner || k > inner.ratio)) inner = { fg: hex(c), bg: hex(behind), ratio: k };
      }
      r.boundary = best;
      r.needsBoundary = true;
      // A ticked box must show it inside (the tick, the dot or the fill).
      if (forced && r.checked) r.text = inner ? { what: 'ticked state', ...inner, need: 3 } : null;
    }
    r.focus = r.disabled || forced ? null : await page.evaluate(focusRing, r.idx);
    const fails = [];
    if (!r.disabled) {
      if (r.text && r.text.ratio < r.text.need) fails.push('text');
      // A faint fill as the only edge (no border, no ring) is a text-only control with a tint: it passes on its text.
      // Fields, ticks and switches, and every control with a drawn edge (border or ring), need 3:1.
      if (r.boundary && r.boundary.ratio < 3 && (r.needsBoundary || r.drawn || r.nativeTick)) fails.push('boundary');
      if (!r.boundary && r.needsBoundary) fails.push('boundary (none)');
      if (!forced && (!r.focus || r.focus.none)) fails.push(`focus (${r.focus ? r.focus.none : 'none'})`);
      else if (!forced && r.focus.ratio < 3) fails.push('focus');
    } else if (r.isButton && r.needsBoundary) {
      // A disabled button is exempt on text and focus (WCAG), but must still read as a button (batch 4, item 9).
      if (!r.boundary) fails.push('boundary (none)');
      else if (r.boundary.ratio < 3) fails.push('boundary');
    }
    rows.push({ state, theme, mode, ...r, fails });
  }
  const n = rows.filter((x) => x.state === state && x.theme === theme && x.mode === mode && x.fails.length).length;
  console.log(`${state} ${theme} ${mode}: ${found.length} controls, ${n} failing`);
  if (mode !== 'normal') return;
  // The same state with its fields invalid (error ring, and focus on top of it), on every page that has fields.
  const marked = await page.evaluate((scope) => {
    const root = (scope && document.querySelector(scope)) || document;
    const modal = document.querySelector('dialog:modal');
    let n = 0;
    for (const f of root.querySelectorAll('input:not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button]):not([type=file]):not([type=hidden]), select, textarea')) {
      const r = f.getBoundingClientRect();
      if (r.width < 2 || r.height < 2 || !f.checkVisibility() || (modal && !modal.contains(f))) continue;
      n++;
      if (f.getAttribute('aria-invalid') !== 'true') { f.setAttribute('aria-invalid', 'true'); f.setAttribute('data-audit-invalid', ''); }
    }
    return n;
  }, opts.scope ?? null);
  if (!marked) return;
  await audit(page, state, theme, { ...opts, mode: 'invalid' });
  await page.evaluate(() => { for (const f of document.querySelectorAll('[data-audit-invalid]')) { f.removeAttribute('aria-invalid'); f.removeAttribute('data-audit-invalid'); } });
}

/* ---------------- seeding ---------------- */

let ipn = 0;
async function signIn(page, email, back = /\/account$/) {
  ipn += 1;
  const ip = `198.77.${ipn % 250}.${(ipn * 11) % 250 + 1}`;
  await page.route('**/api/auth/code', (route) => route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': ip } }));
  await page.goto('/sign-in');
  await page.getByLabel('Work email').fill(email);
  await page.getByRole('button', { name: 'Email me a code' }).click();
  await page.getByRole('heading', { name: 'Check your email' }).waitFor();
  const { code } = await (await page.request.get(`/api/test/last-code?email=${encodeURIComponent(email)}`)).json();
  for (let i = 0; i < 6; i++) await page.getByLabel(`Digit ${i + 1}`).fill(code[i]);
  await page.waitForURL(back);
}

async function seed(page) {
  const hdr = { Origin: BASE };
  const ok = (res, what) => { if (res.status() >= 300) throw new Error(`${what}: ${res.status()}`); return res; };
  ok(await page.request.put('/api/billing', { headers: hdr, data: { companyName: 'Acme Automation Ltd', billingEmail: 'ap@acme.example', country: 'US', addressLine1: '1 High Street', city: 'Town', postcode: '1000' } }), 'billing');
  const ids = [];
  for (const [i, f] of ['demo-1-before.json', 'demo-2-before.json', 'demo-3-before.json'].entries()) {
    const workflow = JSON.parse(readFileSync(`tests/fixtures/${f}`, 'utf8'));
    workflow.id = `wf-audit-${i}`;
    const saved = ok(await page.request.post('/api/workflows', { headers: hdr, data: { items: [{ fileName: `flow-${i}.json`, workflow }], source: 'upload' } }), 'workflow');
    ids.push((await saved.json()).saved[0].id);
  }
  // A paid order (needs inputs) and an unpaid one (a pay button).
  const order = async (wids, pay) => {
    const made = ok(await page.request.post('/api/orders', { headers: hdr, data: { workflowIds: wids, currency: 'USD', acceptTerms: true } }), 'order');
    const { orderId } = await made.json();
    const co = ok(await page.request.post(`/api/orders/${orderId}/checkout`, { headers: hdr, data: {} }), 'checkout');
    if (pay) {
      const m = /^(.*\/stripe)\/pay\/(cs_test_\w+)$/.exec((await co.json()).url);
      await page.request.get(`${m[1]}/__pay/${m[2]}`, { maxRedirects: 0 });
      ok(await page.request.post('/api/test/stripe-event', { headers: hdr, data: { type: 'checkout.session.completed', sessionId: m[2] } }), 'paid');
    }
    return orderId;
  };
  const paid = await order([ids[0]], true);
  await order([ids[1]], false);
  const { id: userId } = await (await page.request.get('/api/me')).json();
  return { ids, paid, userId };
}

/* ---------------- run ---------------- */

const browser = await chromium.launch({ channel: 'chrome' });
let failed = false;
try {
  const viewport = { width: 1280, height: 900 };
  const boot = await browser.newContext({ baseURL: BASE, viewport });
  const bp = await boot.newPage();
  await signIn(bp, ADMIN);
  const data = await seed(bp);
  // A scan through the home page's scan block, so the back office has one.
  await bp.goto('/');
  await bp.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await bp.getByTestId('workflow-row').first().waitFor().catch(() => undefined);
  await bp.waitForTimeout(1500);
  const signedState = await boot.storageState();
  await boot.close();

  for (const theme of ['light', 'dark']) {
    const init = (t) => { try { localStorage.setItem('theme', t); } catch {} };
    const anon = await browser.newContext({ baseURL: BASE, viewport });
    await anon.addInitScript(init, theme);
    const p = await anon.newPage();
    for (const [state, path] of [
      ['home', '/'], ['custom', '/custom'], ['sign-in', '/sign-in'], ['legal', '/legal'], ['terms', '/terms'], ['privacy', '/privacy'],
      ['dpa', '/dpa'], ['cookies', '/cookies'], ['data-terms', '/data-terms'], ['unsubscribe', `/unsubscribe?u=audit&t=${'0'.repeat(64)}`],
      ['email-activity', `/email-activity?u=audit&t=${'0'.repeat(64)}`],
    ]) {
      await p.goto(path);
      await audit(p, state, theme);
    }
    // A wrong sign-in code, for real: the digit boxes are invalid and focus is in them (review I-1).
    await p.route('**/api/auth/code', (route) => route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': `198.78.1.${theme === 'light' ? 1 : 2}` } }));
    await p.goto('/sign-in');
    await p.getByLabel('Work email').fill(`wrong-code-${theme}@acme.io`);
    await p.getByRole('button', { name: 'Email me a code' }).click();
    await p.getByRole('heading', { name: 'Check your email' }).waitFor();
    for (let i = 0; i < 6; i++) await p.getByLabel(`Digit ${i + 1}`).fill('0');
    await p.getByText(/That code doesn’t match/).first().waitFor();
    await audit(p, 'sign-in-wrong-code', theme);
    // The same on the scan block's code step.
    await p.goto('/');
    await p.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
    await p.getByTestId('workflow-row').first().waitFor();
    await p.locator('scan-block').getByLabel('Work email').fill(`wrong-scan-${theme}@acme.io`);
    await p.getByRole('button', { name: 'Send me the full report' }).click();
    await p.getByLabel('Digit 1').waitFor();
    for (let i = 0; i < 6; i++) await p.getByLabel(`Digit ${i + 1}`).fill('0');
    await p.getByText(/That code doesn’t match/).first().waitFor();
    await audit(p, 'scan-wrong-code', theme);
    await p.unroute('**/api/auth/code');
    // The scan result block (anonymous: the code step's email field shows).
    await p.goto('/');
    await p.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
    await p.getByTestId('workflow-row').first().waitFor();
    await p.locator('scan-block').scrollIntoViewIfNeeded();
    await audit(p, 'scan-result', theme);
    await anon.close();
    // The cookie banner and its preferences (vanilla-cookieconsent stays off for automated browsers: look like a visitor).
    const visitor = await browser.newContext({ baseURL: BASE, viewport });
    await visitor.addInitScript(init, theme);
    await visitor.addInitScript(() => Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false }));
    const v = await visitor.newPage();
    await v.goto('/');
    await v.locator('#cc-main .cm').waitFor();
    await audit(v, 'consent-banner', theme, { scope: '#cc-main' });
    await v.locator('#cc-main .cm').getByRole('button', { name: 'Choose cookies' }).click();
    await v.locator('#cc-main .pm').waitFor();
    await v.waitForTimeout(500);
    await audit(v, 'consent-prefs', theme, { scope: '#cc-main .pm' });
    await visitor.close();

    const ctx = await browser.newContext({ baseURL: BASE, viewport, storageState: signedState });
    await ctx.addInitScript(init, theme);
    const s = await ctx.newPage();
    const wait = async (sel) => { await s.locator(sel).first().waitFor({ timeout: 15000 }).catch(() => console.warn(`  (${sel} not seen)`)); };
    for (const [state, path, sel] of [
      ['account', '/account', 'table.wf tbody tr'],
      ['account-orders', '/account/orders', `#order-${data.paid}`],
      ['account-billing', '/account/billing', 'form .inp'],
      ['account-profile', '/account/profile', 'main input'],
      ['account-report', `/account/report?id=${data.ids[0]}`, 'main .btn'],
      ['admin', '/admin', '.ao-tab'],
      ['admin-scans', '/admin/scans', '.ao-tab, main table'],
      ['admin-clients', '/admin/clients', '[data-testid=client-row]'],
      ['admin-client', `/admin/client?id=${data.userId}`, '[data-testid=client-order]'],
      ['admin-settings', '/admin/settings', 'main input'],
    ]) {
      await s.goto(path);
      await wait(sel);
      await audit(s, state, theme);
    }
    // The lead email dialog (batch 4, item 2), opened on Scans the way a row's "Email" button opens it.
    await s.goto('/admin/scans');
    await wait('.ao-tab, main table');
    await s.evaluate(({ userId }) => window.dispatchEvent(new CustomEvent('datonum:admin-email', { detail: { userId, email: 'admin@acme-e2e.io' } })), { userId: data.userId });
    await s.locator('dialog.ald .odlg-foot').waitFor({ timeout: 15000 }).catch(() => console.warn('  (lead email dialog not seen)'));
    await audit(s, 'admin-lead-email', theme);
    // GET /api/n8n is answered here, as tests/portal/n8n.spec.ts does (the e2e server shows "couldn't load" for it):
    // once not connected (the form) and once connected.
    const at = Date.UTC(2026, 11, 5, 9, 14);
    for (const [state, body] of [
      ['account-n8n', { connected: false, url: null, connectedAt: null, lastSync: null, syncing: false, pendingDisconnect: false }],
      ['account-n8n-connected', { connected: true, url: 'https://n8n.acme.io', connectedAt: at, syncing: false, pendingDisconnect: false, lastSync: { at, syncId: 's1', total: 6, added: 6, changed: 0, noAi: 2, failed: false } }],
    ]) {
      await s.route(/\/api\/n8n$/, (route) => route.fulfill({ status: 200, json: body }));
      await s.goto('/account/n8n');
      await wait('main .btn');
      await audit(s, state, theme);
      await s.unroute(/\/api\/n8n$/);
    }
    // The order dialog: two workflows selected on /account.
    await s.goto('/account');
    await wait('table.wf tbody tr');
    const boxes = s.locator('table.wf tbody input[type=checkbox]:not(:disabled)');
    const nBoxes = await boxes.count();
    for (let i = 0; i < Math.min(2, nBoxes); i++) await boxes.nth(i).check();
    await s.getByRole('button', { name: /^Order / }).first().click();
    await s.getByRole('dialog').waitFor();
    await s.waitForTimeout(800);
    await audit(s, 'order-dialog', theme);
    // The inputs dialog of the paid order.
    await s.goto('/account/orders');
    await wait(`#order-${data.paid}`);
    await s.locator(`#order-${data.paid}`).getByRole('button', { name: 'Upload inputs' }).click();
    await s.getByRole('dialog').waitFor();
    await audit(s, 'inputs-dialog', theme);
    await ctx.close();

    // Forced colours (Windows High Contrast): checkboxes and radios must keep a visible box and a visible ticked state.
    const fanon = await browser.newContext({ baseURL: BASE, viewport, forcedColors: 'active' });
    await fanon.addInitScript(init, theme);
    const fa = await fanon.newPage();
    await fa.goto('/sign-in');
    await fa.locator('input[type=checkbox]').first().check();
    await audit(fa, 'sign-in', theme, { mode: 'forced' });
    await fanon.close();
    const fctx = await browser.newContext({ baseURL: BASE, viewport, storageState: signedState, forcedColors: 'active' });
    await fctx.addInitScript(init, theme);
    const f = await fctx.newPage();
    await f.goto('/account/billing');
    await f.locator('form .inp').first().waitFor();
    await audit(f, 'account-billing', theme, { mode: 'forced' });
    await f.goto('/account');
    await f.locator('table.wf tbody tr').first().waitFor();
    const fboxes = f.locator('table.wf tbody input[type=checkbox]:not(:disabled)');
    await fboxes.first().check();
    await audit(f, 'account', theme, { mode: 'forced' });
    await f.getByRole('button', { name: /^Order / }).first().click();
    await f.getByRole('dialog').waitFor();
    await f.getByRole('dialog').getByRole('checkbox', { name: /I agree to the Terms/ }).check();
    await audit(f, 'order-dialog', theme, { mode: 'forced' });
    await fctx.close();
  }
} catch (err) {
  failed = true;
  console.error(err);
} finally {
  await browser.close();
  await stopServer();
}

/* ---------------- report ---------------- */

const f2 = (x) => (x == null ? '' : x.toFixed(2));
const cell = (m) => (m ? `${m.fg} on ${m.bg} = ${f2(m.ratio)}${m.need ? ` (need ${m.need})` : ''}${m.src ? ` [${m.src}]` : ''}${m.what && m.what !== 'text' ? ` [${m.what}]` : ''}` : '–');
const focusCell = (m) => (!m ? 'exempt' : m.none ? m.none : `${m.fg} on ${m.bg} = ${f2(m.ratio)} [${m.src}]`);
const esc = (s) => String(s).replace(/\|/g, '\\|');
const states = [...new Set(rows.map((r) => `${r.state}${r.mode === 'normal' ? '' : ` (${r.mode})`}`))];
const key = (r) => `${r.state}${r.mode === 'normal' ? '' : ` (${r.mode})`}`;
const lines = [];
lines.push(`# Contrast audit (${out})`, '', `Generated ${new Date().toISOString()} by tests/audit/contrast-audit.mjs at 1280×900. Thresholds: text 4.5:1 (3:1 large, icons 3:1), boundary 3:1 against the surface behind, focus indicator 3:1. Every button needs a visible edge at 3:1, disabled or not (batch 4); the exceptions are an underlined link-styled button in running text or a table row, and navigation items; an aria-pressed option may take its edge from its framed group. Disabled controls are otherwise exempt. Rows marked (invalid) have every visible field set aria-invalid="true" by the script (only fields). Rows marked (forced) are with forced colours emulated: only checkboxes and radios, from pixels; a ticked one must show its state inside the box at 3:1.`, '');
const total = rows.filter((r) => r.fails.length).length;
lines.push(`**${rows.length} controls measured, ${total} failing.**`, '', '## Failures per page and theme', '', '| page | light: controls | light: failing | dark: controls | dark: failing |', '|---|---|---|---|---|');
for (const st of states) {
  const c = (t) => rows.filter((r) => key(r) === st && r.theme === t);
  lines.push(`| ${st} | ${c('light').length} | ${c('light').filter((r) => r.fails.length).length} | ${c('dark').length} | ${c('dark').filter((r) => r.fails.length).length} |`);
}
lines.push('', '## Failing controls', '', '| page | theme | element | selector | text | boundary | focus | fails |', '|---|---|---|---|---|---|---|---|');
for (const r of rows.filter((x) => x.fails.length)) lines.push(`| ${key(r)} | ${r.theme} | ${esc(r.tag + (r.type ? `[${r.type}]` : '') + ' “' + r.name + '”')} | \`${esc(r.sel)}\` | ${cell(r.text)} | ${cell(r.boundary)} | ${focusCell(r.focus)} | ${r.fails.join(', ')} |`);
lines.push('', '## Every control', '', '| page | theme | element | selector | text | boundary | focus | result |', '|---|---|---|---|---|---|---|---|');
for (const r of rows) lines.push(`| ${key(r)} | ${r.theme} | ${esc(r.tag + (r.type ? `[${r.type}]` : '') + ' “' + r.name + '”')} | \`${esc(r.sel)}\` | ${cell(r.text)} | ${cell(r.boundary)} | ${focusCell(r.focus)} | ${r.fails.length ? 'FAIL: ' + r.fails.join(', ') : r.disabled ? (r.isButton && r.needsBoundary ? 'pass (disabled: edge only)' : 'exempt (disabled)') : r.inlineLink ? 'pass (inline link)' : r.navItem ? 'pass (navigation item)' : 'pass'}${r.bgImage ? ' (bg image in chain)' : ''} |`);
writeFileSync(REPORT, lines.join('\n') + '\n');
console.log(`${rows.length} controls, ${total} failing -> ${REPORT}`);
process.exit(failed ? 1 : 0);
