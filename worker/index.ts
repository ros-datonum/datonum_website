const EU_27 = new Set([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE',
  'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE',
]);

export type Currency = 'USD' | 'EUR' | 'GBP';

export function currencyFor(country: string): Currency {
  if (country === 'GB') return 'GBP';
  if (EU_27.has(country)) return 'EUR';
  return 'USD';
}

interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/api/geo') {
      const country = (request as Request & { cf?: { country?: string } }).cf?.country ?? 'XX';
      return new Response(JSON.stringify({ country }), {
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      });
    }
    return env.ASSETS.fetch(request);
  },
};
