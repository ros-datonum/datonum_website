// /api/geo returns the visitor's country; the pricing island maps it to a currency
// (src/lib/currency.ts). Everything else is a static asset.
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
