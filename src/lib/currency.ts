// Visitor currency from the country code that /api/geo returns (Cloudflare's request.cf.country).
// Shared by the Worker and the pricing island.
import type { Currency } from './scanner/summary';

export type { Currency };

const EU_27 = new Set([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE',
  'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE',
]);

export function currencyFor(country: string): Currency {
  if (country === 'GB') return 'GBP';
  if (EU_27.has(country)) return 'EUR';
  return 'USD';
}
