// No-polling guard (R30, P28): every setInterval( and setTimeout( in src/ carries `// timer-ok: <reason>` on its line.
// A regex check, no AST. Whether a marked timer sits near a fetch is a review question, not a test.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(__dirname, '..', '..', 'src');
const TIMER = /\bset(?:Interval|Timeout)\s*\(/;
const MARK = /\/\/\s*timer-ok:\s*\S/;

/** Lines (1-based) with a timer call and no marker. For .astro files only the <script> blocks count. */
export function unmarkedTimers(text: string, kind: 'ts' | 'astro'): number[] {
  const lines = text.split('\n');
  const out: number[] = [];
  let inScript = kind === 'ts';
  lines.forEach((line, i) => {
    if (kind === 'astro' && /<script\b/.test(line)) inScript = true;
    if (inScript && TIMER.test(line) && !MARK.test(line)) out.push(i + 1);
    if (kind === 'astro' && /<\/script>/.test(line)) inScript = false;
  });
  return out;
}

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name);
    if (d.isDirectory()) return files(p);
    return /\.(ts|tsx|js|mjs|astro)$/.test(d.name) ? [p] : [];
  });
}

describe('no unmarked timer', () => {
  it('no file in src/ has a setInterval( or setTimeout( without // timer-ok: on its line', () => {
    const found: string[] = [];
    for (const f of files(SRC)) {
      const lines = unmarkedTimers(readFileSync(f, 'utf8'), f.endsWith('.astro') ? 'astro' : 'ts');
      for (const n of lines) found.push(`${relative(SRC, f)}:${n}`);
    }
    expect(found).toEqual([]);
  });

  it('flags an unmarked timer, and accepts a marked one', () => {
    const poll = "window.setInterval(() => fetch('/api/workflows'), 5000);";
    expect(unmarkedTimers(poll, 'ts')).toEqual([1]);
    expect(unmarkedTimers(`const a = 1;\nsetTimeout(load, 1000);`, 'ts')).toEqual([2]);
    expect(unmarkedTimers('setTimeout (load, 1000); // timer-ok:', 'ts')).toEqual([1]);
    expect(unmarkedTimers('setTimeout(r, 150); // timer-ok: resize debounce, no network', 'ts')).toEqual([]);
    const astro = '---\nconst x = 1;\n---\n<div></div>\n<script>\n  setInterval(tick, 1000);\n</script>';
    expect(unmarkedTimers(astro, 'astro')).toEqual([6]);
    expect(unmarkedTimers('---\nsetTimeout(x, 1); \n---\n<p>setTimeout(</p>', 'astro')).toEqual([]);
  });
});
