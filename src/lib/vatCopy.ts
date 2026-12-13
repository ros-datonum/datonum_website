// Site copy about Spanish VAT for individuals (ruling QB14). It reads PRIVATE_NON_EU_RULE and SPANISH_VAT_PCT, so the FAQ and
// /llms.txt follow the rule when the gestor's answer flips it (src/config/tax.ts) and never hard-code "21%".
import { PRIVATE_NON_EU_RULE, SPANISH_VAT_PCT } from '../config/tax';

type Rule = typeof PRIVATE_NON_EU_RULE;

/** The FAQ answer "Do prices include VAT?". */
export function vatFaqAnswer(rule: Rule = PRIVATE_NON_EU_RULE, pct: number = SPANISH_VAT_PCT): string {
  const head = 'Prices on the site are without VAT. Businesses outside the EU, and EU businesses outside Spain with a valid VAT number, pay no Spanish VAT.';
  const tail = 'The order shows your total before you pay.';
  return rule === 'spanish-vat'
    ? `${head} Businesses in Spain, EU businesses without a valid VAT number, and individuals pay ${pct}%. ${tail}`
    : `${head} Neither do individuals outside the EU. Businesses in Spain, EU businesses without a valid VAT number, and individuals in the EU pay ${pct}%. ${tail}`;
}

/** The end of the prices line in /llms.txt, after "excluding VAT;". */
export function vatLlmsClause(rule: Rule = PRIVATE_NON_EU_RULE, pct: number = SPANISH_VAT_PCT): string {
  return rule === 'spanish-vat'
    ? `individuals pay ${pct}% Spanish VAT on top.`
    : `individuals in the EU pay ${pct}% Spanish VAT on top, individuals outside the EU pay none.`;
}
