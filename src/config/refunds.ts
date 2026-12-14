// Refunds (plan 3, R9): the copy promises the money back "within 5 working days" (board "[5]"). Stripe refunds at once on our
// side; the rest is the card network. Not a back-office setting (plan 4): moved out of pricing.ts, which only seeds settings.
export const REFUND_DAYS = 5;
