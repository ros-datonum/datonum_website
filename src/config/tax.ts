// The VAT rule for private persons (plan 3b). Pure: the API (worker/lib/tax.ts) and the browser both import it.
// A private person in Spain or another EU country pays Spanish VAT. Outside the EU the rule waits on the gestor (question 1 in
// the plan 3b notes, Art. 69.Dos LIVA): until the answer, Spanish VAT is charged. Flipping it is this one constant, plus the
// invoice note below, which stays a `[Gestor: …]` placeholder until the gestor gives the article.

/** The Spanish VAT rate, in percent. */
export const SPANISH_VAT_PCT = 21;

/** A private person outside the EU: Spanish VAT (as shipped) or not subject to it (once the gestor confirms art. 69.Dos). */
export const PRIVATE_NON_EU_RULE: 'spanish-vat' | 'not-subject' = 'spanish-vat';

/** The invoice note for a private person outside the EU when the rule is `not-subject`. */
export const PRIVATE_NON_EU_NOTE = 'Operación no sujeta al IVA — [Gestor: article for private clients outside the EU]';
