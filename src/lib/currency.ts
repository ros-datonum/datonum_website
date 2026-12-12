// Visitor currency from the country code that /api/geo returns (Cloudflare's request.cf.country).
// Shared by the API and the pricing island.
import type { Currency } from './scanner/summary';

export type { Currency };

/** The EU member states (ISO 3166-1 alpha-2; Greece is GR here, EL only as a VAT-number prefix). */
export const EU_27: ReadonlySet<string> = new Set([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE',
  'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE',
]);

export function currencyFor(country: string): Currency {
  if (country === 'GB') return 'GBP';
  if (EU_27.has(country)) return 'EUR';
  return 'USD';
}
