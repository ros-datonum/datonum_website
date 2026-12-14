// The launch guard's mechanics (tests/unit/launch-guard.test.ts, run by `npm run prelaunch`), kept here so the always-run
// tests/unit/launch-guard-mechanics.test.ts covers them in `npm test`.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

export const PLACEHOLDER =
  /\[(n|NIF|date|Email provider|region|10|15|5|1|Exact terms to confirm|Proposal: confirm\.|Confirm with your gestor\.|if kept|Terms to agree[^\]]*|Gestor:[^\]]*)\]/;
export const GLOBAL = new RegExp(PLACEHOLDER.source, 'g');
export const ROOT = join(__dirname, '..', '..', '..');
export const EXT = /\.(md|astro|ts)$/;

export function files(dir: string, ext: RegExp = EXT): string[] {
  const abs = join(ROOT, dir);
  return readdirSync(abs).flatMap((name) => {
    const p = join(abs, name);
    return statSync(p).isDirectory() ? files(relative(ROOT, p), ext) : ext.test(name) ? [p] : [];
  });
}

// Legal copy is prose, so any bracketed text that is not a Markdown link [text](url) is an open item.
// "[date]" is filled in at render time from LEGAL_PUBLISHED and has its own test in launch-guard.test.ts.
// A fenced block (```) holds the model withdrawal form, whose brackets are blanks for the reader to fill in.
const ANY_BRACKET = /\[(?!date\])[^\]\n]+\](?!\()/g;
/** The `{{name}}` value tokens src/config/legal.ts fills from the settings; any other `{{...}}` in legal prose is an open item. */
export const LEGAL_TOKENS = ['guaranteeDays', 'claimWindowEndDay', 'spendCondition', 'uncoveredSentence', 'guaranteedSizes', 'deliveryS', 'deliveryM', 'deliveryL', 'inputsRange'] as const;
const ANY_TOKEN = /\{\{[^}\n]*\}\}/g;
const KNOWN_TOKEN = new RegExp(`^\\{\\{(?:${LEGAL_TOKENS.join('|')})\\}\\}$`);
const FENCED_BLOCK = /^```[^\n]*\n[\s\S]*?^```[^\n]*$/gm;

/** Open items in legal prose: every bracket outside a fenced block. */
export function legalOpenItems(text: string): string[] {
  const prose = text.replace(FENCED_BLOCK, '');
  return [...prose.matchAll(ANY_BRACKET), ...[...prose.matchAll(ANY_TOKEN)].filter((m) => !KNOWN_TOKEN.test(m[0]))].map((m) => m[0]);
}

// In code (.ts files) only text inside string literals is copy; `words[n]` or `a[1]` is indexing,
// and so is code inside a template literal's ${...}. A placeholder built from code is guarded
// by its own flag.
const INTERPOLATION = /\$\{[^}]*\}/g;
const STRING_LITERAL = /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g;

// src/config/legal.ts holds the code that fills in "[date]"; its own test is LEGAL_PUBLISHED below.
export const MECHANISM = new Set([join(ROOT, 'src/config/legal.ts')]);

/**
 * Blanks whole-line comments (a line that starts with `//`, and a block from a line that starts with `/*` to its `*\/`),
 * so a comment that names a placeholder ("[n]" comes from DELIVERY_DAYS) is not read as copy. A comment after code on the
 * same line is kept and still checked.
 */
export function withoutComments(text: string): string {
  let inBlock = false;
  return text
    .split('\n')
    .map((line) => {
      const t = line.trimStart();
      if (inBlock) {
        if (t.includes('*/')) inBlock = false;
        return '';
      }
      if (t.startsWith('//')) return '';
      if (t.startsWith('/*')) {
        inBlock = !t.includes('*/');
        return '';
      }
      return line;
    })
    .join('\n');
}

/** The text of `f` that can reach a reader: string literals (without `${...}`) in .ts files, the whole file otherwise. */
export function copyOf(f: string): string[] {
  const text = readFileSync(f, 'utf8');
  if (!f.endsWith('.ts')) return [text];
  return [...withoutComments(text).matchAll(STRING_LITERAL)].map((lit) => lit[0].replace(INTERPOLATION, ''));
}

/** The directories the guard scans: dropping one must fail launch-guard-mechanics.test.ts. */
export const GUARD_DIRS = ['src/content/legal', 'src/components', 'src/pages', 'src/config', 'src/lib', 'src/islands', 'src/data', 'worker/lib'] as const;
