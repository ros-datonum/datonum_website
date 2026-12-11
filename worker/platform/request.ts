// What the API trusts from the proxy in front of it (V7). nginx passes `Host` and `X-Forwarded-Proto`, and Cloudflare's
// `CF-Connecting-IP`, `CF-IPCountry` and `CF-IPCity` come through nginx. These are only trustworthy because the origin
// is reachable through Cloudflare alone (launch step: Caddy accepts Cloudflare ranges only).

const HOST = /^[A-Za-z0-9.-]+(:\d{1,5})?$/;

/**
 * The request as the visitor made it: the URL rebuilt from `Host` and `X-Forwarded-Proto` (https only when the proxy
 * says so), so origin checks compare against `https://datonum.com` and not the container's own address. A missing or
 * malformed Host leaves the request unchanged.
 */
export function publicRequest(req: Request): Request {
  const host = req.headers.get('host')?.trim();
  if (!host || !HOST.test(host)) return req;
  const proto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase() === 'https' ? 'https' : 'http';
  const src = new URL(req.url);
  const url = `${proto}://${host}${src.pathname}${src.search}`;
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD' && req.body !== null;
  return new Request(url, {
    method: req.method,
    headers: req.headers,
    signal: req.signal,
    ...(hasBody ? { body: req.body, duplex: 'half' } : {}),
  } as RequestInit);
}

export type ClientHints = { ip: string; country: string | null; city: string | null };

/** The visitor's address, country and city from the Cloudflare headers. The address is for hashing and bucketing only; never store or log it raw. */
export function clientHints(req: Request): ClientHints {
  const country = req.headers.get('cf-ipcountry')?.trim().toUpperCase() ?? '';
  const city = req.headers.get('cf-ipcity')?.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 100) ?? '';
  return {
    ip: req.headers.get('cf-connecting-ip')?.trim() ?? '',
    // XX = unknown, T1 = Tor: neither is a place.
    country: /^[A-Z]{2}$/.test(country) && country !== 'XX' ? country : null,
    city: city || null,
  };
}
