// Feature flags as a comma list (R15): `PUBLIC_FEATURES` at site build time (src/config/features.ts) and `FEATURES` in
// .env.api for the API (worker/lib/features.ts). Pure: no import.meta.env here, so the API bundle can import it (P10).

export type FeatureName = 'orders' | 'billing' | 'n8n';
export type Features = { orders: boolean; billing: boolean; n8n: boolean };

/** `'orders,n8n'` → `{ orders: true, billing: false, n8n: true }`. Names are trimmed and lower-cased; unknown names are ignored. */
export function parseFeatures(list: string): Features {
  const on = new Set(list.split(',').map((s) => s.trim().toLowerCase()));
  return { orders: on.has('orders'), billing: on.has('billing'), n8n: on.has('n8n') };
}
