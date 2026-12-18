// Review I2 (batch 4): every button variant that out-specifies the shared disabled rule in base.css
// (`.btn[disabled],.btn[aria-disabled='true']`, specificity 0,2,0) must carry its own disabled rule after it in the same file,
// or a disabled "Disconnect" or "Refund" keeps its live look. Variants: a rule on `.btn.<x>` that paints colour, background or
// an edge, outside hover/focus/active states.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const DIR = join(__dirname, '..', '..', 'src', 'styles');
const DISABLED = ":is([disabled],[aria-disabled='true'])";

/** Splits a selector list on its top-level commas (not those inside :is(...)). */
function splitSelectors(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of list) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

describe('disabled buttons keep the disabled look in every variant', () => {
  for (const f of readdirSync(DIR).filter((x) => x.endsWith('.css') && x !== 'base.css')) {
    const css = readFileSync(join(DIR, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sels: splitSelectors(m[1]!), body: m[2]!, at: m.index! }));
    for (const r of rules) {
      for (const sel of r.sels) {
        if (!/\.btn\.[\w-]+/.test(sel) || /:(hover|focus|active|focus-visible|disabled)|\[disabled\]|aria-disabled|::/.test(sel)) continue;
        if (!/(^|;)\s*(color|background|box-shadow)\s*:/.test(r.body)) continue;
        test(`${f}: ${sel}`, () => {
          const own = rules.find((x) => x.at > r.at && x.sels.includes(`${sel}${DISABLED}`));
          expect(own, `${sel}${DISABLED} after ${sel}`).toBeTruthy();
          expect(own!.body).toContain('color:var(--tx3)');
        });
      }
    }
  }
});
