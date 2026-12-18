import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';

const css = readFileSync(resolve(process.cwd(), 'src/styles/tokens.css'), 'utf8');

function vars(theme: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = new RegExp(`\\.${theme}\\s*\\{([^}]*)\\}`, 'g');
  for (const m of css.matchAll(re)) {
    for (const d of m[1].matchAll(/(--[\w-]+)\s*:\s*([^;]+);?/g)) out[d[1]] = d[2].trim();
  }
  return out;
}

function rgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? [...h].map((c) => c + c).join('') : h;
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)) as [number, number, number];
}

function lum(hex: string): number {
  const [r, g, b] = rgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe.each(['t-dark', 't-light'])('%s', (theme) => {
  const v = vars(theme);
  // Error text (.f-err, .note.err) is set in --tx with a red dot; the dot is not text. Measured, not assumed.
  test('error messages in --tx read at AA (4.5:1) on every surface they sit on', () => {
    for (const bg of ['--bg', '--bg2', '--sf', '--sf2']) expect(contrast(v['--tx'], v[bg]), `--tx on ${bg}`).toBeGreaterThanOrEqual(4.5);
  });
  test('declares the required tokens', () => {
    for (const k of ['--bg', '--bg2', '--sf', '--sf2', '--line', '--line2', '--ctl', '--tx', '--tx2', '--tx3', '--ac', '--acT', '--acx', '--am', '--amF', '--amT', '--amBg', '--wn', '--scan', '--e1', '--e2', '--e3', '--errRing'])
      expect(v[k], k).toBeTruthy();
  });
  test('text tokens pass AA on every ground', () => {
    // --ac, --acx, --wn and --am are also used as text (links, prices, hotspot notes).
    for (const fg of ['--tx', '--tx2', '--tx3', '--ac', '--acx', '--wn', '--am'])
      for (const bg of ['--bg', '--bg2', '--sf', '--sf2'])
        expect(contrast(v[fg], v[bg]), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
  });
  test('button text passes AA on the action colour', () => {
    expect(contrast(v['--acT'], v['--ac'])).toBeGreaterThanOrEqual(4.5);
  });
  // WCAG 1.4.11: a control's edge at 3:1 against every ground it sits on (tests/audit/contrast-audit.mjs measures the pages).
  test('control edges (--ctl) and error rings (--errRing) reach 3:1 on every ground', () => {
    for (const fg of ['--ctl', '--errRing'])
      for (const bg of ['--bg', '--bg2', '--sf', '--sf2'])
        expect(contrast(v[fg], v[bg]), `${fg} on ${bg}`).toBeGreaterThanOrEqual(3);
  });
  test('secondary text (--tx3) reads at AA on a selected row (--scan over --sf)', () => {
    const m = /rgba\((\d+),(\d+),(\d+),([\d.]+)\)/.exec(v['--scan']!.replace(/\s/g, ''))!;
    const [r, g, b, a] = m.slice(1).map(Number) as [number, number, number, number];
    const sf = rgb(v['--sf']!);
    const tint = '#' + [r, g, b].map((c, i) => Math.round(c * a + sf[i]! * (1 - a)).toString(16).padStart(2, '0')).join('');
    expect(contrast(v['--tx3']!, tint)).toBeGreaterThanOrEqual(4.5);
  });
  test('the ticked checkbox and the focus ring reach 3:1 on every ground', () => {
    for (const fg of ['--ac', '--acx'])
      for (const bg of ['--bg', '--bg2', '--sf', '--sf2'])
        expect(contrast(v[fg], v[bg]), `${fg} on ${bg}`).toBeGreaterThanOrEqual(3);
  });
});
